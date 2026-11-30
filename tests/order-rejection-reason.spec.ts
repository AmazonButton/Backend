import 'reflect-metadata';
import assert from 'node:assert/strict';
import { ValidationPipe, BadRequestException } from '@nestjs/common';
import { UpdateOrderStatusDto } from '../src/orders/dto/update-order-status.dto';
import { OrdersRepository } from '../src/orders/orders.repository';
import { OrdersService } from '../src/orders/orders.service';
import { NotificationsService } from '../src/notifications/notifications.service';

async function runTests() {
  let passed = 0;
  let failed = 0;

  async function test(name: string, fn: () => Promise<void> | void) {
    try {
      await fn();
      console.log(`  ✔ [PASS] ${name}`);
      passed++;
    } catch (err: any) {
      console.error(`  ✖ [FAIL] ${name} -> ${err?.message || err}`);
      failed++;
    }
  }

  console.log('\n================================================================');
  console.log('🧪 ORDER REJECTION REASON & REALTIME PROPAGATION TEST SUITE');
  console.log('================================================================\n');

  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });

  await test('1.1 UpdateOrderStatusDto accepts { status: REJECTED, reason } and trims reason', async () => {
    const dto = await pipe.transform(
      { status: 'rejected', reason: '  Hết nguyên liệu pha chế  ' },
      { type: 'body', metatype: UpdateOrderStatusDto },
    );
    assert.equal(dto.status, 'REJECTED');
    assert.equal(dto.reason, 'Hết nguyên liệu pha chế');
  });

  await test('1.2 UpdateOrderStatusDto normalizes blank reason to undefined', async () => {
    const dto = await pipe.transform(
      { status: 'REJECTED', reason: '   ' },
      { type: 'body', metatype: UpdateOrderStatusDto },
    );
    assert.equal(dto.status, 'REJECTED');
    assert.equal(dto.reason, undefined);
  });

  await test('1.3 UpdateOrderStatusDto rejects reason exceeding 1000 characters', async () => {
    await assert.rejects(
      () =>
        pipe.transform(
          { status: 'REJECTED', reason: 'A'.repeat(1001) },
          { type: 'body', metatype: UpdateOrderStatusDto },
        ),
      (err: any) => err instanceof BadRequestException,
    );
  });

  await test('1.4 UpdateOrderStatusDto rejects unknown extra fields (forbidNonWhitelisted)', async () => {
    await assert.rejects(
      () =>
        pipe.transform(
          { status: 'REJECTED', reason: 'Hết món', hackField: true },
          { type: 'body', metatype: UpdateOrderStatusDto },
        ),
      (err: any) => err instanceof BadRequestException,
    );
  });

  await test('2.1 OrdersRepository.cancelOrderAtomicTx persists failureNote and STORE_REJECTED code', async () => {
    let capturedUpdateData: any = null;
    const mockTx: any = {
      $queryRawUnsafe: async (sql: string) => {
        if (sql.includes('FROM orders')) {
          return [{ order_id: BigInt(101), order_status: 'PENDING', payment_status: 'PAID', payment_method: 'PAYOS', store_id: BigInt(5), customer_id: BigInt(9) }];
        }
        return [];
      },
      $executeRawUnsafe: async () => 1,
      orderItem: { findMany: async () => [] },
      order: {
        update: async ({ data }: any) => {
          capturedUpdateData = data;
          return {};
        },
        findUnique: async () => ({
          orderId: BigInt(101),
          orderCode: 'ORD-101',
          storeId: BigInt(5),
          customerId: BigInt(9),
          orderStatus: 'REJECTED',
          paymentStatus: 'REFUND_PENDING',
          paymentMethod: 'PAYOS',
          failureNote: capturedUpdateData?.failureNote,
          failureReasonCode: capturedUpdateData?.failureReasonCode,
          totalAmount: 50000,
          items: [],
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      },
      paymentTransaction: { findMany: async () => [] },
      paymentOrderReceipt: { findMany: async () => [] },
    };
    const mockPrisma: any = {
      $transaction: async (cb: any) => cb(mockTx),
    };
    const repo = new OrdersRepository(mockPrisma);
    (repo as any).getRefundsRepo = () => ({
      ensureOrderRefundObligationsForCancelledOrderInTx: async () => {},
    });

    const result = await repo.cancelOrderAtomicTx(BigInt(101), 'Quán sắp đóng cửa', BigInt(77), 'REJECTED', { mode: 'MANUAL' });
    assert.equal(capturedUpdateData.orderStatus, 'REJECTED');
    assert.equal(capturedUpdateData.paymentStatus, 'REFUND_PENDING');
    assert.equal(capturedUpdateData.failureNote, 'Quán sắp đóng cửa');
    assert.equal(capturedUpdateData.failureReasonCode, 'STORE_REJECTED');
    assert.equal(result.failureNote, 'Quán sắp đóng cửa');
  });

  await test('2.2 OrdersRepository.cancelOrderAtomicTx sets ORDER_CANCELLED for CANCELLED status', async () => {
    let capturedUpdateData: any = null;
    const mockTx: any = {
      $queryRawUnsafe: async (sql: string) => {
        if (sql.includes('FROM orders')) {
          return [{ order_id: BigInt(102), order_status: 'PENDING', payment_status: 'UNPAID', payment_method: 'COD', store_id: BigInt(5), customer_id: BigInt(9) }];
        }
        return [];
      },
      $executeRawUnsafe: async () => 1,
      orderItem: { findMany: async () => [] },
      order: {
        update: async ({ data }: any) => {
          capturedUpdateData = data;
          return {};
        },
        findUnique: async () => ({
          orderId: BigInt(102),
          orderCode: 'ORD-102',
          storeId: BigInt(5),
          customerId: BigInt(9),
          orderStatus: 'CANCELLED',
          paymentStatus: 'UNPAID',
          paymentMethod: 'COD',
          failureNote: capturedUpdateData?.failureNote,
          failureReasonCode: capturedUpdateData?.failureReasonCode,
          totalAmount: 50000,
          items: [],
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      },
      paymentTransaction: { findMany: async () => [] },
    };
    const mockPrisma: any = {
      $transaction: async (cb: any) => cb(mockTx),
    };
    const repo = new OrdersRepository(mockPrisma);
    await repo.cancelOrderAtomicTx(BigInt(102), 'Khách đổi ý', BigInt(77), 'CANCELLED', { mode: 'MANUAL' });
    assert.equal(capturedUpdateData.orderStatus, 'CANCELLED');
    assert.equal(capturedUpdateData.failureReasonCode, 'ORDER_CANCELLED');
    assert.equal(capturedUpdateData.failureNote, 'Khách đổi ý');
  });

  await test('3.1 OrdersService.updateOrderStatus forwards reason to repo, PayOS, WebSocket, and FCM', async () => {
    let repoArgs: any[] = [];
    let payosCancelReason: string | undefined;
    const emitted: Array<{ target: string; event: string; payload: any }> = [];
    let notifArgs: any[] = [];

    const mockRepo: any = {
      findOrderById: async () => ({
        orderId: BigInt(55),
        storeId: BigInt(10),
        customerId: BigInt(20),
        orderStatus: 'PENDING',
        customer: { userId: BigInt(30) },
      }),
      cancelOrderAtomicTx: async (...args: any[]) => {
        repoArgs = args;
        const res: any = {
          orderId: BigInt(55),
          orderCode: 'ORD-55',
          storeId: BigInt(10),
          customerId: BigInt(20),
          orderStatus: 'REJECTED',
          paymentStatus: 'UNPAID',
          paymentMethod: 'PAYOS',
          failureNote: args[1],
          failureReasonCode: 'STORE_REJECTED',
          totalAmount: 45000,
          items: [],
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        Object.defineProperty(res, '__cancelledPayosLinkIds', { value: ['link_123'], enumerable: false });
        return res;
      },
    };

    const mockGateway: any = {
      emitToStore: (_id: string, event: string, payload: any) => emitted.push({ target: 'store', event, payload }),
      emitToCustomer: (_id: string, event: string, payload: any) => emitted.push({ target: 'customer', event, payload }),
    };

    const mockNotifications: any = {
      sendOrderStatusChanged: async (...args: any[]) => {
        notifArgs = args;
      },
    };

    const mockPayments: any = {
      cancelRemotePayosLinksBestEffort: async (_ids: string[], reason: string) => {
        payosCancelReason = reason;
      },
    };

    const service = new OrdersService(
      mockRepo,
      {} as any,
      mockGateway,
      {} as any,
      mockNotifications,
      undefined,
      undefined,
      undefined,
      undefined,
      mockPayments,
    );

    const dto = await service.updateOrderStatus(
      '55',
      'REJECTED',
      { userId: '99', role: 'STORE_OWNER', storeId: '10' },
      'Hết món bún bò',
    );

    assert.equal(repoArgs[1], 'Hết món bún bò');
    assert.deepEqual(repoArgs[4], { mode: 'MANUAL' });
    assert.equal(payosCancelReason, 'Hết món bún bò');
    assert.equal(dto.failureNote, 'Hết món bún bò');
    assert.equal(dto.failureReasonCode, 'STORE_REJECTED');

    const storeEmit = emitted.find((e) => e.target === 'store' && e.event === 'ORDER_STATUS_CHANGED');
    const custEmit = emitted.find((e) => e.target === 'customer' && e.event === 'ORDER_STATUS_CHANGED');
    assert.equal(storeEmit?.payload?.reason, 'Hết món bún bò');
    assert.equal(custEmit?.payload?.reason, 'Hết món bún bò');
    assert.equal(custEmit?.payload?.order?.failureNote, 'Hết món bún bò');
    assert.equal(notifArgs[0]?.failureNote, 'Hết món bún bò');
    assert.equal(notifArgs[2], 'REJECTED');
  });

  await test('4.1 NotificationsService.sendOrderStatusChanged includes rejection reason in FCM body and data', async () => {
    let sentPush: any = null;
    const notifService = new NotificationsService({} as any, {} as any);
    (notifService as any).sendPushToUser = async (_userId: any, payload: any) => {
      sentPush = payload;
    };

    await notifService.sendOrderStatusChanged(
      { orderId: '55', orderCode: 'ORD-55', failureNote: 'Hết món bún bò' },
      BigInt(30),
      'REJECTED',
    );

    assert.ok(sentPush.body.includes('Ly do: Hết món bún bò'));
    assert.equal(sentPush.data.status, 'REJECTED');
    assert.equal(sentPush.data.reason, 'Hết món bún bò');
  });

  console.log(`\n📊 RESULTS: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
