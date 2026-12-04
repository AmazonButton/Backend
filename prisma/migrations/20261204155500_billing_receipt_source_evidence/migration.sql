ALTER TABLE "billing_payment_receipts"
  ADD COLUMN IF NOT EXISTS "source_bank_bin" VARCHAR(10),
  ADD COLUMN IF NOT EXISTS "source_account_masked" VARCHAR(32),
  ADD COLUMN IF NOT EXISTS "source_account_hash" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "source_account_encrypted" TEXT,
  ADD COLUMN IF NOT EXISTS "source_account_name" VARCHAR(255),
  ADD COLUMN IF NOT EXISTS "source_evidence_status" VARCHAR(32) NOT NULL DEFAULT 'MISSING';
