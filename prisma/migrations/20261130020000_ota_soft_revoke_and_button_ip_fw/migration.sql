-- Additive migration: soft-revoke fields on ota_releases + ip_address & firmware_version on iot_button
ALTER TABLE "ota_releases"
  ADD COLUMN IF NOT EXISTS "active" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "revoked_at" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "idx_ota_releases_active_scope_device"
  ON "ota_releases"("active", "target_scope", "target_device_id", "created_at" DESC);

ALTER TABLE "iot_button"
  ADD COLUMN IF NOT EXISTS "ip_address" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "firmware_version" VARCHAR(100);
