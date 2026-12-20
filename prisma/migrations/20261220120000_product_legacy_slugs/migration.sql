-- Descriptive product URLs: /products/{category}/{slug}.
-- Keep every previous slug so old /products/<slug> links can 301-redirect
-- to the product's new canonical URL.
ALTER TABLE "products" ADD COLUMN "legacySlugs" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
