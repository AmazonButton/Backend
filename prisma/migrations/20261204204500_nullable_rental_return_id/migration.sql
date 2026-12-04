-- Allow IN_CUSTOMER_CUSTODY buttons assigned/paired directly without a button_rentals contract
-- to submit a return request into rental_returns (status = 'PENDING_RECEIPT').
ALTER TABLE "rental_returns" ALTER COLUMN "rental_id" DROP NOT NULL;
