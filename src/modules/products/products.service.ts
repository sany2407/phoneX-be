import { Decimal } from '@prisma/client/runtime/library';
import prisma from '../../config/database';
import type { Prisma } from '@prisma/client';
import { AppError } from '../../middleware/error.middleware';
import { generateSlug } from '../../utils/slug';
import { parsePagination, buildPaginationMeta } from '../../utils/pagination';

const productInclude = {
  // Deterministic primary category: categories[0] is used as the canonical
  // category segment in /products/{category}/{slug}.
  categories: { orderBy: { name: 'asc' as const } },
  deviceModel: {
    include: { brand: true, deviceType: true },
  },
} satisfies Prisma.ProductInclude;

export async function listProducts(query: {
  page?: string;
  limit?: string;
  categoryId?: string;
  search?: string;
  sort?: string;
  isFeatured?: string;
  material?: string;
  finish?: string;
  minRating?: string;
  maxPrice?: string;
  inStock?: string;
  deviceType?: string;
  onSale?: string;
}) {
  const { page, limit, skip } = parsePagination(query);

  const where: Prisma.ProductWhereInput = { isActive: true };
  if (query.categoryId) {
    const ids = query.categoryId.split(',').map((s) => s.trim()).filter(Boolean);
    if (ids.length > 0) where.categories = { some: { id: { in: ids } } };
  }
  if (query.isFeatured === 'true') where.isFeatured = true;
  if (query.material) {
    const values = query.material.split(',').map((s) => s.trim()).filter(Boolean);
    if (values.length === 1) where.material = values[0];
    else if (values.length > 1) where.material = { in: values };
  }
  if (query.finish) {
    const values = query.finish.split(',').map((s) => s.trim()).filter(Boolean);
    if (values.length === 1) where.finish = values[0];
    else if (values.length > 1) where.finish = { in: values };
  }
  if (query.minRating) {
    const min = Number(query.minRating);
    if (Number.isFinite(min)) where.rating = { gte: min };
  }
  if (query.deviceType) {
    where.deviceModel = { is: { deviceType: { slug: query.deviceType } } };
  }
  if (query.maxPrice) {
    const max = Number(query.maxPrice);
    if (Number.isFinite(max)) where.price = { lte: max };
  }
  if (query.inStock === 'true') where.stock = { gt: 0 };
  if (query.onSale === 'true') where.comparePrice = { not: null };
  if (query.search) {
    where.OR = [
      { name: { contains: query.search, mode: 'insensitive' } },
      { description: { contains: query.search, mode: 'insensitive' } },
    ];
  }

  const orderBy: Prisma.ProductOrderByWithRelationInput[] = [];
  switch (query.sort) {
    case 'name_asc': orderBy.push({ name: 'asc' }); break;
    case 'name_desc': orderBy.push({ name: 'desc' }); break;
    case 'newest': orderBy.push({ createdAt: 'desc' }); break;
    case 'rating': orderBy.push({ rating: 'desc' }); break;
    case 'popular': orderBy.push({ reviewCount: 'desc' }); break;
    case 'price-asc': orderBy.push({ price: 'asc' }); break;
    case 'price-desc': orderBy.push({ price: 'desc' }); break;
    case 'featured': orderBy.push({ isFeatured: 'desc' }, { updatedAt: 'desc' }); break;
    default: orderBy.push({ updatedAt: 'desc' });
  }

  const [total, products] = await prisma.$transaction([
    prisma.product.count({ where }),
    prisma.product.findMany({
      where,
      skip,
      take: limit,
      orderBy,
      include: productInclude,
    }),
  ]);

  return { products, pagination: buildPaginationMeta(total, page, limit) };
}

export async function getProductBySlug(slug: string) {
  // `legacySlugs` lets old /products/<slug> links resolve after a rename so
  // the storefront can 301-redirect them to the new canonical URL.
  const product = await prisma.product.findFirst({
    where: {
      isActive: true,
      OR: [{ slug }, { legacySlugs: { has: slug } }],
    },
    include: {
      ...productInclude,
      reviews: {
        where: { isApproved: true },
        take: 5,
        orderBy: { createdAt: 'desc' },
        include: { user: { select: { name: true } } },
      },
    },
  });
  if (!product) throw new AppError('Product not found', 404);
  return product;
}

/** All active products available for one device model (storefront model page). */
export async function getProductsByModel(brandSlug: string, modelSlug: string) {
  const brand = await prisma.deviceBrand.findFirst({
    where: { slug: brandSlug, isActive: true },
    select: { id: true, name: true, slug: true },
  });
  if (!brand) throw new AppError('Brand not found', 404);

  const model = await prisma.deviceModel.findFirst({
    where: { brandId: brand.id, slug: modelSlug, isActive: true },
    include: { brand: true, deviceType: true },
  });
  if (!model) throw new AppError('Model not found', 404);

  const products = await prisma.product.findMany({
    where: { deviceModelId: model.id, isActive: true },
    include: productInclude,
    orderBy: { name: 'asc' },
  });

  return { model, products };
}

export async function getProductFacets() {
  const [materials, finishes] = await prisma.$transaction([
    prisma.product.findMany({
      where: { isActive: true },
      select: { material: true },
      distinct: ['material'],
      orderBy: { material: 'asc' },
    }),
    prisma.product.findMany({
      where: { isActive: true },
      select: { finish: true },
      distinct: ['finish'],
      orderBy: { finish: 'asc' },
    }),
  ]);
  return {
    materials: materials.map((m) => m.material),
    finishes: finishes.map((f) => f.finish),
  };
}

/** Recompute a product's stored rating average + count from approved reviews. */
export async function recomputeProductRating(productId: string) {
  const agg = await prisma.review.aggregate({
    where: { productId, isApproved: true },
    _avg: { rating: true },
    _count: { rating: true },
  });
  await prisma.product.update({
    where: { id: productId },
    data: {
      rating: agg._avg.rating ?? 0,
      reviewCount: agg._count.rating,
    },
  });
}
export async function getFeaturedProducts() {
  return prisma.product.findMany({
    where: { isActive: true, isFeatured: true },
    include: productInclude,
    take: 12,
    orderBy: { updatedAt: 'desc' },
  });
}

export async function searchProducts(query: string) {
  if (!query || query.trim().length < 2) throw new AppError('Search query must be at least 2 characters', 400);
  return prisma.product.findMany({
    where: {
      isActive: true,
      OR: [
        { name: { contains: query, mode: 'insensitive' } },
        { description: { contains: query, mode: 'insensitive' } },
      ],
    },
    include: productInclude,
    take: 20,
  });
}

export interface CreateProductInput {
  name: string;
  description?: string | null;
  deviceModelId: string;
  categoryIds?: string[];
  sku: string;
  price: number;
  comparePrice?: number | null;
  stock?: number;
  reservedStock?: number;
  material?: string;
  finish?: string;
  tags?: string[];
  isNew?: boolean;
  isFeatured?: boolean;
  images?: string[];
  isActive?: boolean;
}

export type UpdateProductInput = Partial<CreateProductInput>;

function toDecimal(value: number): Decimal {
  return new Decimal(value);
}

function normalizeCategoryIds(categoryIds?: string[]): string[] {
  return [...new Set((categoryIds ?? []).map((id) => id.trim()).filter(Boolean))];
}

/**
 * Build the descriptive product slug used by /products/{category}/{slug}:
 * brand + device model + design name + "skins-wraps", with duplicate words
 * removed. Examples:
 *   Apple iPad Air 11-inch / "Ipad 11"    → apple-ipad-air-11-skins-wraps
 *   Apple iPhone 15 Pro / "Spiderman"     → apple-iphone-15-pro-spiderman-skins-wraps
 */
function buildProductSlugBase(
  name: string,
  model: { slug: string; name: string; brand: { slug: string; name: string } }
): string {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const push = (value: string | null | undefined) => {
    if (!value) return;
    for (const token of generateSlug(value).split('-')) {
      if (!token || seen.has(token)) continue;
      seen.add(token);
      tokens.push(token);
    }
  };
  push(model.brand.slug || model.brand.name);
  push(model.slug || model.name);
  push(name);
  push('skins');
  push('wraps');
  return tokens.join('-') || 'product';
}

async function resolveProductSlug(name: string, deviceModelId: string, excludeId?: string): Promise<string> {
  const model = await prisma.deviceModel.findUnique({
    where: { id: deviceModelId },
    select: { slug: true, name: true, brand: { select: { slug: true, name: true } } },
  });
  if (!model) throw new AppError('Device model not found', 404);

  const base = buildProductSlugBase(name, model);
  let slug = base;
  let suffix = 2;
  const collision = () =>
    prisma.product.findFirst({
      where: {
        OR: [{ slug }, { legacySlugs: { has: slug } }],
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      select: { id: true },
    });
  while (await collision()) {
    slug = `${base}-${suffix++}`;
  }
  return slug;
}

async function assertDeviceModelExists(deviceModelId: string) {
  const model = await prisma.deviceModel.findUnique({ where: { id: deviceModelId }, select: { id: true } });
  if (!model) throw new AppError('Device model not found', 404);
}

async function assertCategoriesExist(categoryIds: string[]) {
  if (categoryIds.length === 0) throw new AppError('At least one category is required', 400);
  const count = await prisma.category.count({ where: { id: { in: categoryIds } } });
  if (count !== categoryIds.length) throw new AppError('One or more categories not found', 404);
}

export async function createProduct(data: CreateProductInput) {
  const name = data.name?.trim();
  if (!name) throw new AppError('Product name is required', 400);
  if (!data.deviceModelId) throw new AppError('Device model is required', 400);
  const sku = data.sku?.trim();
  if (!sku) throw new AppError('SKU is required', 400);
  if (data.price === undefined || data.price === null || !Number.isFinite(Number(data.price)) || Number(data.price) < 0) {
    throw new AppError('A valid price is required', 400);
  }
  if (data.comparePrice != null && (!Number.isFinite(Number(data.comparePrice)) || Number(data.comparePrice) < 0)) {
    throw new AppError('Compare price must be a valid number', 400);
  }
  if (data.stock !== undefined && (!Number.isInteger(Number(data.stock)) || Number(data.stock) < 0)) {
    throw new AppError('Stock must be a non-negative integer', 400);
  }

  const categoryIds = normalizeCategoryIds(data.categoryIds);
  await assertCategoriesExist(categoryIds);
  await assertDeviceModelExists(data.deviceModelId);
  const slug = await resolveProductSlug(name, data.deviceModelId);

  return prisma.product.create({
    data: {
      name,
      slug,
      description: data.description ?? null,
      deviceModelId: data.deviceModelId,
      categories: { connect: categoryIds.map((id) => ({ id })) },
      sku,
      price: toDecimal(data.price),
      comparePrice: data.comparePrice != null ? toDecimal(data.comparePrice) : null,
      stock: data.stock ?? 0,
      reservedStock: data.reservedStock ?? 0,
      material: data.material ?? undefined,
      finish: data.finish ?? undefined,
      tags: data.tags ?? [],
      isNew: data.isNew ?? false,
      isFeatured: data.isFeatured ?? false,
      images: data.images ?? [],
      isActive: data.isActive ?? true,
    },
    include: productInclude,
  });
}

export async function updateProduct(id: string, data: UpdateProductInput) {
  const existing = await findProductById(id);
  const updateData: Prisma.ProductUpdateInput = {};

  // Rename the slug whenever the design name or device model changes, keeping
  // the previous slug so old /products/<slug> links still resolve + redirect.
  if (data.name !== undefined || data.deviceModelId !== undefined) {
    const nextName = data.name !== undefined ? data.name.trim() : existing.name;
    if (!nextName) throw new AppError('Product name is required', 400);
    const nextModelId = data.deviceModelId ?? existing.deviceModelId;
    if (data.name !== undefined) updateData.name = nextName;
    if (data.deviceModelId !== undefined) {
      await assertDeviceModelExists(data.deviceModelId);
      updateData.deviceModel = { connect: { id: data.deviceModelId } };
    }
    const nextSlug = await resolveProductSlug(nextName, nextModelId, id);
    if (nextSlug !== existing.slug) {
      updateData.slug = nextSlug;
      updateData.legacySlugs = {
        set: [
          ...new Set([...existing.legacySlugs, existing.slug]),
        ].filter((s) => s !== nextSlug),
      };
    }
  }
  if (data.description !== undefined) updateData.description = data.description;
  if (data.categoryIds !== undefined) {
    const categoryIds = normalizeCategoryIds(data.categoryIds);
    await assertCategoriesExist(categoryIds);
    updateData.categories = { set: categoryIds.map((categoryId) => ({ id: categoryId })) };
  }
  if (data.sku !== undefined) {
    const sku = data.sku.trim();
    if (!sku) throw new AppError('SKU is required', 400);
    updateData.sku = sku;
  }
  if (data.price !== undefined) {
    if (!Number.isFinite(Number(data.price)) || Number(data.price) < 0) {
      throw new AppError('A valid price is required', 400);
    }
    updateData.price = toDecimal(data.price);
  }
  if (data.comparePrice !== undefined) {
    if (data.comparePrice != null && (!Number.isFinite(Number(data.comparePrice)) || Number(data.comparePrice) < 0)) {
      throw new AppError('Compare price must be a valid number', 400);
    }
    updateData.comparePrice = data.comparePrice != null ? toDecimal(data.comparePrice) : null;
  }
  if (data.stock !== undefined) {
    if (!Number.isInteger(Number(data.stock)) || Number(data.stock) < 0) {
      throw new AppError('Stock must be a non-negative integer', 400);
    }
    updateData.stock = data.stock;
  }
  if (data.reservedStock !== undefined) updateData.reservedStock = data.reservedStock;
  if (data.material !== undefined) updateData.material = data.material;
  if (data.finish !== undefined) updateData.finish = data.finish;
  if (data.tags !== undefined) updateData.tags = data.tags;
  if (data.isNew !== undefined) updateData.isNew = data.isNew;
  if (data.isFeatured !== undefined) updateData.isFeatured = data.isFeatured;
  if (data.images !== undefined) updateData.images = data.images;
  if (data.isActive !== undefined) updateData.isActive = data.isActive;

  return prisma.product.update({ where: { id }, data: updateData, include: productInclude });
}

export async function deleteProduct(id: string) {
  await findProductById(id);
  return prisma.product.update({ where: { id }, data: { isActive: false } });
}

export async function addProductImages(id: string, imageUrls: string[]) {
  const product = await findProductById(id);
  return prisma.product.update({
    where: { id },
    data: { images: [...product.images, ...imageUrls] },
  });
}

async function findProductById(id: string) {
  const product = await prisma.product.findUnique({ where: { id } });
  if (!product) throw new AppError('Product not found', 404);
  return product;
}
