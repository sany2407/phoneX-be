import prisma from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import type { Prisma } from '@prisma/client';

const wishlistItemInclude = {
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
} satisfies Prisma.WishlistItemInclude;

export async function getWishlist(userId: string) {
  const wishlist = await prisma.wishlist.findUnique({
    where: { userId },
    include: { items: { include: wishlistItemInclude, orderBy: { createdAt: 'desc' } } },
  });
  if (!wishlist) throw new AppError('Wishlist not found', 404);
  return wishlist;
}

export async function addToWishlist(userId: string, productId: string) {
  if (!productId) throw new AppError('productId is required', 400);
  const wishlist = await prisma.wishlist.findUnique({ where: { userId } });
  if (!wishlist) throw new AppError('Wishlist not found', 404);

  const product = await prisma.product.findUnique({ where: { id: productId } });
  if (!product || !product.isActive) throw new AppError('Product not found', 404);

  // Upsert — idempotent
  return prisma.wishlistItem.upsert({
    where: { wishlistId_productId: { wishlistId: wishlist.id, productId } },
    create: { wishlistId: wishlist.id, productId },
    update: {},
    include: wishlistItemInclude,
  });
}

export async function removeFromWishlist(userId: string, productId: string) {
  const wishlist = await prisma.wishlist.findUnique({ where: { userId } });
  if (!wishlist) throw new AppError('Wishlist not found', 404);

  await prisma.wishlistItem.deleteMany({
    where: { wishlistId: wishlist.id, productId },
  });
}
