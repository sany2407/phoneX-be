import prisma from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import { razorpayInstance, verifyPaymentSignature, verifyWebhookSignature } from '../../utils/razorpay';
import { confirmSale, releaseReservation } from '../inventory/inventory.service';
import { env } from '../../config/env';
import { Decimal } from '@prisma/client/runtime/library';

// Stock reservations expire after 15 minutes
const RESERVATION_TTL_MS = 15 * 60 * 1000;

// ─── Create Razorpay Order ───────────────────────────────

export async function createRazorpayOrder(orderId: string, userId: string) {
  const order = await prisma.order.findFirst({
    where: { id: orderId, userId },
    include: { items: true },
  });
  if (!order) throw new AppError('Order not found', 404);
  if (order.status !== 'PENDING_PAYMENT') {
    throw new AppError('Order is not in PENDING_PAYMENT status', 400);
  }

  // Check reservation hasn't expired
  if (order.reservationExpiresAt && order.reservationExpiresAt < new Date()) {
    // Release stock and cancel order
    for (const item of order.items) {
      if (item.isCustomSkin) continue;
      await releaseReservation(item.productId, item.quantity);
    }
    await prisma.stockReservation.updateMany({
      where: { orderId, isReleased: false },
      data: { isReleased: true },
    });
    await prisma.order.update({
      where: { id: orderId },
      data: { status: 'CANCELLED' },
    });
    await prisma.orderStatusHistory.create({
      data: { orderId, status: 'CANCELLED', note: 'Reservation expired — stock released' },
    });
    throw new AppError('Your reservation has expired. Please place a new order.', 400);
  }

  const amountInPaise = Math.round(Number(order.total) * 100);

  const razorpayOrder = await razorpayInstance.orders.create({
    amount: amountInPaise,
    currency: 'INR',
    receipt: orderId.slice(0, 40),
    notes: { orderId, userId },
  });

  // Upsert payment record
  const payment = await prisma.payment.upsert({
    where: { orderId },
    create: {
      orderId,
      razorpayOrderId: razorpayOrder.id,
      amount: order.total,
      currency: 'INR',
      status: 'CREATED',
    },
    update: {
      razorpayOrderId: razorpayOrder.id,
      status: 'CREATED',
    },
  });

  // Track this attempt
  await prisma.paymentAttempt.create({
    data: {
      orderId,
      razorpayOrderId: razorpayOrder.id,
      amount: order.total,
      status: 'CREATED',
    },
  });

  return {
    razorpayOrderId: razorpayOrder.id,
    amount: amountInPaise,
    currency: 'INR',
    keyId: env.RAZORPAY_KEY_ID,
    orderId,
    paymentId: payment.id,
    reservationExpiresAt: order.reservationExpiresAt,
  };
}

// ─── Verify Payment (idempotent) ─────────────────────────

export async function verifyPayment(
  userId: string,
  data: {
    orderId: string;
    razorpayPaymentId: string;
    razorpayOrderId: string;
    razorpaySignature: string;
  }
) {
  const order = await prisma.order.findFirst({
    where: { id: data.orderId, userId },
    include: { items: true, payment: true },
  });
  if (!order) throw new AppError('Order not found', 404);
  if (!order.payment) throw new AppError('Payment record not found', 404);

  // Problem 3 & 4: Idempotent — already confirmed, return success without re-processing
  if (order.paymentStatus === 'PAID') {
    return prisma.order.findUnique({
      where: { id: data.orderId },
      include: { payment: true, items: true },
    });
  }

  // Verify signature
  const isValid = verifyPaymentSignature(
    data.razorpayOrderId,
    data.razorpayPaymentId,
    data.razorpaySignature
  );

  if (!isValid) {
    // Record failed attempt
    await prisma.paymentAttempt.updateMany({
      where: { orderId: data.orderId, razorpayOrderId: data.razorpayOrderId },
      data: { status: 'FAILED', failureReason: 'Signature verification failed' },
    });
    await prisma.payment.update({
      where: { orderId: data.orderId },
      data: { status: 'FAILED', failureReason: 'Signature verification failed' },
    });
    // Problem 5: Don't release reservation — customer can retry
    throw new AppError('Payment signature verification failed', 400);
  }

  await confirmPaymentSuccess(order, data.razorpayPaymentId, data.razorpaySignature);

  // Update attempt record
  await prisma.paymentAttempt.updateMany({
    where: { orderId: data.orderId, razorpayOrderId: data.razorpayOrderId },
    data: { status: 'SUCCESS', razorpayPaymentId: data.razorpayPaymentId },
  });

  return prisma.order.findUnique({
    where: { id: data.orderId },
    include: { payment: true, items: true },
  });
}

// ─── Shared payment confirmation (used by verify + webhook) ─

async function confirmPaymentSuccess(
  order: { id: string; userId: string; items: Array<{ productId: string; quantity: number; isCustomSkin?: boolean }> },
  razorpayPaymentId: string,
  razorpaySignature?: string
) {
  await prisma.$transaction([
    prisma.payment.update({
      where: { orderId: order.id },
      data: {
        razorpayPaymentId,
        razorpaySignature: razorpaySignature || null,
        status: 'SUCCESS',
      },
    }),
    prisma.order.update({
      where: { id: order.id },
      data: {
        status: 'CONFIRMED',
        paymentStatus: 'PAID',
        reservationExpiresAt: null, // Reservation fulfilled — clear expiry
      },
    }),
    prisma.orderStatusHistory.create({
      data: { orderId: order.id, status: 'CONFIRMED', note: 'Payment confirmed' },
    }),
  ]);

  // Confirm inventory (deduct reserved stock)
  for (const item of order.items) {
    if (item.isCustomSkin) continue;
    await confirmSale(item.productId, item.quantity);
  }

  // Mark stock reservations as released
  await prisma.stockReservation.updateMany({
    where: { orderId: order.id },
    data: { isReleased: true },
  });

  // Clear cart
  const cart = await prisma.cart.findUnique({ where: { userId: order.userId } });
  if (cart) await prisma.cartItem.deleteMany({ where: { cartId: cart.id } });
}

// ─── Webhook (idempotent) ────────────────────────────────

export async function handleWebhook(rawBody: Buffer, signature: string) {
  const isValid = verifyWebhookSignature(rawBody, signature);
  if (!isValid) throw new AppError('Invalid webhook signature', 400);

  const event = JSON.parse(rawBody.toString());
  const eventId = event.payload?.payment?.entity?.id || event.event + '_' + Date.now();

  // Problem 4: Idempotent — deduplicate by Razorpay event ID
  const existing = await prisma.paymentWebhookEvent.findUnique({
    where: { razorpayEventId: eventId },
  });

  if (existing) {
    if (existing.status === 'PROCESSED') return; // Already handled
  }

  // Record the event
  const webhookEvent = await prisma.paymentWebhookEvent.upsert({
    where: { razorpayEventId: eventId },
    create: {
      razorpayEventId: eventId,
      eventType: event.event,
      payload: event,
      status: 'RECEIVED',
    },
    update: { status: 'RECEIVED' },
  });

  try {
    if (event.event === 'payment.captured') {
      await handlePaymentCaptured(event.payload.payment.entity);
    } else if (event.event === 'payment.failed') {
      await handlePaymentFailed(event.payload.payment.entity);
    }

    // Mark as processed
    await prisma.paymentWebhookEvent.update({
      where: { id: webhookEvent.id },
      data: { status: 'PROCESSED', processedAt: new Date() },
    });
  } catch (err) {
    // Mark as failed so it can be retried or investigated
    await prisma.paymentWebhookEvent.update({
      where: { id: webhookEvent.id },
      data: {
        status: 'FAILED',
        errorMessage: err instanceof Error ? err.message : 'Unknown error',
      },
    });
    throw err;
  }
}

async function handlePaymentCaptured(paymentEntity: {
  id: string;
  order_id: string;
}) {
  const payment = await prisma.payment.findFirst({
    where: { razorpayOrderId: paymentEntity.order_id },
    include: { order: { include: { items: true } } },
  });

  if (!payment) return;

  // Problem 3 & 4: Idempotent — skip if already confirmed
  if (payment.status === 'SUCCESS') return;

  await confirmPaymentSuccess(payment.order, paymentEntity.id);
}

async function handlePaymentFailed(paymentEntity: {
  id: string;
  order_id: string;
  error_description?: string;
}) {
  const payment = await prisma.payment.findFirst({
    where: { razorpayOrderId: paymentEntity.order_id },
    include: { order: { include: { items: true } } },
  });

  if (!payment || payment.status === 'FAILED') return; // Idempotent

  await prisma.$transaction([
    prisma.payment.update({
      where: { id: payment.id },
      data: { status: 'FAILED', failureReason: paymentEntity.error_description },
    }),
    prisma.order.update({
      where: { id: payment.orderId },
      data: { paymentStatus: 'FAILED' },
    }),
  ]);

  // Don't release reservation on payment failure — customer can retry
  // Reservation will expire naturally via TTL
}

// ─── Expire stale reservations (called by a cron / periodic job) ─

export async function expireStaleReservations() {
  const expiredOrders = await prisma.order.findMany({
    where: {
      status: 'PENDING_PAYMENT',
      reservationExpiresAt: { lt: new Date() },
    },
    include: { items: true },
  });

  for (const order of expiredOrders) {
    for (const item of order.items) {
      if (item.isCustomSkin) continue;
      await releaseReservation(item.productId, item.quantity);
    }

    await prisma.$transaction([
      prisma.order.update({
        where: { id: order.id },
        data: { status: 'CANCELLED' },
      }),
      prisma.orderStatusHistory.create({
        data: { orderId: order.id, status: 'CANCELLED', note: 'Reservation expired — stock released automatically' },
      }),
      prisma.stockReservation.updateMany({
        where: { orderId: order.id },
        data: { isReleased: true },
      }),
    ]);
  }

  return expiredOrders.length;
}

// ─── Refund ──────────────────────────────────────────────

export async function initiateRefund(
  orderId: string,
  userId: string,
  reason?: string
) {
  const order = await prisma.order.findFirst({
    where: { id: orderId },
    include: { payment: true },
  });
  if (!order) throw new AppError('Order not found', 404);
  if (!order.payment) throw new AppError('No payment found for this order', 404);
  if (order.payment.status !== 'SUCCESS') throw new AppError('Order has not been paid', 400);
  if (order.status === 'REFUNDED') throw new AppError('Order already refunded', 400);

  // Problem 5: Prevent refund of orders already cancelled before payment
  const allowedStatuses = ['CONFIRMED', 'PROCESSING', 'PACKED', 'DELIVERED'];
  if (!allowedStatuses.includes(order.status)) {
    throw new AppError(`Refund not allowed for order in ${order.status} status`, 400);
  }

  // Create refund record — actual Razorpay refund call would go here
  // in production, call razorpayInstance.payments.refund(razorpayPaymentId, { amount })
  const refund = await prisma.refund.create({
    data: {
      orderId,
      paymentId: order.payment.id,
      amount: order.total,
      reason,
      status: 'PENDING',
      initiatedBy: userId,
    },
  });

  await prisma.$transaction([
    prisma.order.update({ where: { id: orderId }, data: { status: 'REFUNDED', paymentStatus: 'REFUNDED' } }),
    prisma.orderStatusHistory.create({
      data: { orderId, status: 'REFUNDED', note: reason || 'Refund initiated' },
    }),
    prisma.payment.update({ where: { id: order.payment.id }, data: { status: 'REFUNDED' } }),
  ]);

  return refund;
}

// ─── Misc ────────────────────────────────────────────────

export async function getPaymentByOrder(userId: string, orderId: string) {
  const order = await prisma.order.findFirst({ where: { id: orderId, userId } });
  if (!order) throw new AppError('Order not found', 404);

  const payment = await prisma.payment.findUnique({ where: { orderId } });
  if (!payment) throw new AppError('Payment not found', 404);
  return payment;
}

export { RESERVATION_TTL_MS };
