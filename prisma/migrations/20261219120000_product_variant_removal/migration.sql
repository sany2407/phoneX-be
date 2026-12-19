-- Remove the ProductVariant concept: one product row per design/device-model,
-- with product-level price/stock/SKU and many-to-many categories.
-- Also adds the payment-reliability tables (webhook events, attempts,
-- stock reservations, refunds) and backfills custom-skin prerequisites that
-- may already exist in some environments.

-- ─── New enums (payment reliability) ────────────────────
CREATE TYPE "WebhookEventStatus" AS ENUM ('RECEIVED', 'PROCESSED', 'FAILED', 'SKIPPED');
CREATE TYPE "RefundStatus" AS ENUM ('PENDING', 'PROCESSED', 'FAILED');

-- ─── Custom skin prerequisites (idempotent) ─────────────
CREATE TABLE IF NOT EXISTS "custom_skin_prices" (
    "id" TEXT NOT NULL,
    "deviceModelId" TEXT NOT NULL,
    "price" DECIMAL(10,2) NOT NULL,
    "comparePrice" DECIMAL(10,2),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "custom_skin_prices_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "custom_skin_prices_deviceModelId_key"
    ON "custom_skin_prices"("deviceModelId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'custom_skin_prices_deviceModelId_fkey'
      AND conrelid = '"custom_skin_prices"'::regclass
  ) THEN
    ALTER TABLE "custom_skin_prices"
      ADD CONSTRAINT "custom_skin_prices_deviceModelId_fkey"
      FOREIGN KEY ("deviceModelId") REFERENCES "device_models"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "cart_items" ADD COLUMN IF NOT EXISTS "customImageUrl" TEXT;
ALTER TABLE "cart_items" ADD COLUMN IF NOT EXISTS "isCustomSkin" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "customImageUrl" TEXT;
ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "isCustomSkin" BOOLEAN NOT NULL DEFAULT false;

-- ─── Product-level fields ───────────────────────────────
ALTER TABLE "products"
  ADD COLUMN "deviceModelId" TEXT,
  ADD COLUMN "sku" TEXT,
  ADD COLUMN "price" DECIMAL(10,2),
  ADD COLUMN "comparePrice" DECIMAL(10,2),
  ADD COLUMN "stock" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "reservedStock" INTEGER NOT NULL DEFAULT 0;

-- Keep product artwork first, then any variant-specific mockups not already present.
CREATE FUNCTION pg_temp.merge_images(a TEXT[], b TEXT[]) RETURNS TEXT[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN a IS NULL OR cardinality(a) = 0 THEN COALESCE(b, ARRAY[]::TEXT[])
    WHEN b IS NULL OR cardinality(b) = 0 THEN a
    ELSE a || COALESCE(
      (SELECT array_agg(x) FROM unnest(b) AS x WHERE NOT (x = ANY(a))),
      ARRAY[]::TEXT[]
    )
  END
$$;

-- Map every existing variant to its product row. The first (preferably active)
-- variant per product keeps the original product id; any extra variants become
-- their own product rows with freshly generated ids.
CREATE TEMP TABLE "_variant_product_map" (
  "variantId" TEXT PRIMARY KEY,
  "productId" TEXT NOT NULL
);

INSERT INTO "_variant_product_map" ("variantId", "productId")
SELECT
  v."id",
  CASE
    WHEN ROW_NUMBER() OVER (
      PARTITION BY v."productId"
      ORDER BY v."isActive" DESC, v."createdAt", v."id"
    ) = 1 THEN v."productId"
    ELSE gen_random_uuid()::text
  END
FROM "product_variants" v;

-- Products that only had extra variants: create the extra product rows first.
INSERT INTO "products" (
  "id", "name", "slug", "description", "categoryId", "images",
  "isActive", "isFeatured", "createdAt", "updatedAt",
  "finish", "isNew", "material", "rating", "reviewCount", "tags",
  "deviceModelId", "sku", "price", "comparePrice", "stock", "reservedStock"
)
SELECT
  m."productId",
  p."name",
  p."slug" || '-' || substr(v."id", 1, 8),
  p."description",
  p."categoryId",
  pg_temp.merge_images(p."images", v."images"),
  p."isActive" AND v."isActive",
  p."isFeatured",
  p."createdAt",
  p."updatedAt",
  p."finish",
  p."isNew",
  p."material",
  p."rating",
  p."reviewCount",
  p."tags",
  v."deviceModelId",
  v."sku",
  v."price",
  v."comparePrice",
  v."stock",
  v."reservedStock"
FROM "product_variants" v
JOIN "_variant_product_map" m ON m."variantId" = v."id"
JOIN "products" p ON p."id" = v."productId"
WHERE m."productId" <> v."productId";

-- Primary variants backfill the original product rows.
UPDATE "products" p
SET
  "deviceModelId" = v."deviceModelId",
  "sku" = v."sku",
  "price" = v."price",
  "comparePrice" = v."comparePrice",
  "stock" = v."stock",
  "reservedStock" = v."reservedStock",
  "images" = pg_temp.merge_images(p."images", v."images"),
  "isActive" = p."isActive" AND v."isActive"
FROM "product_variants" v
JOIN "_variant_product_map" m ON m."variantId" = v."id"
WHERE m."productId" = p."id"
  AND v."productId" = p."id";

-- Legacy products created without any variant cannot be sold under the new
-- model. Keep them for data preservation but deactivate them and park them on
-- an existing device model with a unique placeholder SKU.
UPDATE "products" p
SET
  "deviceModelId" = (
    SELECT dm."id" FROM "device_models" dm
    ORDER BY dm."isActive" DESC, dm."createdAt", dm."id"
    LIMIT 1
  ),
  "sku" = 'MIGRATED-NO-VARIANT-' || p."id",
  "price" = 0,
  "isActive" = false
WHERE NOT EXISTS (
  SELECT 1 FROM "product_variants" v WHERE v."productId" = p."id"
);

-- ─── Many-to-many categories ────────────────────────────
CREATE TABLE "_CategoryToProduct" (
  "A" TEXT NOT NULL,
  "B" TEXT NOT NULL
);

INSERT INTO "_CategoryToProduct" ("A", "B")
SELECT DISTINCT p."categoryId", p."id"
FROM "products" p
WHERE p."categoryId" IS NOT NULL;

CREATE UNIQUE INDEX "_CategoryToProduct_AB_unique" ON "_CategoryToProduct"("A", "B");
CREATE INDEX "_CategoryToProduct_B_index" ON "_CategoryToProduct"("B");

ALTER TABLE "_CategoryToProduct"
  ADD CONSTRAINT "_CategoryToProduct_A_fkey"
  FOREIGN KEY ("A") REFERENCES "categories"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "_CategoryToProduct"
  ADD CONSTRAINT "_CategoryToProduct_B_fkey"
  FOREIGN KEY ("B") REFERENCES "products"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "products" DROP CONSTRAINT IF EXISTS "products_categoryId_fkey";
ALTER TABLE "products" DROP COLUMN "categoryId";

ALTER TABLE "products"
  ALTER COLUMN "deviceModelId" SET NOT NULL,
  ALTER COLUMN "sku" SET NOT NULL,
  ALTER COLUMN "price" SET NOT NULL;

CREATE UNIQUE INDEX "products_sku_key" ON "products"("sku");

ALTER TABLE "products"
  ADD CONSTRAINT "products_deviceModelId_fkey"
  FOREIGN KEY ("deviceModelId") REFERENCES "device_models"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- ─── Cart items ─────────────────────────────────────────
ALTER TABLE "cart_items" ADD COLUMN "productId" TEXT;

UPDATE "cart_items" ci
SET "productId" = m."productId"
FROM "_variant_product_map" m
WHERE m."variantId" = ci."variantId";

DELETE FROM "cart_items"
WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id",
           ROW_NUMBER() OVER (PARTITION BY "cartId", "productId" ORDER BY "createdAt", "id") AS rn
    FROM "cart_items"
  ) ranked
  WHERE rn > 1
);

ALTER TABLE "cart_items" ALTER COLUMN "productId" SET NOT NULL;

DROP INDEX IF EXISTS "cart_items_cartId_variantId_key";
ALTER TABLE "cart_items" DROP CONSTRAINT IF EXISTS "cart_items_variantId_fkey";
ALTER TABLE "cart_items" DROP COLUMN "variantId";

ALTER TABLE "cart_items"
  ADD CONSTRAINT "cart_items_productId_fkey"
  FOREIGN KEY ("productId") REFERENCES "products"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- ─── Wishlist items ─────────────────────────────────────
ALTER TABLE "wishlist_items" ADD COLUMN "productId" TEXT;

UPDATE "wishlist_items" wi
SET "productId" = m."productId"
FROM "_variant_product_map" m
WHERE m."variantId" = wi."variantId";

DELETE FROM "wishlist_items"
WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id",
           ROW_NUMBER() OVER (PARTITION BY "wishlistId", "productId" ORDER BY "createdAt", "id") AS rn
    FROM "wishlist_items"
  ) ranked
  WHERE rn > 1
);

ALTER TABLE "wishlist_items" ALTER COLUMN "productId" SET NOT NULL;

DROP INDEX IF EXISTS "wishlist_items_wishlistId_variantId_key";
ALTER TABLE "wishlist_items" DROP CONSTRAINT IF EXISTS "wishlist_items_variantId_fkey";
ALTER TABLE "wishlist_items" DROP COLUMN "variantId";

CREATE UNIQUE INDEX "wishlist_items_wishlistId_productId_key"
  ON "wishlist_items"("wishlistId", "productId");

ALTER TABLE "wishlist_items"
  ADD CONSTRAINT "wishlist_items_productId_fkey"
  FOREIGN KEY ("productId") REFERENCES "products"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- ─── Order items ────────────────────────────────────────
ALTER TABLE "order_items" ADD COLUMN "productId" TEXT;

UPDATE "order_items" oi
SET "productId" = m."productId"
FROM "_variant_product_map" m
WHERE m."variantId" = oi."variantId";

ALTER TABLE "order_items" ALTER COLUMN "productId" SET NOT NULL;

ALTER TABLE "order_items" DROP CONSTRAINT IF EXISTS "order_items_variantId_fkey";
ALTER TABLE "order_items" DROP COLUMN "variantId";

ALTER TABLE "order_items"
  ADD CONSTRAINT "order_items_productId_fkey"
  FOREIGN KEY ("productId") REFERENCES "products"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- ─── Inventory transactions ──────────────────────────────
ALTER TABLE "inventory_transactions" ADD COLUMN "productId" TEXT;

UPDATE "inventory_transactions" it
SET "productId" = m."productId"
FROM "_variant_product_map" m
WHERE m."variantId" = it."variantId";

ALTER TABLE "inventory_transactions" ALTER COLUMN "productId" SET NOT NULL;

ALTER TABLE "inventory_transactions" DROP CONSTRAINT IF EXISTS "inventory_transactions_variantId_fkey";
ALTER TABLE "inventory_transactions" DROP COLUMN "variantId";

ALTER TABLE "inventory_transactions"
  ADD CONSTRAINT "inventory_transactions_productId_fkey"
  FOREIGN KEY ("productId") REFERENCES "products"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- ─── Drop variant storage ───────────────────────────────
DROP TABLE "product_variants";
DROP TABLE "_variant_product_map";

-- ─── Payment reliability tables ─────────────────────────
ALTER TABLE "orders" ADD COLUMN "reservationExpiresAt" TIMESTAMP(3);

CREATE TABLE "payment_webhook_events" (
    "id" TEXT NOT NULL,
    "razorpayEventId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "WebhookEventStatus" NOT NULL DEFAULT 'RECEIVED',
    "errorMessage" TEXT,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_webhook_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "payment_webhook_events_razorpayEventId_key"
  ON "payment_webhook_events"("razorpayEventId");

CREATE TABLE "payment_attempts" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "razorpayOrderId" TEXT,
    "razorpayPaymentId" TEXT,
    "amount" DECIMAL(10,2) NOT NULL,
    "status" "PaymentRecordStatus" NOT NULL DEFAULT 'CREATED',
    "failureReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_attempts_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "payment_attempts"
  ADD CONSTRAINT "payment_attempts_orderId_fkey"
  FOREIGN KEY ("orderId") REFERENCES "orders"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "stock_reservations" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "isReleased" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_reservations_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "stock_reservations"
  ADD CONSTRAINT "stock_reservations_orderId_fkey"
  FOREIGN KEY ("orderId") REFERENCES "orders"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "stock_reservations"
  ADD CONSTRAINT "stock_reservations_productId_fkey"
  FOREIGN KEY ("productId") REFERENCES "products"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "refunds" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "razorpayRefundId" TEXT,
    "amount" DECIMAL(10,2) NOT NULL,
    "reason" TEXT,
    "status" "RefundStatus" NOT NULL DEFAULT 'PENDING',
    "initiatedBy" TEXT NOT NULL,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "refunds_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "refunds_razorpayRefundId_key" ON "refunds"("razorpayRefundId");

ALTER TABLE "refunds"
  ADD CONSTRAINT "refunds_orderId_fkey"
  FOREIGN KEY ("orderId") REFERENCES "orders"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "refunds"
  ADD CONSTRAINT "refunds_paymentId_fkey"
  FOREIGN KEY ("paymentId") REFERENCES "payments"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
