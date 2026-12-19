import { Decimal } from '@prisma/client/runtime/library';
import prisma from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import type { Prisma } from '@prisma/client';

const cartItemInclude = {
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
} satisfies Prisma.CartItemInclude;

export async function getCart(userId: string) {
  const cart = await prisma.cart.findUnique({
    where: { userId },
    include: { items: { include: cartItemInclude, orderBy: { createdAt: 'asc' } } },
  });
  if (!cart) throw new AppError('Cart not found', 404);

  const totals = calculateCartTotals(cart.items);
  return { ...cart, ...totals };
}

export async function addItem(userId: string, productId: string, quantity: number) {
  if (!productId) throw new AppError('productId is required', 400);
  if (!Number.isInteger(quantity) || quantity < 1) throw new AppError('Quantity must be at least 1', 400);

  const cart = await prisma.cart.findUnique({ where: { userId } });
  if (!cart) throw new AppError('Cart not found', 404);

  const product = await prisma.product.findUnique({ where: { id: productId } });
  if (!product || !product.isActive) throw new AppError('Product not found or unavailable', 404);

  const available = product.stock - product.reservedStock;
  if (available < quantity) throw new AppError(`Only ${available} item(s) in stock`, 400);

  const existingItem = await prisma.cartItem.findFirst({
    where: { cartId: cart.id, productId, isCustomSkin: false },
  });

  if (existingItem) {
    const newQty = existingItem.quantity + quantity;
    if (available < newQty) throw new AppError(`Only ${available} item(s) in stock`, 400);
    return prisma.cartItem.update({
      where: { id: existingItem.id },
      data: { quantity: newQty },
      include: cartItemInclude,
    });
  }

  return prisma.cartItem.create({
    data: { cartId: cart.id, productId, quantity },
    include: cartItemInclude,
  });
}

export async function updateItem(userId: string, cartItemId: string, quantity: number) {
  if (!Number.isInteger(quantity) || quantity < 1) throw new AppError('Quantity must be at least 1', 400);

  const cart = await prisma.cart.findUnique({ where: { userId } });
  if (!cart) throw new AppError('Cart not found', 404);

  const item = await prisma.cartItem.findFirst({
    where: { id: cartItemId, cartId: cart.id },
    include: { product: true },
  });
  if (!item) throw new AppError('Cart item not found', 404);

  const available = item.product.stock - item.product.reservedStock;
  if (available < quantity) throw new AppError(`Only ${available} item(s) in stock`, 400);

  return prisma.cartItem.update({
    where: { id: cartItemId },
    data: { quantity },
    include: cartItemInclude,
  });
}

export async function removeItem(userId: string, cartItemId: string) {
  const cart = await prisma.cart.findUnique({ where: { userId } });
  if (!cart) throw new AppError('Cart not found', 404);

  const item = await prisma.cartItem.findFirst({ where: { id: cartItemId, cartId: cart.id } });
  if (!item) throw new AppError('Cart item not found', 404);

  await prisma.cartItem.delete({ where: { id: cartItemId } });
}

export async function clearCart(userId: string) {
  const cart = await prisma.cart.findUnique({ where: { userId } });
  if (!cart) throw new AppError('Cart not found', 404);
  await prisma.cartItem.deleteMany({ where: { cartId: cart.id } });
}

export function calculateCartTotals(items: Array<{ quantity: number; product: { price: Decimal } }>) {
  const subtotal = items.reduce((sum, item) => {
    return sum + Number(item.product.price) * item.quantity;
  }, 0);
  return {
    subtotal: parseFloat(subtotal.toFixed(2)),
    itemCount: items.reduce((sum, item) => sum + item.quantity, 0),
  };
}
