CREATE OR REPLACE FUNCTION "fn_guard_locked_refund_obligation_snapshot"()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.snapshot_locked_at IS NOT NULL
     AND OLD.target_account_encrypted IS NOT NULL
     AND OLD.target_account_hash IS NOT NULL THEN
    IF NEW.receipt_id IS DISTINCT FROM OLD.receipt_id
       OR NEW.order_id IS DISTINCT FROM OLD.order_id
       OR NEW.refund_amount IS DISTINCT FROM OLD.refund_amount
       OR NEW.target_bank_bin IS DISTINCT FROM OLD.target_bank_bin
       OR NEW.target_account_encrypted IS DISTINCT FROM OLD.target_account_encrypted
       OR NEW.target_account_hash IS DISTINCT FROM OLD.target_account_hash
       OR NEW.target_account_masked IS DISTINCT FROM OLD.target_account_masked
       OR NEW.target_account_name IS DISTINCT FROM OLD.target_account_name THEN
      RAISE EXCEPTION 'IMMUTABLE_REFUND_SNAPSHOT: cannot mutate beneficiary snapshot or amount once locked on obligation %', OLD.obligation_id;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

UPDATE "payment_refund_obligations"
SET "snapshot_locked_at" = NULL
WHERE "status" = 'PENDING_RECIPIENT_VERIFICATION'
  AND ("target_account_encrypted" IS NULL OR "target_account_hash" IS NULL)
  AND "snapshot_locked_at" IS NOT NULL;
