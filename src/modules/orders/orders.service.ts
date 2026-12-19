import { Decimal } from '@prisma/client/runtime/library';
import type { Prisma } from '@prisma/client';
import prisma from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import { validateCoupon, applyCoupon } from '../coupons/coupons.service';
import { reserveStock, releaseReservation } from '../inventory/inventory.service';
import { parsePagination, buildPaginationMeta } from '../../utils/pagination';
import { RESERVATION_TTL_MS } from '../payments/payments.service';

const SHIPPING_THRESHOLD = 499;
const SHIPPING_COST = 49;
const TAX_RATE = 0.18;

const orderInclude = {
  address: true,
  items: {
    include: {
      product: {
        include: {
          deviceModel: {
            include: {
              brand: { select: { name: true } },
              deviceType: { select: { id: true, name: true, slug: true } },
            },
          },
          categories: true,
        },
      },
    },
  },
  payment: true,
  statusHistory: { orderBy: { createdAt: 'desc' as const } },
} satisfies Prisma.OrderInclude;

export async function checkout(
  userId: string,
  data: { addressId: string; couponCode?: string; notes?: string }
) {
  const address = await prisma.address.findFirst({ where: { id: data.addressId, userId } });
  if (!address) throw new AppError('Address not found', 404);

  const cart = await prisma.cart.findUnique({
    where: { userId },
    include: { items: { include: { product: true } } },
  });

  if (!cart || cart.items.length === 0) throw new AppError('Your cart is empty', 400);

  for (const item of cart.items) {
    // Custom skin carriers are hidden, print-on-demand products without stock.
    if (item.isCustomSkin) continue;
    if (!item.product.isActive) {
      throw new AppError(`Product ${item.product.sku} is no longer available`, 400);
    }
    const available = item.product.stock - item.product.reservedStock;
    if (available < item.quantity) {
      throw new AppError(`Insufficient stock for ${item.product.sku}. Available: ${available}`, 400);
    }
  }

  const subtotal = cart.items.reduce(
    (sum: number, item: { product: { price: Decimal }; quantity: number }) =>
      sum + Number(item.product.price) * item.quantity,
    0
  );

  let discount = 0;
  let couponId: string | null = null;
  let couponResult = null;
  if (data.couponCode) {
    couponResult = await validateCoupon(data.couponCode, userId, subtotal);
    discount = couponResult.discountAmount;
    couponId = couponResult.coupon.id;
  }

  const discountedSubtotal = subtotal - discount;
  const shipping = discountedSubtotal >= SHIPPING_THRESHOLD ? 0 : SHIPPING_COST;
  const tax = parseFloat((discountedSubtotal * TAX_RATE).toFixed(2));
  const total = parseFloat((discountedSubtotal + shipping + tax).toFixed(2));
  const reservationExpiresAt = new Date(Date.now() + RESERVATION_TTL_MS);

  const order = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const newOrder = await tx.order.create({
      data: {
        userId,
        addressId: data.addressId,
        subtotal: new Decimal(subtotal),
        discount: new Decimal(discount),
        shipping: new Decimal(shipping),
        tax: new Decimal(tax),
        total: new Decimal(total),
        couponId,
        couponCode: data.couponCode?.toUpperCase() || null,
        notes: data.notes,
        reservationExpiresAt,
        items: {
          create: cart.items.map(
            (item: { productId: string; quantity: number; product: { price: Decimal }; customImageUrl?: string | null; isCustomSkin?: boolean }) => ({
              productId: item.productId,
              quantity: item.quantity,
              unitPrice: item.product.price,
              totalPrice: new Decimal(Number(item.product.price) * item.quantity),
              customImageUrl: item.customImageUrl || null,
              isCustomSkin: item.isCustomSkin || false,
            })
          ),
        },
        statusHistory: {
          create: { status: 'PENDING_PAYMENT', note: 'Order created' },
        },
      },
      include: orderInclude,
    });
    return newOrder;
  });

  for (const item of cart.items) {
    if (item.isCustomSkin) continue;
    await reserveStock(item.productId, item.quantity);
    await prisma.stockReservation.create({
      data: {
        orderId: order.id,
        productId: item.productId,
        quantity: item.quantity,
        expiresAt: reservationExpiresAt,
      },
    });
  }

  if (couponId && couponResult) {
    await applyCoupon(couponId, userId, order.id);
  }

  return order;
}

export async function getUserOrders(userId: string, query: { page?: string; limit?: string }) {
  const { page, limit, skip } = parsePagination(query);
  const [total, orders] = await prisma.$transaction([
    prisma.order.count({ where: { userId } }),
    prisma.order.findMany({
      where: { userId },
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: {
        items: {
          include: {
            product: {
              include: {
                deviceModel: {
                  include: {
                    brand: { select: { name: true } },
                    deviceType: { select: { id: true, name: true, slug: true } },
                  },
                },
                categories: true,
              },
            },
          },
        },
        payment: { select: { status: true, razorpayPaymentId: true } },
      },
    }),
  ]);
  return { orders, pagination: buildPaginationMeta(total, page, limit) };
}

export async function getOrderById(userId: string, orderId: string) {
  const order = await prisma.order.findFirst({
    where: { id: orderId, userId },
    include: orderInclude,
  });
  if (!order) throw new AppError('Order not found', 404);
  return order;
}

export async function cancelOrder(userId: string, orderId: string) {
  const order = await prisma.order.findFirst({
    where: { id: orderId, userId },
    include: { items: true },
  });
  if (!order) throw new AppError('Order not found', 404);
  if (!['PENDING_PAYMENT', 'CONFIRMED'].includes(order.status)) {
    throw new AppError(`Order cannot be cancelled in ${order.status} status`, 400);
  }

  await prisma.$transaction([
    prisma.order.update({ where: { id: orderId }, data: { status: 'CANCELLED' } }),
    prisma.orderStatusHistory.create({
      data: { orderId, status: 'CANCELLED', note: 'Cancelled by customer' },
    }),
    prisma.stockReservation.updateMany({
      where: { orderId, isReleased: false },
      data: { isReleased: true },
    }),
  ]);

  for (const item of order.items) {
    if (item.isCustomSkin) continue;
    await releaseReservation(item.productId, item.quantity);
  }

  return prisma.order.findUnique({ where: { id: orderId }, include: orderInclude });
}

export async function retryPayment(userId: string, orderId: string) {
  const order = await prisma.order.findFirst({ where: { id: orderId, userId } });
  if (!order) throw new AppError('Order not found', 404);
  if (order.paymentStatus === 'PAID') throw new AppError('Order is already paid', 400);
  if (!['PENDING_PAYMENT', 'CONFIRMED'].includes(order.status)) {
    throw new AppError(`Payment cannot be retried for order in ${order.status} status`, 400);
  }
  return prisma.order.update({
    where: { id: orderId },
    data: { status: 'PENDING_PAYMENT', paymentStatus: 'PENDING' },
    include: orderInclude,
  });
}

export async function adminListOrders(query: {
  page?: string;
  limit?: string;
  status?: string;
  userId?: string;
}) {
  const { page, limit, skip } = parsePagination(query);
  const where: Record<string, unknown> = {};
  if (query.status) where.status = query.status;
  if (query.userId) where.userId = query.userId;

  const [total, orders] = await prisma.$transaction([
    prisma.order.count({ where }),
    prisma.order.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: {
        user: { select: { name: true, email: true } },
        payment: { select: { status: true } },
        _count: { select: { items: true } },
      },
    }),
  ]);
  return { orders, pagination: buildPaginationMeta(total, page, limit) };
}

export async function adminGetOrderById(orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      ...orderInclude,
      user: { select: { id: true, name: true, email: true, phone: true } },
    },
  });
  if (!order) throw new AppError('Order not found', 404);
  return order;
}

export async function adminUpdateOrderStatus(orderId: string, status: string, note?: string) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw new AppError('Order not found', 404);

  await prisma.$transaction([
    prisma.order.update({ where: { id: orderId }, data: { status: status as never } }),
    prisma.orderStatusHistory.create({ data: { orderId, status: status as never, note } }),
  ]);

  return prisma.order.findUnique({ where: { id: orderId }, include: orderInclude });
}
