import 'reflect-metadata';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BadRequestException, ForbiddenException, NotFoundException, ValidationPipe } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { buildVietnamesePhoneVariants, formatCustomerAddressText } from '../src/common/utils/phone.util';
import { RentalsRepository } from '../src/rentals/rentals.repository';
import { RentalsService } from '../src/rentals/rentals.service';
import { CreateStoreRentalDto } from '../src/rentals/dto/store-rental.dto';
import { RentalsController } from '../src/rentals/rentals.controller';
import { StoreCashReceiptsController } from '../src/store-cash/store-cash.controller';
import { ROLES_KEY } from '../src/common/decorators/roles.decorator';
import { JwtStrategy } from '../src/auth/jwt.strategy';
import { StoreCashModule } from '../src/store-cash/store-cash.module';
import { StoreCustomersModule } from '../src/store-customers/store-customers.module';
import { AppModule } from '../src/app.module';

async function runTests() {
  console.log('=== STORE RENTAL CUSTOMER LOOKUP SYNC & ROUTE ORDER VERIFICATION ===');

  // 1. Vietnamese phone variants & address formatting
  {
    assert.deepEqual(buildVietnamesePhoneVariants('0373343839'), [
      '0373343839',
      '+84373343839',
      '84373343839',
    ]);
    assert.deepEqual(buildVietnamesePhoneVariants('+84 373-343-839'), [
      '+84 373-343-839',
      '+84373343839',
      '0373343839',
      '84373343839',
    ]);
    assert.deepEqual(buildVietnamesePhoneVariants('84373343839'), [
      '84373343839',
      '0373343839',
      '+84373343839',
    ]);
    assert.equal(
      formatCustomerAddressText({
        addressDetail: '12 Nguyễn Huệ',
        ward: 'Bến Nghé',
        district: 'Quận 1',
        province: 'TP.HCM',
      }),
      '12 Nguyễn Huệ, Bến Nghé, Quận 1, TP.HCM',
    );
    assert.equal(formatCustomerAddressText(null), null);
    console.log('✓ buildVietnamesePhoneVariants and formatCustomerAddressText handle 0/+84/84 and address assembly');
  }

  // 2. AppModule registers StoreCashModule before StoreCustomersModule so GET /stores/:storeId/customers/lookup matches before :customerId
  {
    const imports: any[] = Reflect.getMetadata(MODULE_METADATA.IMPORTS, AppModule) || [];
    const cashIdx = imports.indexOf(StoreCashModule);
    const customersIdx = imports.indexOf(StoreCustomersModule);
    assert.ok(cashIdx >= 0, 'StoreCashModule must be registered in AppModule');
    assert.ok(customersIdx >= 0, 'StoreCustomersModule must be registered in AppModule');
    assert.ok(cashIdx < customersIdx, 'StoreCashModule must appear before StoreCustomersModule');

    const cashCtrlSrc = fs.readFileSync(
      path.join(process.cwd(), 'src/store-cash/store-cash.controller.ts'),
      'utf8',
    );
    assert.ok(cashCtrlSrc.includes("@Get('customers/lookup')"));
    console.log('✓ StoreCashModule precedes StoreCustomersModule in AppModule');
  }

  // 3. CreateStoreRentalDto accepts optional customerId under forbidNonWhitelisted=true
  {
    const pipe = new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    const parsedStr: any = await pipe.transform(
      {
        customerId: '456',
        customerEmail: 'customer@example.org',
        customerPhone: '0373343839',
        packageId: '1',
      },
      { type: 'body', metatype: CreateStoreRentalDto },
    );
    assert.equal(parsedStr.customerId, '456');

    const parsedNum: any = await pipe.transform(
      {
        customerId: 456,
        packageId: 1,
        paymentMethod: 'CASH_STORE',
      },
      { type: 'body', metatype: CreateStoreRentalDto },
    );
    assert.equal(parsedNum.customerId, 456);

    await assert.rejects(() =>
      pipe.transform(
        {
          customerId: 456,
          packageId: 1,
          paymentMethod: 'PAYOS',
        },
        { type: 'body', metatype: CreateStoreRentalDto },
      ),
    );
    console.log('✓ CreateStoreRentalDto accepts optional customerId and rejects PAYOS');

    const rentalsCtrl = new RentalsController({
      createRentalContract: async (cid: any, dto: any) => ({ rentalId: '1', customerId: String(cid), packageId: dto.packageId, status: 'PENDING_PAYMENT' }),
      createRentalPaymentRequest: async (id: any) => ({ rentalId: String(id), status: 'PENDING' }),
    } as any);
    await assert.rejects(
      () => rentalsCtrl.createRentalOrder({ user: {} }, { packageId: '1' }),
      /Chỉ tài khoản khách hàng/,
    );
    const createdOrderRes = await rentalsCtrl.createRentalOrder({ user: { customerProfileId: '1' } }, { packageId: '1' });
    assert.equal(createdOrderRes.success, true);
    const createdPayRes = await rentalsCtrl.createPaymentRequest('1', { user: { customerProfileId: '1' } });
    assert.equal(createdPayRes.success, true);
    const createStoreRoles: string[] = Reflect.getMetadata(ROLES_KEY, StoreCashReceiptsController.prototype.createStoreRental) || [];
    assert.deepEqual(createStoreRoles, ['STORE_OWNER']);
    console.log('✓ Remote customer rental order & pre-store PayOS deposit endpoints delegate cleanly; StoreCashReceiptsController writes restricted to STORE_OWNER');
  }

  // 4. resolveStoreRentalAccount prioritizes customerId > customerEmail > phone variants, excludes admin/test, blocks self-rental & store-blocked, never upserts on GET
  {
    const queries: any[] = [];
    let upserted = 0;

    const ownerBUser = {
      userId: BigInt(88),
      fullName: 'Chủ Shop B',
      email: 'ownerb@gmail.com',
      phone: '+84373343839',
      status: 'ACTIVE',
      ownedStores: [{ storeId: BigInt(20) }],
      customerProfile: null,
    };

    const targetEmailUser = {
      userId: BigInt(99),
      fullName: 'Thảo Lương',
      email: 'luongthuythanhthao2k4@gmail.com',
      phone: '0999888777',
      status: 'ACTIVE',
      ownedStores: [],
      customerProfile: {
        customerId: BigInt(501),
        userId: BigInt(99),
        phone: '0123456789',
        addresses: [
          {
            addressDetail: '99 Lê Lợi',
            ward: 'Phường 1',
            district: 'Gò Vấp',
            province: 'TP.HCM',
            isDefault: true,
          },
        ],
      },
    };

    const mockPrisma: any = {
      user: {
        findFirst: async (args: any) => {
          queries.push(args);
          const w = args?.where || {};
          assert.equal(w.status, 'ACTIVE');
          assert.ok(w.platformMemberships?.none, 'Must exclude active platform roles');
          assert.ok(Array.isArray(w.NOT), 'Must exclude .local / @example.com / bootstrap admin');

          if (w.customerProfile?.is?.customerId === BigInt(501)) {
            return targetEmailUser;
          }
          if (w.email?.equals === 'luongthuythanhthao2k4@gmail.com') {
            return targetEmailUser;
          }
          if (w.email?.equals === 'missing@gmail.com') {
            return null;
          }
          if (Array.isArray(w.phone?.in) && w.phone.in.includes('+84373343839')) {
            return ownerBUser;
          }
          return null;
        },
      },
      storeCustomer: {
        findUnique: async () => null,
      },
      customerProfile: {
        upsert: async (args: any) => {
          upserted += 1;
          return {
            customerId: BigInt(777),
            userId: args.create.userId,
            phone: args.create.phone,
            user: ownerBUser,
          };
        },
      },
    };

    const repo = new RentalsRepository(mockPrisma);

    // 4a. Lookup STORE_OWNER B by local 0xxx matches +84 stored phone without mutating customer_profile
    const lookupRes = await repo.resolveStoreRentalAccount({
      storeId: BigInt(10),
      customerPhone: '0373343839',
    });
    assert.equal(lookupRes.user.userId, BigInt(88));
    assert.equal(lookupRes.customerProfile, null);
    assert.equal(upserted, 0, 'GET lookup must not upsert customer_profile');

    // 4b. Prioritize customerEmail over duplicate customerPhone
    const emailPriority = await repo.resolveStoreRentalAccount({
      storeId: BigInt(10),
      customerPhone: '0123456789',
      customerEmail: 'luongthuythanhthao2k4@gmail.com',
    });
    assert.equal(emailPriority.customerProfile.customerId, BigInt(501));
    assert.equal(emailPriority.defaultAddress, '99 Lê Lợi, Phường 1, Gò Vấp, TP.HCM');

    // 4c. Missing customerEmail must NOT fall back to customerPhone
    await assert.rejects(
      () =>
        repo.resolveStoreRentalAccount({
          storeId: BigInt(10),
          customerEmail: 'missing@gmail.com',
          customerPhone: '0373343839',
        }),
      (err: any) =>
        err instanceof NotFoundException &&
        (err.getResponse() as any)?.errorCode === 'CUSTOMER_ACCOUNT_REQUIRED',
    );

    // 4d. Mismatched customerId + customerEmail rejected with 400
    await assert.rejects(
      () =>
        repo.resolveStoreRentalAccount({
          storeId: BigInt(10),
          customerId: BigInt(501),
          customerEmail: 'other@gmail.com',
        }),
      (err: any) => err instanceof BadRequestException,
    );

    // 4e. Self-rental at owned store blocked with 400
    await assert.rejects(
      () =>
        repo.resolveStoreRentalAccount({
          storeId: BigInt(20),
          customerPhone: '0373343839',
        }),
      (err: any) => err instanceof BadRequestException,
    );

    // 4f. Store-blocked customer rejected with 403
    mockPrisma.storeCustomer.findUnique = async () => ({ status: 'BLOCKED' });
    await assert.rejects(
      () =>
        repo.resolveStoreRentalAccount({
          storeId: BigInt(10),
          customerId: BigInt(501),
        }),
      (err: any) => err instanceof ForbiddenException,
    );
    mockPrisma.storeCustomer.findUnique = async () => null;

    // 4g. ensureStoreRentalCustomerProfile auto-upserts customer_profile when missing
    let invalidatedUserId: string | null = null;
    const origInvalidate = JwtStrategy.invalidateUserCache;
    JwtStrategy.invalidateUserCache = (uid: any) => {
      invalidatedUserId = uid.toString();
    };
    try {
      const ensured = await repo.ensureStoreRentalCustomerProfile({
        storeId: BigInt(10),
        customerPhone: '0373343839',
      });
      assert.equal(ensured.customerId, BigInt(777));
      assert.equal(upserted, 1);
      assert.equal(invalidatedUserId, '88');
    } finally {
      JwtStrategy.invalidateUserCache = origInvalidate;
    }

    assert.ok(queries.length >= 4);
    console.log('✓ resolveStoreRentalAccount & ensureStoreRentalCustomerProfile pass all priority/security checks');
  }

  // 5. RentalsService: lookupStoreCustomer returns customerId:null + defaultAddress; createStoreRental preserves omitted deliveryAddress as null
  {
    let capturedCreateData: any = null;
    const mockRepo: any = {
      findRentalById: async () => null,
      verifyStoreRentalActorAccess: async () => ({ actorRole: 'STORE_OWNER', ownerUserId: BigInt(1) }),
      resolveStoreRentalAccount: async () => ({
        user: { userId: BigInt(88), fullName: 'Chủ Shop B', email: 'ownerb@gmail.com', phone: '+84373343839', status: 'ACTIVE' },
        customerProfile: null,
        defaultAddress: '99 Lê Lợi, Phường 1, Gò Vấp, TP.HCM',
      }),
      ensureStoreRentalCustomerProfile: async (input: any) => {
        assert.equal(input.customerId, BigInt(501));
        assert.equal(input.customerEmail, 'luongthuythanhthao2k4@gmail.com');
        return {
          customerId: BigInt(501),
          userId: BigInt(99),
          phone: '0123456789',
          user: { fullName: 'Thảo Lương', phone: '0999888777' },
        };
      },
      findPackageById: async () => ({
        packageId: BigInt(1),
        isActive: true,
        buttonQuantity: 1,
        depositFee: 200_000,
      }),
      getStoreWalletBalance: async () => 1_000_000,
      createRental: async (data: any) => {
        capturedCreateData = data;
        return {
          rentalId: BigInt(1000),
          rentalCode: data.rentalCode,
          customerId: data.customerId,
          fulfillmentStoreId: BigInt(10),
          status: 'PENDING_PAYMENT',
          paymentMethod: 'CASH_STORE',
          deliveryAddress: data.deliveryAddress,
          buttons: [],
          payments: [],
          returns: [],
          refunds: [],
        };
      },
      collectCounterCashForStoreRentalTx: async () => ({
        rental: {
          rentalId: BigInt(1000),
          rentalCode: 'RNT-1000',
          customerId: BigInt(501),
          fulfillmentStoreId: BigInt(10),
          status: 'PENDING_HANDOVER',
          paymentMethod: 'CASH_STORE',
          deliveryAddress: null,
          buttons: [],
          payments: [],
          returns: [],
          refunds: [],
        },
      }),
    };

    const svc = new RentalsService(mockRepo);
    const lookup = await svc.lookupStoreCustomer('10', '0373343839', { userId: '1' });
    assert.equal(lookup.customerId, null);
    assert.equal(lookup.userId, '88');
    assert.equal(lookup.defaultAddress, '99 Lê Lợi, Phường 1, Gò Vấp, TP.HCM');

    await svc.createStoreRental(
      '10',
      {
        customerId: '501',
        customerEmail: 'luongthuythanhthao2k4@gmail.com',
        customerPhone: '0123456789',
        packageId: '1',
        paymentMethod: 'CASH_STORE',
      },
      { userId: '1' },
    );
    assert.equal(capturedCreateData.customerId, BigInt(501));
    assert.equal(capturedCreateData.deliveryAddress, null, 'createStoreRental must not silently inject defaultAddress');
    console.log('✓ lookupStoreCustomer exposes defaultAddress for prefill & createStoreRental preserves null deliveryAddress');
  }

  // 6. STORE_OWNER of Store B can view their personal rental at Store A, and getMyRentals falls back to DB customerProfileId
  {
    const rentalAtStoreA = {
      rentalId: BigInt(900),
      rentalCode: 'RNT-900',
      fulfillmentStoreId: BigInt(10),
      customerId: BigInt(777),
      customer: { userId: BigInt(88) },
      buttons: [],
      payments: [],
      returns: [],
      refunds: [],
    };
    const mockRepo: any = {
      findRentalById: async () => rentalAtStoreA,
      findActiveStoreById: async () => ({ storeId: BigInt(20), status: 'ACTIVE' }),
      findCustomerProfileIdByUserId: async (uid: bigint) => (uid === BigInt(88) ? BigInt(777) : null),
      listCustomerRentals: async (cid: bigint) => (cid === BigInt(777) ? [rentalAtStoreA] : []),
    };
    const svc = new RentalsService(mockRepo);

    const storeOwnerOfB: any = {
      userId: '88',
      role: 'STORE_OWNER',
      storeId: '20',
      customerProfileId: null, // stale JWT before profile upsert
    };
    const detail = await svc.getRentalDetail('900', storeOwnerOfB);
    assert.equal(detail.rentalCode, 'RNT-900');

    const myRentals = await svc.listCustomerRentalsByUser(storeOwnerOfB);
    assert.equal(myRentals.length, 1);

    // Other customer's rental at Store A still rejected for Store Owner B
    const otherRental = { ...rentalAtStoreA, customerId: BigInt(999), customer: { userId: BigInt(999) } };
    mockRepo.findRentalById = async () => otherRental;
    await assert.rejects(
      () => svc.getRentalDetail('900', storeOwnerOfB),
      (err: any) => err instanceof ForbiddenException,
    );

    // Admin without customer profile still gets 403 on my-rentals (TC130 invariant)
    await assert.rejects(
      () => svc.listCustomerRentalsByUser({ userId: '1', role: 'ADMIN', customerProfileId: null }),
      (err: any) => err instanceof ForbiddenException,
    );
    console.log('✓ STORE_OWNER personal rental access & my-rentals DB fallback pass without weakening BOLA');
  }

  console.log('ALL STORE RENTAL CUSTOMER LOOKUP SYNC VERIFICATIONS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
