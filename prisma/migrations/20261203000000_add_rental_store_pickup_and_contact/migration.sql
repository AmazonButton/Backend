-- Add store pickup payment method and recipient contact snapshot fields to button_rentals
ALTER TABLE "button_rentals"
  ADD COLUMN IF NOT EXISTS "payment_method" VARCHAR(30) NOT NULL DEFAULT 'PAYOS',
  ADD COLUMN IF NOT EXISTS "recipient_name" VARCHAR(150),
  ADD COLUMN IF NOT EXISTS "recipient_phone" VARCHAR(30),
  ADD COLUMN IF NOT EXISTS "delivery_address" TEXT,
  ADD COLUMN IF NOT EXISTS "note" TEXT;
