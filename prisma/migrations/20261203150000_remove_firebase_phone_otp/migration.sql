-- Remove deprecated Firebase Phone OTP verification & phone-only auth columns from users
DROP INDEX IF EXISTS "users_firebase_uid_key";
DROP INDEX IF EXISTS "uq_users_firebase_uid";

ALTER TABLE "users"
  DROP COLUMN IF EXISTS "phone_verified_at",
  DROP COLUMN IF EXISTS "firebase_uid";
