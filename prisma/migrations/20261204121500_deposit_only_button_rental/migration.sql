-- Convert Customer Button Rental from monthly rent + deposit to Deposit-Only
-- 0. Drop obsolete monthly-rent snapshot immutability trigger/constraint and allow NULL end_date
DROP TRIGGER IF EXISTS "trg_protect_rental_monthly_snapshot" ON "button_rentals";
DROP FUNCTION IF EXISTS "protect_rental_monthly_snapshot"();
ALTER TABLE "button_rentals" DROP CONSTRAINT IF EXISTS "ck_rental_monthly_snapshot";
ALTER TABLE "button_rentals" ALTER COLUMN "end_date" DROP NOT NULL;

-- 1. Zero out monthly prices on rental packages and button rentals; clear monthly expiry fields
UPDATE "rental_packages"
SET "monthly_price" = 0;

UPDATE "button_rentals"
SET
  "total_rent_amount" = 0,
  "rent_per_button" = 0,
  "monthly_rent_per_button_snapshot" = 0,
  "paid_through" = NULL,
  "effective_expires_at" = NULL,
  "end_date" = NULL;

UPDATE "button_rentals"
SET "status" = 'ACTIVE'
WHERE "status" = 'EXPIRED';

-- 2. Unlock IoT buttons that were locked due to rental expiry (preserve customer child lock)
UPDATE "iot_button"
SET "can_order" = true
WHERE "rental_id" IS NOT NULL
  AND "status" = 'ACTIVE'
  AND "customer_child_lock" = false;

-- 3. Remove monthly rent payment receipts, cash receipts, cash vouchers, lines, and extension charges
DELETE FROM "store_cash_receipts"
WHERE "charge_id" IN (
  SELECT "charge_id"
  FROM "billing_charges"
  WHERE "purpose" = 'RENTAL_EXTENSION'
);

DELETE FROM "store_cash_vouchers"
WHERE "charge_id" IN (
  SELECT "charge_id"
  FROM "billing_charges"
  WHERE "purpose" = 'RENTAL_EXTENSION'
);

DELETE FROM "billing_payment_receipts"
WHERE "charge_id" IN (
  SELECT "charge_id"
  FROM "billing_charges"
  WHERE "purpose" = 'RENTAL_EXTENSION'
);

DELETE FROM "billing_charge_lines"
WHERE "line_type" IN ('RENT', 'STORE_RENT');

DELETE FROM "billing_charges"
WHERE "purpose" = 'RENTAL_EXTENSION';

-- 4. Recalculate remaining RENTAL_INITIAL charges & linked cash vouchers/receipts strictly from DEPOSIT lines
ALTER TABLE "store_cash_receipts"
  DROP CONSTRAINT IF EXISTS "store_cash_receipts_voucher_binding_fkey";

ALTER TABLE "store_cash_vouchers"
  DROP CONSTRAINT IF EXISTS "store_cash_vouchers_charge_id_target_type_rental_id_amount_fkey";

UPDATE "billing_charges" AS bc
SET "total_amount" = COALESCE((
  SELECT SUM(bcl."amount")
  FROM "billing_charge_lines" AS bcl
  WHERE bcl."charge_id" = bc."charge_id"
), 0)
WHERE bc."purpose" = 'RENTAL_INITIAL';

UPDATE "store_cash_vouchers" AS scv
SET "amount" = bc."total_amount"
FROM "billing_charges" AS bc
WHERE scv."charge_id" = bc."charge_id"
  AND bc."purpose" = 'RENTAL_INITIAL';

UPDATE "store_cash_receipts" AS scr
SET "amount" = scv."amount"
FROM "store_cash_vouchers" AS scv
WHERE scr."voucher_id" = scv."id";

ALTER TABLE "store_cash_vouchers"
  ADD CONSTRAINT "store_cash_vouchers_charge_id_target_type_rental_id_amount_fkey"
  FOREIGN KEY ("charge_id", "target_type", "rental_id", "amount")
  REFERENCES "billing_charges"("charge_id", "target_type", "target_id", "total_amount")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "store_cash_receipts"
  ADD CONSTRAINT "store_cash_receipts_voucher_binding_fkey"
  FOREIGN KEY ("voucher_id", "charge_id", "collecting_store_id", "amount")
  REFERENCES "store_cash_vouchers"("id", "charge_id", "collecting_store_id", "amount")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
