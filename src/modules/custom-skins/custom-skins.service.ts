import { Decimal } from '@prisma/client/runtime/library';
import prisma from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import { buildPaginationMeta } from '../../utils/pagination';

// ─── Public ──────────────────────────────────────────────

/**
 * Get the custom skin price for a device model.
 * Used by the frontend to show price before the customer uploads their image.
 */
export async function getCustomSkinPrice(deviceModelId: string) {
  const price = await prisma.customSkinPrice.findUnique({
    where: { deviceModelId },
    include: { deviceModel: { include: { brand: true, deviceType: true } } },
  });
  if (!price || !price.isActive) {
    throw new AppError('Custom skin is not available for this device model', 404);
  }
  return price;
}

/**
 * Get all device models that have custom skin pricing enabled.
 * Frontend uses this to build the "pick your phone" selector.
 */
export async function getAvailableCustomSkinModels() {
  return prisma.customSkinPrice.findMany({
    where: { isActive: true },
    include: {
      deviceModel: {
        include: { brand: true, deviceType: true },
      },
    },
    orderBy: { deviceModel: { name: 'asc' } },
  });
}

/**
 * Add a custom skin item to the cart.
 * Creates a dedicated variant-less cart entry with the customer's image URL.
 */
export async function addCustomSkinToCart(
  userId: string,
  data: { deviceModelId: string; customImageUrl: string; quantity?: number }
) {
  // Verify the device model has custom skin pricing
  const skinPrice = await prisma.customSkinPrice.findUnique({
    where: { deviceModelId: data.deviceModelId },
  });
  if (!skinPrice || !skinPrice.isActive) {
    throw new AppError('Custom skin is not available for this device model', 404);
  }

  const cart = await prisma.cart.findUnique({ where: { userId } });
  if (!cart) throw new AppError('Cart not found', 404);

  // Custom skins reference a hidden per-model product as their cart/order
  // carrier (the storefront no longer exposes product variants).
  const carrierProduct = await upsertCustomSkinCarrierProduct(data.deviceModelId, skinPrice);

  return prisma.cartItem.create({
    data: {
      cartId: cart.id,
      productId: carrierProduct.id,
      quantity: data.quantity || 1,
      customImageUrl: data.customImageUrl,
      isCustomSkin: true,
    },
    include: {
      product: {
        include: {
          deviceModel: { include: { brand: true, deviceType: true } },
          categories: true,
        },
      },
    },
  });
}

async function upsertCustomSkinCarrierProduct(
  deviceModelId: string,
  skinPrice: { price: Decimal; comparePrice: Decimal | null }
) {
  const sku = `CUSTOM-SKIN-${deviceModelId}`;
  const existing = await prisma.product.findUnique({ where: { sku } });
  if (existing) {
    return prisma.product.update({
      where: { id: existing.id },
      data: {
        price: skinPrice.price,
        comparePrice: skinPrice.comparePrice,
        deviceModelId,
        isActive: false,
      },
    });
  }
  return prisma.product.create({
    data: {
      name: 'Custom Skin',
      slug: `custom-skin-${deviceModelId}`,
      description: 'Custom printed skin',
      deviceModelId,
      sku,
      price: skinPrice.price,
      comparePrice: skinPrice.comparePrice,
      stock: 0,
      images: [],
      isActive: false,
    },
  });
}

// ─── Admin ───────────────────────────────────────────────

export async function listCustomSkinPrices(query: { isActive?: string }) {
  const where: Record<string, unknown> = {};
  if (query.isActive !== undefined) where.isActive = query.isActive === 'true';

  return prisma.customSkinPrice.findMany({
    where,
    include: {
      deviceModel: { include: { brand: true, deviceType: true } },
    },
    orderBy: { deviceModel: { name: 'asc' } },
  });
}

export async function upsertCustomSkinPrice(data: {
  deviceModelId: string;
  price: number;
  comparePrice?: number;
}) {
  // Verify the device model exists
  const model = await prisma.deviceModel.findUnique({ where: { id: data.deviceModelId } });
  if (!model) throw new AppError('Device model not found', 404);

  return prisma.customSkinPrice.upsert({
    where: { deviceModelId: data.deviceModelId },
    create: {
      deviceModelId: data.deviceModelId,
      price: new Decimal(data.price),
      comparePrice: data.comparePrice ? new Decimal(data.comparePrice) : null,
    },
    update: {
      price: new Decimal(data.price),
      comparePrice: data.comparePrice ? new Decimal(data.comparePrice) : null,
      isActive: true,
    },
    include: {
      deviceModel: { include: { brand: true } },
    },
  });
}

export async function updateCustomSkinPriceStatus(id: string, isActive: boolean) {
  const existing = await prisma.customSkinPrice.findUnique({ where: { id } });
  if (!existing) throw new AppError('Custom skin price not found', 404);
  return prisma.customSkinPrice.update({ where: { id }, data: { isActive } });
}

/**
 * Bulk set pricing for multiple device models at once.
 * Admin selects 50 phone models and sets price — one request.
 */
export async function bulkUpsertCustomSkinPrices(data: {
  deviceModelIds: string[];
  price: number;
  comparePrice?: number;
}) {
  const results = await Promise.all(
    data.deviceModelIds.map(deviceModelId =>
      upsertCustomSkinPrice({
        deviceModelId,
        price: data.price,
        comparePrice: data.comparePrice,
      })
    )
  );
  return results;
}

/**
 * Admin gets all orders containing custom skins.
 */
export async function getCustomSkinOrders(query: { page?: string; limit?: string }) {
  const page = Math.max(1, parseInt(query.page || '1', 10));
  const limit = Math.min(50, parseInt(query.limit || '20', 10));
  const skip = (page - 1) * limit;

  const [total, orders] = await prisma.$transaction([
    prisma.order.count({
      where: { items: { some: { isCustomSkin: true } } },
    }),
    prisma.order.findMany({
      where: { items: { some: { isCustomSkin: true } } },
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: {
        user: { select: { id: true, name: true, email: true } },
        items: {
          where: { isCustomSkin: true },
          include: {
            product: {
              include: {
                deviceModel: { include: { brand: true } },
                categories: true,
              },
            },
          },
        },
      },
    }),
  ]);

  return {
    orders,
    pagination: buildPaginationMeta(total, page, limit),
  };
}
