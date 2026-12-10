-- Add active_store_id + 120s cancel window default on iot_button, button_keymaps for 4x4 keypad multi-store mapping,
-- and update active Kit rental package to a single 250,000 VND (9 keys, multi-store) package.

ALTER TABLE "iot_button"
  ADD COLUMN IF NOT EXISTS "active_store_id" BIGINT;

ALTER TABLE "iot_button"
  ALTER COLUMN "cancel_window_seconds" SET DEFAULT 120;

UPDATE "iot_button"
  SET "cancel_window_seconds" = 120
  WHERE "cancel_window_seconds" IS NULL OR "cancel_window_seconds" = 60;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'iot_button_active_store_id_fkey'
  ) THEN
    ALTER TABLE "iot_button"
      ADD CONSTRAINT "iot_button_active_store_id_fkey"
      FOREIGN KEY ("active_store_id") REFERENCES "store"("store_id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "button_keymaps" (
  "keymap_id" BIGSERIAL NOT NULL,
  "button_id" BIGINT NOT NULL,
  "key_code" VARCHAR(8) NOT NULL,
  "store_id" BIGINT NOT NULL,
  "product_id" BIGINT NOT NULL,
  "quantity" INTEGER NOT NULL DEFAULT 1,
  "label" VARCHAR(64),
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "button_keymaps_pkey" PRIMARY KEY ("keymap_id"),
  CONSTRAINT "chk_button_keymaps_key_code" CHECK ("key_code" IN ('1','2','3','4','5','6','7','8','9')),
  CONSTRAINT "chk_button_keymaps_quantity" CHECK ("quantity" >= 1 AND "quantity" <= 99),
  CONSTRAINT "button_keymaps_button_id_fkey" FOREIGN KEY ("button_id") REFERENCES "iot_button"("button_id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "button_keymaps_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "store"("store_id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "button_keymaps_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "product"("product_id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "uq_button_keymaps_button_key" ON "button_keymaps"("button_id", "key_code");
CREATE INDEX IF NOT EXISTS "idx_button_keymaps_button" ON "button_keymaps"("button_id");
CREATE INDEX IF NOT EXISTS "idx_button_keymaps_store_product" ON "button_keymaps"("store_id", "product_id");

-- Consolidate live Store/Customer rental packages into one 250,000 VND Kit package (full 9 keys, multi-store)
UPDATE "rental_packages"
  SET
    "package_name" = 'Gói thuê Kit 9 phím đa cửa hàng',
    "description" = '1 bộ Kit ESP32-S3 + OLED + Keypad 4x4 (dùng full 9 phím, đặt hàng đa cửa hàng trong bán kính 5km)',
    "button_quantity" = 1,
    "monthly_price" = 0,
    "deposit_fee" = 250000,
    "is_active" = true,
    "updated_at" = CURRENT_TIMESTAMP
  WHERE "package_code" = 'GOI_30DAY';

UPDATE "rental_packages"
  SET
    "is_active" = false,
    "updated_at" = CURRENT_TIMESTAMP
  WHERE "package_code" IN ('COC_3_NUT', 'COC_5_NUT');
