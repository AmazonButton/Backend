import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

const TRANSACTIONAL_TABLES = [
  'orders',
  'order_item',
  'order_status_history',
  'payment_transaction',
  'payment_order_receipts',
  'payment_refund_obligations',
  'payment_refund_payout_attempts',
  'payment_refund_verified_vouchers',
  'button_rentals',
  'rental_deposits',
  'rental_returns',
  'deposit_refunds',
  'warranty_tickets',
  'rental_audit_logs',
  'device_movements',
  'billing_charges',
  'billing_charge_lines',
  'billing_payment_receipts',
  'billing_overpayment_obligations',
  'store_cash_vouchers',
  'store_cash_receipts',
  'wallet_transactions',
  'store_withdrawals',
  'driver_duties',
  'driver_shifts',
  'notifications',
  'outbox_events',
  'dead_letter_jobs',
  'api_idempotency_keys',
  'iot_idempotency_keys',
  'subscription_idempotency_keys',
  'device_nonces',
  'pairing_tokens',
  'revoked_tokens',
  'auth_otps',
  'refresh_tokens',
  'access_adjustments',
  'button_product',
] as const;

async function main() {
  const execute = process.argv.includes('--execute');
  const dbUrl = process.env.DATABASE_URL || '';
  if (!dbUrl) {
    throw new Error('DATABASE_URL is not set');
  }

  const parsed = new URL(dbUrl);
  console.log(`\nTarget DB: ${parsed.hostname}${parsed.pathname} (mode: ${execute ? 'EXECUTE' : 'DRY-RUN'})`);

  const prisma = new PrismaClient();
  try {
    console.log('\n--- Current Transactional Row Counts ---');
    for (const table of TRANSACTIONAL_TABLES) {
      try {
        const res: any[] = await prisma.$queryRawUnsafe(`SELECT COUNT(*)::int AS cnt FROM "public"."${table}"`);
        const cnt = res[0]?.cnt ?? 0;
        if (cnt > 0) {
          console.log(`  ${table}: ${cnt}`);
        }
      } catch {
        // Ignore if table doesn't exist in an older environment
      }
    }

    const [btnRes, walletRes]: [any[], any[]] = await Promise.all([
      prisma.$queryRawUnsafe(`SELECT COUNT(*)::int AS cnt FROM "public"."iot_button" WHERE customer_id IS NOT NULL OR rental_id IS NOT NULL`),
      prisma.$queryRawUnsafe(`SELECT COUNT(*)::int AS cnt FROM "public"."store_wallets" WHERE balance <> 0 OR frozen_balance <> 0`),
    ]);
    console.log(`  iot_button (assigned to customer/rental): ${btnRes[0]?.cnt ?? 0}`);
    console.log(`  store_wallets (non-zero balance/frozen): ${walletRes[0]?.cnt ?? 0}`);

    if (!execute) {
      console.log('\n[DRY-RUN] No data modified. Re-run with --execute to clear these tables.');
      return;
    }

    console.log('\nExecuting Level-1 transactional cleanup...');
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `UPDATE "public"."iot_button"
         SET customer_id = NULL,
             rental_id = NULL,
             address_id = NULL,
             can_order = false,
             inventory_state = CASE
               WHEN custody_store_id IS NOT NULL THEN 'ALLOCATED_TO_STORE'
               ELSE 'IN_PLATFORM_WAREHOUSE'
             END,
             status = 'ACTIVE'`,
      );

      await tx.$executeRawUnsafe(
        `UPDATE "public"."store_wallets" SET balance = 0, frozen_balance = 0`,
      );

      const quoted = TRANSACTIONAL_TABLES.map((t) => `"public"."${t}"`).join(', ');
      await tx.$executeRawUnsafe(`TRUNCATE TABLE ${quoted} RESTART IDENTITY CASCADE`);
    });

    console.log('SUCCESS: Level-1 transactional data cleared while preserving users, stores, products, packages, and buttons.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
