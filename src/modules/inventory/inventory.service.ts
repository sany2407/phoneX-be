import prisma from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import type { Prisma } from '@prisma/client';

export async function adjustStock(
  productId: string,
  quantity: number,
  type: 'RESTOCK' | 'SALE' | 'RETURN' | 'ADJUSTMENT',
  note?: string
) {
  const product = await prisma.product.findUnique({ where: { id: productId } });
  if (!product) throw new AppError('Product not found', 404);

  const newStock = product.stock + quantity;
  if (newStock < 0) throw new AppError('Insufficient stock', 400);

  const [updated] = await prisma.$transaction([
    prisma.product.update({ where: { id: productId }, data: { stock: newStock } }),
    prisma.inventoryTransaction.create({ data: { productId, type, quantity, note } }),
  ]);
  return updated;
}

export async function reserveStock(productId: string, quantity: number) {
  const product = await prisma.product.findUnique({ where: { id: productId } });
  if (!product) throw new AppError('Product not found', 404);

  const available = product.stock - product.reservedStock;
  if (available < quantity) throw new AppError(`Insufficient stock for product ${product.sku}`, 400);

  return prisma.product.update({
    where: { id: productId },
    data: { reservedStock: { increment: quantity } },
  });
}

export async function releaseReservation(productId: string, quantity: number) {
  const product = await prisma.product.findUnique({ where: { id: productId }, select: { id: true } });
  if (!product) return null;
  return prisma.product.update({
    where: { id: productId },
    data: { reservedStock: { decrement: quantity } },
  });
}

export async function confirmSale(productId: string, quantity: number) {
  await prisma.$transaction([
    prisma.product.update({
      where: { id: productId },
      data: { stock: { decrement: quantity }, reservedStock: { decrement: quantity } },
    }),
    prisma.inventoryTransaction.create({
      data: { productId, type: 'SALE', quantity: -quantity, note: 'Order confirmed' },
    }),
  ]);
}

export async function getInventoryReport(query: { page?: string; limit?: string; lowStock?: string }) {
  const page = Math.max(1, parseInt(query.page || '1', 10));
  const limit = Math.min(100, parseInt(query.limit || '50', 10));
  const skip = (page - 1) * limit;
  const where: Prisma.ProductWhereInput = { isActive: true };

  const [total, products] = await prisma.$transaction([
    prisma.product.count({ where }),
    prisma.product.findMany({
      where,
      skip,
      take: limit,
      include: {
        deviceModel: {
          include: {
            brand: { select: { id: true, name: true, slug: true } },
            deviceType: { select: { id: true, name: true, slug: true } },
          },
        },
        categories: true,
      },
      orderBy: { stock: 'asc' },
    }),
  ]);

  type ProductRow = typeof products[number];
  const items = products.map((p: ProductRow) => ({
    ...p,
    availableStock: p.stock - p.reservedStock,
    isLowStock: p.stock - p.reservedStock < 5,
  }));

  type EnrichedRow = ProductRow & { availableStock: number; isLowStock: boolean };
  if (query.lowStock === 'true') {
    const lowOnly = items.filter((p: EnrichedRow) => p.isLowStock);
    return { items: lowOnly, total: lowOnly.length };
  }

  return { items, total };
}

export async function updateInventory(productId: string, stock: number, note?: string) {
  if (!Number.isInteger(stock) || stock < 0) throw new AppError('Stock must be a non-negative integer', 400);
  const product = await prisma.product.findUnique({ where: { id: productId } });
  if (!product) throw new AppError('Product not found', 404);
  if (stock < product.reservedStock) {
    throw new AppError(`Stock cannot be lower than reserved stock (${product.reservedStock})`, 400);
  }

  const diff = stock - product.stock;
  const type: 'RESTOCK' | 'ADJUSTMENT' = diff >= 0 ? 'RESTOCK' : 'ADJUSTMENT';

  return prisma.$transaction([
    prisma.product.update({ where: { id: productId }, data: { stock } }),
    prisma.inventoryTransaction.create({
      data: { productId, type, quantity: diff, note: note || 'Manual adjustment' },
    }),
  ]);
}
