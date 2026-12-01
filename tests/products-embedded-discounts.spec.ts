import 'reflect-metadata';
import assert from 'node:assert/strict';
import { ProductsService } from '../src/products/products.service';
import { ProductDiscountsService } from '../src/product-discounts/product-discounts.service';

async function runTests() {
  console.log('Running products-embedded-discounts.spec.ts...');

  const now = new Date('2026-12-01T10:00:00.000Z');
  const startAt = new Date('2026-12-01T00:00:00.000Z');
  const endAt = new Date('2026-12-10T00:00:00.000Z');

  const sampleDiscount = {
    discountId: BigInt(101),
    productId: BigInt(47),
    discountPercent: '15.00',
    discountAmount: null,
    startAt,
    endAt,
    status: 'ACTIVE',
    createdAt: now,
    updatedAt: now,
  };

  const sampleProductRow = {
    productId: BigInt(47),
    storeId: BigInt(12),
    categoryId: BigInt(3),
    name: 'Test Sensor',
    description: 'High precision sensor',
    productType: 'SALE',
    basePrice: 250000,
    rentalPricePerDay: null,
    depositAmount: null,
    isActive: true,
    createdAt: now,
    updatedAt: now,
    store: {
      storeId: BigInt(12),
      name: 'IoT Store',
      status: 'APPROVED',
      ownerUserId: BigInt(5),
    },
    category: {
      categoryId: BigInt(3),
      name: 'Sensors',
    },
    inventory: {
      quantityAvailable: 10,
      quantityReserved: 1,
      quantityRented: 0,
    },
    images: [
      {
        imageId: BigInt(1),
        productId: BigInt(47),
        imageUrl: 'https://cdn.example.com/sensor.png',
        isThumbnail: true,
        displayOrder: 0,
      },
    ],
    discounts: [sampleDiscount],
  };

  // 1. ProductsService.list for CUSTOMER (public) embeds active discounts
  {
    let capturedOpts: any = null;
    const mockProductsRepo: any = {
      findMany: async (_storeId: any, opts: any) => {
        capturedOpts = opts;
        return { items: [sampleProductRow], total: 1 };
      },
    };
    const service = new ProductsService(
      mockProductsRepo,
      {} as any,
      {} as any,
      undefined,
      undefined,
    );

    const result = await service.list(
      undefined,
      { page: 1, pageSize: 20 },
      { userId: '99', role: 'CUSTOMER' },
    );

    assert.equal(capturedOpts.onlyActivePublic, true);
    assert.equal(result.data.length, 1);
    assert.equal(result.data[0].discounts.length, 1);
    assert.deepEqual(result.data[0].discounts[0], {
      discountId: '101',
      productId: '47',
      discountPercent: 15,
      discountAmount: null,
      startAt,
      endAt,
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    });
    console.log('✓ ProductsService.list (CUSTOMER) embeds discounts');
  }

  // 2. ProductsService.list for STORE_OWNER embeds discounts via formatProduct
  {
    let capturedOpts: any = null;
    const storeDiscount = {
      ...sampleDiscount,
      discountId: BigInt(102),
      discountPercent: null,
      discountAmount: '30000',
      status: 'INACTIVE',
    };
    const mockProductsRepo: any = {
      findMany: async (_storeId: any, opts: any) => {
        capturedOpts = opts;
        return {
          items: [{ ...sampleProductRow, discounts: [sampleDiscount, storeDiscount] }],
          total: 1,
        };
      },
    };
    const service = new ProductsService(
      mockProductsRepo,
      {} as any,
      {} as any,
      undefined,
      undefined,
    );

    const result = await service.list(
      '12',
      { page: 1, pageSize: 20 },
      { userId: '5', role: 'STORE_OWNER', storeId: '12' },
    );

    assert.equal(capturedOpts.onlyActivePublic, false);
    assert.equal(result.data[0].discounts.length, 2);
    assert.equal(result.data[0].discounts[1].discountAmount, 30000);
    assert.equal(result.data[0].discounts[1].status, 'INACTIVE');
    console.log('✓ ProductsService.list (STORE_OWNER) embeds all discounts');
  }

  // 3. ProductsService.getStorefrontCatalog embeds active discounts
  {
    const mockProductsRepo: any = {
      findStorefrontCatalog: async () => [sampleProductRow],
    };
    const service = new ProductsService(
      mockProductsRepo,
      {} as any,
      {} as any,
      undefined,
      undefined,
    );

    const result = await service.getStorefrontCatalog({});
    assert.equal(result.length, 1);
    assert.equal(result[0].discounts.length, 1);
    assert.equal(result[0].discounts[0].discountId, '101');
    assert.equal(result[0].discounts[0].discountPercent, 15);
    console.log('✓ ProductsService.getStorefrontCatalog embeds discounts');
  }

  // 4. ProductDiscountsService invalidates 'catalog:' cache on create, update, delete
  {
    const invalidatedPrefixes: string[] = [];
    const mockCacheService: any = {
      invalidatePrefix: async (prefix: string) => {
        invalidatedPrefixes.push(prefix);
      },
    };
    const mockRepo: any = {
      findProductById: async () => ({
        productId: BigInt(47),
        storeId: BigInt(12),
        basePrice: 250000,
        store: { storeId: BigInt(12), ownerUserId: BigInt(5) },
      }),
      isUserStoreManagerOrOwner: async () => true,
      countActiveOverlapping: async () => 0,
      create: async (data: any) => ({
        discountId: BigInt(200),
        ...data,
        createdAt: now,
        updatedAt: now,
      }),
      findById: async () => ({
        ...sampleDiscount,
        product: { productId: BigInt(47), storeId: BigInt(12), basePrice: 250000 },
      }),
      update: async (_id: bigint, data: any) => ({
        ...sampleDiscount,
        ...data,
      }),
      delete: async () => ({ ...sampleDiscount }),
    };

    const discountService = new ProductDiscountsService(mockRepo, mockCacheService);
    const adminUser = { userId: '1', role: 'SUPER_ADMIN' };

    await discountService.createDiscount(adminUser, '47', {
      discountPercent: 20,
      startAt: '2026-12-01T00:00:00.000Z',
      endAt: '2026-12-10T00:00:00.000Z',
      status: 'ACTIVE',
    });

    await discountService.updateDiscount(adminUser, '101', {
      discountPercent: 25,
    });

    await discountService.deleteDiscount(adminUser, '101');

    assert.deepEqual(invalidatedPrefixes, [
      'catalog:',
      'products:list:',
      'catalog:',
      'products:list:',
      'catalog:',
      'products:list:',
    ]);
    console.log('✓ ProductDiscountsService invalidates catalog: and products:list: cache on create/update/delete');
  }

  console.log('All products-embedded-discounts tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
