-- CreateTable: Web OTA Firmware Releases
CREATE TABLE IF NOT EXISTS "ota_releases" (
    "release_id" BIGSERIAL NOT NULL,
    "version" VARCHAR(100) NOT NULL,
    "bin_url" VARCHAR(1000) NOT NULL,
    "notes" TEXT,
    "target_scope" VARCHAR(20) NOT NULL DEFAULT 'ALL',
    "target_device_id" VARCHAR(100),
    "created_by" VARCHAR(120),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ota_releases_pkey" PRIMARY KEY ("release_id")
);

CREATE INDEX IF NOT EXISTS "idx_ota_releases_scope_device" ON "ota_releases"("target_scope", "target_device_id", "created_at" DESC);
