-- Normalize pre-existing custom_skin_prices tables (created outside Prisma
-- migrations in some environments) to match the Prisma schema exactly.

ALTER TABLE "custom_skin_prices" ALTER COLUMN "updatedAt" DROP DEFAULT;

ALTER TABLE "custom_skin_prices" DROP CONSTRAINT IF EXISTS "custom_skin_prices_deviceModelId_fkey";
ALTER TABLE "custom_skin_prices"
  ADD CONSTRAINT "custom_skin_prices_deviceModelId_fkey"
  FOREIGN KEY ("deviceModelId") REFERENCES "device_models"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
