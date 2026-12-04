import 'dotenv/config';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { BadRequestException } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { CategoriesRepository } from '../src/categories/categories.repository';
import { CategoriesService } from '../src/categories/categories.service';
import { OrdersRepository } from '../src/orders/orders.repository';

function assertSafeTestDatabaseUrl(): void {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    throw new Error('DATABASE_URL is required for PostgreSQL concurrency tests');
  }
  const parsed = new URL(dbUrl);
  const host = parsed.hostname.toLowerCase();
  const dbName = parsed.pathname.replace(/^\/+/, '').toLowerCase();
  if (host.includes('supabase.co') || host.includes('supabase.com')) {
    throw new Error(`Refusing to run PostgreSQL test against Supabase host: ${host}`);
  }
  if (!dbName.endsWith('_test')) {
    throw new Error(`Refusing to run PostgreSQL test against non-_test database: ${dbName}`);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function runPostgresConcurrencyTests() {
  assertSafeTestDatabaseUrl();

  const prisma = new PrismaService();
  await prisma.$connect();

  const ts = Date.now();
  const createdUserIds: bigint[] = [];
  const createdStoreIds: bigint[] = [];
  const createdButtonIds: bigint[] = [];
  const createdProductIds: bigint[] = [];
  const createdCustomerIds: bigint[] = [];
  const createdCategoryIds: bigint[] = [];
  const createdSessionIds: bigint[] = [];
  const createdDiditSessionIds: string[] = [];

  let passed = 0;
  const check = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
      passed++;
      console.log(`  ✔ [PASS] ${name}`);
    } catch (err: any) {
      console.error(`  ✖ [FAIL] ${name}: ${err?.stack || err?.message || err}`);
      throw err;
    }
  };

  console.log('\n========================================================================');
  console.log('🐘 REAL POSTGRESQL CONCURRENCY, ROW-LOCK & ROLLBACK VERIFICATION');
  console.log('========================================================================\n');

  try {
    // -------------------------------------------------------------------------
    // TEST 3 (#13): Real PostgreSQL Concurrent Category Hierarchy Cycle Prevention
    // -------------------------------------------------------------------------
    await check('#13 [PostgreSQL] Concurrent category parent updates (A<->B) serialize via FOR UPDATE and reject cycle without deadlocks', async () => {
      const catOwner = await prisma.user.create({
        data: {
          username: `pg_cat_owner_${ts}`,
          email: `pg_cat_owner_${ts}@test.local`,
          fullName: 'PG Category Owner',
          status: 'ACTIVE',
        },
      });
      createdUserIds.push(catOwner.userId);

      const store = await prisma.store.create({
        data: {
          name: `PG Category Store ${ts}`,
          code: `PGCAT-${ts}`,
          phone: '0909998887',
          address: '100 PG Street',
          ownerUserId: catOwner.userId,
          status: 'ACTIVE',
        },
      });
      createdStoreIds.push(store.storeId);

      // 3a: Deterministic SQL lock-overlap proof: Tx1 holds FOR UPDATE while updating A.parent = B;
      // Tx2 (B.parent = A) blocks in PostgreSQL until Tx1 commits, then sees committed A.parent = B and rejects cycle
      const cat1 = await prisma.category.create({
        data: { storeId: store.storeId, categoryName: 'Cat Lock 1', status: 'ACTIVE' },
      });
      const cat2 = await prisma.category.create({
        data: { storeId: store.storeId, categoryName: 'Cat Lock 2', status: 'ACTIVE' },
      });
      createdCategoryIds.push(cat1.categoryId, cat2.categoryId);

      let tx1AcquiredLockResolve!: () => void;
      const tx1AcquiredLock = new Promise<void>((res) => {
        tx1AcquiredLockResolve = res;
      });

      const origCatTx = prisma.$transaction.bind(prisma);
      const heldPrisma = {
        category: prisma.category,
        store: prisma.store,
        storeStaff: prisma.storeStaff,
        $transaction: (fn: (tx: any) => Promise<any>) =>
          origCatTx(async (realTx: any) => {
            const result = await fn(realTx);
            tx1AcquiredLockResolve();
            await sleep(300);
            return result;
          }),
      };

      const heldService = new CategoriesService(new CategoriesRepository(heldPrisma as unknown as PrismaService));
      const directService = new CategoriesService(new CategoriesRepository(prisma));
      const ownerActor = { userId: catOwner.userId.toString(), role: 'STORE_OWNER' };

      const tx1Promise = heldService.updateCategory(ownerActor, cat1.categoryId.toString(), {
        parentCategoryId: cat2.categoryId.toString(),
      });

      await tx1AcquiredLock;
      const tx2StartedAt = Date.now();
      const tx2Promise = directService.updateCategory(ownerActor, cat2.categoryId.toString(), {
        parentCategoryId: cat1.categoryId.toString(),
      });

      const [r1, r2] = await Promise.allSettled([tx1Promise, tx2Promise]);
      const tx2ElapsedMs = Date.now() - tx2StartedAt;

      assert.strictEqual(r1.status, 'fulfilled', 'First locked category update should commit');
      assert.strictEqual(r2.status, 'rejected', 'Overlapping second update forming A<->B cycle must be rejected');
      assert.ok(
        (r2 as PromiseRejectedResult).reason instanceof BadRequestException,
        'Second concurrent update should fail with BadRequestException after unblocking on Postgres FOR UPDATE',
      );
      assert.ok(
        tx2ElapsedMs >= 200,
        `Expected Tx2 to wait on PostgreSQL FOR UPDATE lock >= 200ms, elapsed=${tx2ElapsedMs}ms`,
      );

      const committed1 = await prisma.category.findUnique({ where: { categoryId: cat1.categoryId } });
      const committed2 = await prisma.category.findUnique({ where: { categoryId: cat2.categoryId } });
      assert.strictEqual(committed1?.parentCategoryId, cat2.categoryId);
      assert.strictEqual(committed2?.parentCategoryId, null);

      // 3b: Pure uninstrumented parallel Promise.allSettled races on PostgreSQL
      for (let round = 1; round <= 3; round++) {
        const cA = await prisma.category.create({
          data: { storeId: store.storeId, categoryName: `Cat Race A-${round}`, status: 'ACTIVE' },
        });
        const cB = await prisma.category.create({
          data: { storeId: store.storeId, categoryName: `Cat Race B-${round}`, status: 'ACTIVE' },
        });
        createdCategoryIds.push(cA.categoryId, cB.categoryId);

        const [ra, rb] = await Promise.allSettled([
          directService.updateCategory(ownerActor, cA.categoryId.toString(), {
            parentCategoryId: cB.categoryId.toString(),
          }),
          directService.updateCategory(ownerActor, cB.categoryId.toString(), {
            parentCategoryId: cA.categoryId.toString(),
          }),
        ]);

        const okCount = [ra, rb].filter((r) => r.status === 'fulfilled').length;
        const failList = [ra, rb].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
        assert.strictEqual(okCount, 1, `Round ${round}: expected 1 fulfilled update`);
        assert.strictEqual(failList.length, 1, `Round ${round}: expected 1 rejected cycle update`);
        assert.ok(
          failList[0].reason instanceof BadRequestException,
          `Round ${round}: rejection must be BadRequestException (got ${failList[0].reason})`,
        );

        const freshA = await prisma.category.findUnique({ where: { categoryId: cA.categoryId } });
        const freshB = await prisma.category.findUnique({ where: { categoryId: cB.categoryId } });
        assert.ok(
          !(freshA?.parentCategoryId === cB.categoryId && freshB?.parentCategoryId === cA.categoryId),
          `Round ${round}: PostgreSQL must never contain A <-> B cycle`,
        );
      }
    });

    // -------------------------------------------------------------------------
    // TEST 4 (#2): Real PostgreSQL createOrderFallbackTx rejects SUSPENDED store
    // -------------------------------------------------------------------------
    await check('#2 [PostgreSQL] OrdersRepository.createOrderFallbackTx rejects SUSPENDED store on real DB', async () => {
      const storeOwner = await prisma.user.create({
        data: {
          username: `pg_ord_owner_${ts}`,
          email: `pg_ord_owner_${ts}@test.local`,
          fullName: 'PG Store Owner',
          status: 'ACTIVE',
        },
      });
      createdUserIds.push(storeOwner.userId);

      const custUser = await prisma.user.create({
        data: {
          username: `pg_ord_cust_${ts}`,
          email: `pg_ord_cust_${ts}@test.local`,
          fullName: 'PG Customer',
          status: 'ACTIVE',
        },
      });
      createdUserIds.push(custUser.userId);

      const customer = await prisma.customerProfile.create({
        data: { userId: custUser.userId },
      });
      createdCustomerIds.push(customer.customerId);

      const suspendedStore = await prisma.store.create({
        data: {
          name: `PG Suspended Store ${ts}`,
          code: `PGSUSP-${ts}`,
          phone: '0908887776',
          address: '200 Suspended St',
          ownerUserId: storeOwner.userId,
          status: 'SUSPENDED',
        },
      });
      createdStoreIds.push(suspendedStore.storeId);

      const prod = await prisma.product.create({
        data: {
          storeId: suspendedStore.storeId,
          productCode: `P-SUSP-${ts}`,
          productName: 'Suspended Water',
          basePrice: 25000,
          status: 'ACTIVE',
        },
      });
      createdProductIds.push(prod.productId);

      await prisma.inventory.create({
        data: {
          storeId: suspendedStore.storeId,
          productId: prod.productId,
          quantityOnHand: 20,
          reservedQuantity: 0,
        },
      });

      const btn = await prisma.ioTButton.create({
        data: {
          deviceId: `PG-DEV-SUSP-${ts}`,
          buttonCode: `PG-BTN-SUSP-${ts}`,
          buttonName: 'PG Suspended Button',
          hmacSecret: `pg-test-hmac-${ts}`,
          storeId: suspendedStore.storeId,
          customerId: customer.customerId,
          status: 'ACTIVE',
          inventoryState: 'IN_CUSTOMER_CUSTODY',
          canOrder: true,
        },
      });
      createdButtonIds.push(btn.buttonId);

      const ordersRepo = new OrdersRepository(prisma);
      await assert.rejects(
        () =>
          ordersRepo.createOrderFallbackTx(
            {
              buttonId: btn.buttonId,
              storeId: suspendedStore.storeId,
              customerId: customer.customerId,
              addressId: null,
              buttonProducts: [{ productId: prod.productId, quantity: 1 }],
            },
            'COD',
            0,
            `PG-REQ-${ts}`,
            'PG suspended store test',
            {
              shippingRecipientName: 'PG Customer',
              shippingPhone: '0908887776',
              shippingAddress: '200 Suspended St',
            },
          ),
        (err: any) => err instanceof BadRequestException && err.message.includes('không hoạt động'),
      );

      const createdOrders = await prisma.order.count({ where: { buttonId: btn.buttonId } });
      assert.strictEqual(createdOrders, 0, 'No order row may exist after SUSPENDED store rejection');
    });
  } finally {
    const cleanupErrors: string[] = [];
    const runCleanupStep = async (label: string, op: () => Promise<any>) => {
      try {
        await op();
      } catch (err: any) {
        const msg = `${label}: ${err?.message || err}`;
        cleanupErrors.push(msg);
        console.error(`  ✖ [CLEANUP ERROR] ${msg}`);
      }
    };

    try {
      // Cleanup in reverse dependency order and verify zero DB residue
      if (createdButtonIds.length > 0) {
        await runCleanupStep('order.deleteMany', () =>
          prisma.order.deleteMany({ where: { buttonId: { in: createdButtonIds } } }),
        );
        await runCleanupStep('ioTButton.deleteMany', () =>
          prisma.ioTButton.deleteMany({ where: { buttonId: { in: createdButtonIds } } }),
        );
      }
      if (createdProductIds.length > 0) {
        await runCleanupStep('inventory.deleteMany', () =>
          prisma.inventory.deleteMany({ where: { productId: { in: createdProductIds } } }),
        );
        await runCleanupStep('product.deleteMany', () =>
          prisma.product.deleteMany({ where: { productId: { in: createdProductIds } } }),
        );
      }
      if (createdCategoryIds.length > 0) {
        await runCleanupStep('category.clearParents', () =>
          prisma.category.updateMany({
            where: { categoryId: { in: createdCategoryIds } },
            data: { parentCategoryId: null },
          }),
        );
        await runCleanupStep('category.deleteMany', () =>
          prisma.category.deleteMany({ where: { categoryId: { in: createdCategoryIds } } }),
        );
      }
      if (createdStoreIds.length > 0) {
        await runCleanupStep('store.deleteMany', () =>
          prisma.store.deleteMany({ where: { storeId: { in: createdStoreIds } } }),
        );
      }
      if (createdCustomerIds.length > 0) {
        await runCleanupStep('customerProfile.deleteMany', () =>
          prisma.customerProfile.deleteMany({ where: { customerId: { in: createdCustomerIds } } }),
        );
      }
      if (createdDiditSessionIds.length > 0) {
        await runCleanupStep('diditWebhookEvent.deleteMany', () =>
          prisma.diditWebhookEvent.deleteMany({ where: { diditSessionId: { in: createdDiditSessionIds } } }),
        );
      }
      if (createdSessionIds.length > 0) {
        await runCleanupStep('identityVerificationSession.deleteMany', () =>
          prisma.identityVerificationSession.deleteMany({ where: { id: { in: createdSessionIds } } }),
        );
      }
      if (createdUserIds.length > 0) {
        await runCleanupStep('user.deleteMany', () =>
          prisma.user.deleteMany({ where: { userId: { in: createdUserIds } } }),
        );
      }

      const leftovers: Record<string, number> = {
        orders: createdButtonIds.length
          ? await prisma.order.count({ where: { buttonId: { in: createdButtonIds } } })
          : 0,
        buttons: createdButtonIds.length
          ? await prisma.ioTButton.count({ where: { buttonId: { in: createdButtonIds } } })
          : 0,
        inventories: createdProductIds.length
          ? await prisma.inventory.count({ where: { productId: { in: createdProductIds } } })
          : 0,
        products: createdProductIds.length
          ? await prisma.product.count({ where: { productId: { in: createdProductIds } } })
          : 0,
        categories: createdCategoryIds.length
          ? await prisma.category.count({ where: { categoryId: { in: createdCategoryIds } } })
          : 0,
        stores: createdStoreIds.length
          ? await prisma.store.count({ where: { storeId: { in: createdStoreIds } } })
          : 0,
        customers: createdCustomerIds.length
          ? await prisma.customerProfile.count({ where: { customerId: { in: createdCustomerIds } } })
          : 0,
        diditWebhookEvents: createdDiditSessionIds.length
          ? await prisma.diditWebhookEvent.count({ where: { diditSessionId: { in: createdDiditSessionIds } } })
          : 0,
        identityVerificationSessions: createdSessionIds.length
          ? await prisma.identityVerificationSession.count({ where: { id: { in: createdSessionIds } } })
          : 0,
        users: createdUserIds.length
          ? await prisma.user.count({ where: { userId: { in: createdUserIds } } })
          : 0,
      };
      const nonZeroLeftovers = Object.entries(leftovers).filter(([, count]) => count > 0);
      if (cleanupErrors.length > 0 || nonZeroLeftovers.length > 0) {
        throw new Error(
          `Cleanup verification failed (errors=${JSON.stringify(cleanupErrors)}, leftovers=${JSON.stringify(Object.fromEntries(nonZeroLeftovers))})`,
        );
      }
      console.log('  ✔ [CLEANUP] Verified zero leftover test fixtures across all tables');
    } finally {
      await prisma.$disconnect();
    }
  }

  console.log(`\n🎉 ALL ${passed}/${passed} REAL POSTGRESQL CONCURRENCY & ROLLBACK CHECKS PASSED!\n`);
}

runPostgresConcurrencyTests().catch((err) => {
  console.error('❌ PostgreSQL concurrency test failed:', err);
  process.exit(1);
});
