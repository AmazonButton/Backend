-- Allow controlled negative balance on store_wallets for COD commission debit
-- App-level credit limit blocks new COD orders at balance <= -100000 VND;
-- DB floor (-1000000 VND) prevents in-flight COD deliveries from failing while preserving frozen_balance >= 0.
ALTER TABLE store_wallets
  DROP CONSTRAINT IF EXISTS chk_store_wallets_non_negative_balance;

ALTER TABLE store_wallets
  ADD CONSTRAINT chk_store_wallets_non_negative_balance
  CHECK (balance >= -1000000 AND frozen_balance >= 0);
