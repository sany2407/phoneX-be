-- Google sign-in support.
--
-- Accounts created through Google have no password until the customer sets
-- one via the password-reset flow, so passwordHash must be nullable. googleId
-- is Google's stable subject id and is unique per Google account.

ALTER TABLE "users" ALTER COLUMN "passwordHash" DROP NOT NULL;

ALTER TABLE "users" ADD COLUMN "googleId" TEXT;

CREATE UNIQUE INDEX "users_googleId_key" ON "users"("googleId");
