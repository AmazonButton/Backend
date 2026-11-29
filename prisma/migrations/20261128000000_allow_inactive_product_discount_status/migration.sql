-- Allow INACTIVE alongside ACTIVE, EXPIRED, DISABLED on product_discount.status
ALTER TABLE "product_discount"
DROP CONSTRAINT IF EXISTS "product_discount_status_check";

ALTER TABLE "product_discount"
ADD CONSTRAINT "product_discount_status_check"
CHECK ("status" IN ('ACTIVE', 'EXPIRED', 'DISABLED', 'INACTIVE'));
