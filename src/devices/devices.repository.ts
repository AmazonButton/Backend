import { Injectable, Inject, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { autoLinkPendingHandoverRentalInTx } from './auto-link-pending-rental.helper';

@Injectable()
export class DevicesRepository {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) { }

  async count(whereClause?: any): Promise<number> {
    return this.prisma.ioTButton.count({ where: whereClause });
  }

  async findMany(whereClause: any, pagination?: { page?: number; pageSize?: number; sortOrder?: string }) {
    const dir: 'asc' | 'desc' = String(pagination?.sortOrder || '').toLowerCase() === 'asc' ? 'asc' : 'desc';
    const rawPage = Number(pagination?.page);
    const rawPageSize = Number(pagination?.pageSize);
    const page = Number.isSafeInteger(rawPage) && rawPage >= 1 ? Math.min(500, rawPage) : 1;
    const pageSize = Number.isSafeInteger(rawPageSize) && rawPageSize >= 1 ? Math.min(100, rawPageSize) : 20;
    const skip = (page - 1) * pageSize;
    const take = pageSize;

    const [items, total] = await Promise.all([
      this.prisma.ioTButton.findMany({
        where: whereClause,
        include: {
          store: true,
          activeStore: true,
          custodyStore: true,
          customer: { include: { user: true } },
          address: true,
          buttonProducts: { include: { product: true } },
          buttonKeymaps: {
            orderBy: { keyCode: 'asc' },
            include: { store: true, product: true },
          },
          deployedTemplate: true,
          rental: {
            select: {
              rentalId: true,
              rentalCode: true,
              status: true,
              startDate: true,
              endDate: true,
              paidThrough: true,
              effectiveExpiresAt: true,
            },
          },
        },
        orderBy: [{ createdAt: dir }, { buttonId: dir }],
        skip,
        take,
      }),
      this.prisma.ioTButton.count({ where: whereClause }),
    ]);

    return { items, total, page, pageSize };
  }

  async findById(buttonId: bigint) {
    return this.prisma.ioTButton.findUnique({
      where: { buttonId },
      include: {
        store: true,
        activeStore: true,
        custodyStore: true,
        customer: { include: { user: true } },
        address: true,
        buttonProducts: { include: { product: true } },
        buttonKeymaps: {
          orderBy: { keyCode: 'asc' },
          include: { store: true, product: true },
        },
        deployedTemplate: true,
        rental: {
          select: {
            rentalId: true,
            rentalCode: true,
            status: true,
            startDate: true,
            endDate: true,
            paidThrough: true,
            effectiveExpiresAt: true,
          },
        },
      },
    });
  }

  async findByDeviceId(deviceId: string) {
    return this.prisma.ioTButton.findUnique({
      where: { deviceId },
      include: {
        store: true,
        activeStore: true,
        custodyStore: true,
        customer: { include: { user: true } },
        address: true,
        buttonProducts: { include: { product: true } },
        buttonKeymaps: {
          orderBy: { keyCode: 'asc' },
          include: { store: true, product: true },
        },
        deployedTemplate: true,
        rental: {
          select: {
            rentalId: true,
            rentalCode: true,
            status: true,
            startDate: true,
            endDate: true,
            paidThrough: true,
            effectiveExpiresAt: true,
          },
        },
      },
    });
  }

  async findByIdentifier(identifier: string) {
    // Chỉ coi là buttonId khi là chuỗi số nguyên dương thuần (tránh BigInt("1.5") gây 500)
    const isNum = /^\d+$/.test(identifier);
    return this.prisma.ioTButton.findFirst({
      where: {
        OR: [
          { deviceId: identifier },
          { buttonCode: identifier },
          ...(isNum ? [{ buttonId: BigInt(identifier) }] : []),
        ],
      },
      include: {
        store: true,
        activeStore: true,
        custodyStore: true,
        customer: { include: { user: true } },
        address: true,
        buttonProducts: { include: { product: true } },
        buttonKeymaps: {
          orderBy: { keyCode: 'asc' },
          include: { store: true, product: true },
        },
        deployedTemplate: true,
        rental: {
          select: {
            rentalId: true,
            rentalCode: true,
            status: true,
            startDate: true,
            endDate: true,
            paidThrough: true,
            effectiveExpiresAt: true,
          },
        },
      },
    });
  }

  async upsertButtonKeymapsTx(
    buttonId: bigint,
    params: {
      activeStoreId?: bigint | null;
      addressId?: bigint | null;
      replaceAll?: boolean;
      slots: Array<{
        keyCode: string;
        storeId: bigint;
        productId: bigint;
        quantity: number;
        label?: string | null;
        enabled: boolean;
      }>;
    },
  ) {
    return this.prisma.$transaction(async (tx: any) => {
      if (params.replaceAll && tx.buttonKeymap?.deleteMany) {
        await tx.buttonKeymap.deleteMany({
          where: { buttonId },
        });
      }
      if (tx.buttonKeymap?.upsert) {
        for (const slot of params.slots) {
          await tx.buttonKeymap.upsert({
            where: {
              buttonId_keyCode: { buttonId, keyCode: slot.keyCode },
            },
            create: {
              buttonId,
              keyCode: slot.keyCode,
              storeId: slot.storeId,
              productId: slot.productId,
              quantity: slot.quantity,
              label: slot.label || null,
              enabled: slot.enabled,
            },
            update: {
              storeId: slot.storeId,
              productId: slot.productId,
              quantity: slot.quantity,
              label: slot.label || null,
              enabled: slot.enabled,
            },
          });
        }
      }
      const patch: Record<string, any> = {};
      if (params.activeStoreId !== undefined) {
        patch.activeStoreId = params.activeStoreId;
      }
      if (params.addressId !== undefined) {
        patch.addressId = params.addressId;
      }
      if (Object.keys(patch).length > 0) {
        await tx.ioTButton.update({
          where: { buttonId },
          data: patch,
        });
      }
    });
  }

  async create(data: any) {
    return this.prisma.ioTButton.create({
      data,
      include: {
        store: true,
        activeStore: true,
        custodyStore: true,
        customer: { include: { user: true } },
        address: true,
        buttonProducts: { include: { product: true } },
        buttonKeymaps: {
          orderBy: { keyCode: 'asc' },
          include: { store: true, product: true },
        },
        deployedTemplate: true,
        rental: {
          select: {
            rentalId: true,
            rentalCode: true,
            status: true,
            startDate: true,
            endDate: true,
            paidThrough: true,
            effectiveExpiresAt: true,
          },
        },
      },
    });
  }

  async update(buttonId: bigint, data: any) {
    if (data.status === 'ACTIVE') {
      // A manual enable clears the operational stop, not the rental/payment boundary.
      return this.prisma.$transaction(async tx => {
        const rows = await tx.$queryRawUnsafe<any[]>('SELECT * FROM iot_button WHERE button_id = $1 FOR UPDATE', buttonId);
        const button = rows[0];
        if (!button) throw new NotFoundException('Không tìm thấy thiết bị IoT Button');
        let update = data;
        if (button.rental_id != null) {
          const rentals = await tx.$queryRawUnsafe<any[]>('SELECT * FROM button_rentals WHERE rental_id = $1 FOR UPDATE', button.rental_id);
          const rental = rentals[0];
          const returning = await tx.rentalReturn.count({
            where: {
              rentalId: button.rental_id, buttonId,
              status: { in: ['PENDING_RECEIPT', 'RECEIVED'] }
            }
          });
          const allowed = rental?.status === 'ACTIVE' && rental.customer_id === button.customer_id &&
            rental.effective_expires_at != null && new Date(rental.effective_expires_at) > new Date() &&
            button.inventory_state === 'IN_CUSTOMER_CUSTODY' && returning === 0;
          update = { ...data, canOrder: allowed };
        }
        return tx.ioTButton.update({
          where: { buttonId }, data: update, include: {
            store: true, custodyStore: true, customer: { include: { user: true } }, address: true,
            buttonProducts: { include: { product: true } }, deployedTemplate: true,
          }
        });
      });
    }
    return this.prisma.ioTButton.update({
      where: { buttonId },
      data,
      include: {
        store: true,
        activeStore: true,
        custodyStore: true,
        customer: { include: { user: true } },
        address: true,
        buttonProducts: { include: { product: true } },
        buttonKeymaps: {
          orderBy: { keyCode: 'asc' },
          include: { store: true, product: true },
        },
        deployedTemplate: true,
        rental: {
          select: {
            rentalId: true,
            rentalCode: true,
            status: true,
            startDate: true,
            endDate: true,
            paidThrough: true,
            effectiveExpiresAt: true,
          },
        },
      },
    });
  }

  async delete(buttonId: bigint) {
    return this.prisma.$transaction(async (tx) => {
      await tx.buttonProduct.deleteMany({ where: { buttonId } });
      return tx.ioTButton.delete({ where: { buttonId } });
    });
  }

  async setButtonProducts(buttonId: bigint, products: { productId: bigint; quantity: number }[]) {
    return this.prisma.$transaction(async (tx) => {
      // 1. Lock button row exclusively FIRST to serialize against concurrent store remapping
      const [button] = await tx.$queryRaw<Array<{ button_id: bigint; store_id: bigint }>>`
        SELECT button_id, store_id FROM iot_button
        WHERE button_id = ${buttonId}
        FOR UPDATE
      `;
      if (!button) {
        throw new NotFoundException('Không tìm thấy thiết bị IoT Button');
      }

      if (products.length > 0) {
        const productIds = products.map((p) => p.productId);
        const validProducts = await tx.product.findMany({
          where: {
            productId: { in: productIds },
            storeId: button.store_id,
          },
          select: { productId: true },
        });

        if (validProducts.length !== productIds.length) {
          throw new BadRequestException('Một hoặc nhiều sản phẩm không thuộc cửa hàng sở hữu nút bấm này.');
        }
      }

      await tx.buttonProduct.deleteMany({ where: { buttonId } });
      if (products.length > 0) {
        await tx.buttonProduct.createMany({
          data: products.map((p) => ({
            buttonId,
            productId: p.productId,
            quantity: p.quantity,
          })),
        });
      }
      return tx.ioTButton.findUnique({
        where: { buttonId },
        include: {
          store: true,
          custodyStore: true,
          customer: { include: { user: true } },
          buttonProducts: { include: { product: true } },
          deployedTemplate: true,
        },
      });
    });
  }

  async findFirstActiveStore() {
    return this.prisma.store.findFirst({ where: { status: 'ACTIVE' } });
  }

  async findFirstCustomer() {
    return this.prisma.customerProfile.findFirst();
  }

  async findFirstCustomerAddress(customerId: bigint) {
    return this.prisma.customerAddress.findFirst({ where: { customerId } });
  }

  async createDefaultCustomerAddress(data: {
    customerId: bigint;
    recipientName: string;
    phone: string;
    addressDetail: string;
    isDefault: boolean;
  }) {
    return this.prisma.customerAddress.create({ data });
  }

  async linkStoreCustomer(storeId: bigint, customerId: bigint) {
    return this.prisma.storeCustomer.upsert({
      where: {
        uq_store_customer: {
          storeId,
          customerId,
        },
      },
      update: {},
      create: {
        storeId,
        customerId,
      },
    });
  }

  // --- Device Templates Repository Methods ---
  async createTemplate(data: any) {
    return this.prisma.deviceTemplate.create({ data });
  }

  async findTemplates(whereClause: any) {
    return this.prisma.deviceTemplate.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' },
    });
  }

  async findTemplateById(templateId: bigint) {
    return this.prisma.deviceTemplate.findUnique({
      where: { templateId },
    });
  }

  async findTemplateByCode(code: string) {
    return this.prisma.deviceTemplate.findUnique({
      where: { code },
    });
  }

  async findTemplateByIdOrCode(idOrCode: string) {
    const isNum = !isNaN(Number(idOrCode));
    return this.prisma.deviceTemplate.findFirst({
      where: {
        OR: [
          { code: idOrCode },
          ...(isNum ? [{ templateId: BigInt(idOrCode) }] : []),
        ],
      },
      include: {
        defaultProduct: {
          select: {
            productId: true,
            storeId: true,
            productCode: true,
            productName: true,
            status: true,
          },
        },
      },
    });
  }

  async updateTemplate(templateId: bigint, data: any) {
    return this.prisma.deviceTemplate.update({
      where: { templateId },
      data,
    });
  }

  async deleteTemplate(templateId: bigint) {
    return this.prisma.deviceTemplate.delete({
      where: { templateId },
    });
  }

  async remapStore(buttonId: bigint, newStoreId: bigint, customerId?: bigint) {
    return this.prisma.$transaction(async (tx) => {
      // 1. Lock button row exclusively FIRST using identical lock order (button -> mappings)
      const [button] = await tx.$queryRaw<Array<{ button_id: bigint; store_id: bigint }>>`
        SELECT button_id, store_id FROM iot_button
        WHERE button_id = ${buttonId}
        FOR UPDATE
      `;
      if (!button) {
        throw new NotFoundException('Không tìm thấy thiết bị IoT Button để remap');
      }

      // 2. Clear old button products
      await tx.buttonProduct.deleteMany({ where: { buttonId } });

      // 2. Update button store
      const updated = await tx.ioTButton.update({
        where: { buttonId },
        data: { storeId: newStoreId },
        include: {
          store: true,
          activeStore: true,
          custodyStore: true,
          customer: { include: { user: true } },
          address: true,
          buttonProducts: { include: { product: true } },
          buttonKeymaps: {
            orderBy: { keyCode: 'asc' },
            include: { store: true, product: true },
          },
          deployedTemplate: true,
        },
      });

      // 3. Link customer to new store if not already linked
      if (customerId) {
        const link = await tx.storeCustomer.findFirst({
          where: { storeId: newStoreId, customerId },
        });
        if (!link) {
          await tx.storeCustomer.create({
            data: { storeId: newStoreId, customerId },
          });
        }
      }

      return updated;
    });
  }

  async findActiveStoreById(storeId: bigint) {
    return this.prisma.store.findFirst({
      where: { storeId, status: 'ACTIVE' },
    });
  }

  async findActiveProductInStore(productId: bigint, storeId: bigint) {
    return this.prisma.product.findFirst({
      where: { productId, storeId, status: 'ACTIVE' },
    });
  }

  async consumeDeviceNonce(deviceId: string, nonce: string): Promise<boolean> {
    const rows: any[] = await this.prisma.$queryRawUnsafe(
      `INSERT INTO device_nonces (device_id, nonce, expires_at)
       VALUES ($1, $2, NOW() + INTERVAL '10 minutes')
       ON CONFLICT (device_id, nonce)
       DO UPDATE SET
         expires_at = EXCLUDED.expires_at,
         created_at = NOW()
       WHERE device_nonces.expires_at <= NOW()
       RETURNING nonce;`,
      deviceId,
      nonce,
    );
    return rows && rows.length > 0;
  }

  async cleanupExpiredNonces(): Promise<number> {
    const res = await this.prisma.$executeRawUnsafe(
      `DELETE FROM device_nonces WHERE expires_at < NOW();`
    );
    return res;
  }


  async deployTemplateAtomicTx(buttonId: bigint, template: {
    singlePressAction?: string | null;
    doublePressAction?: string | null;
    longPressAction?: string | null;
    defaultQuantity?: number | null;
    cancelWindowSeconds?: number | null;
    doubleClickWindowMs?: number | null;
    templateId?: bigint | null;
    deployedTemplateId?: bigint | null;
    defaultProductId?: bigint | null;
  }) {
    return this.prisma.$transaction(async (tx) => {
      // 1. Lock button row for update
      const lockedButton = await tx.$queryRawUnsafe<any[]>(
        'SELECT button_id, device_id, store_id FROM iot_button WHERE button_id = $1 FOR UPDATE',
        buttonId
      );
      if (!lockedButton || lockedButton.length === 0) {
        throw new Error('Thiết bị không tồn tại');
      }

      // 2. Hardware click behavior logic
      // Business cancellation window (cancelWindowSeconds) is strictly separated from
      // hardware debounce double-click window (doubleClickWindowMs, standard 300ms)
      const clickBehavior = template.doublePressAction ? 'DOUBLE' : 'SINGLE';
      const doubleClickWindowMs = template.doubleClickWindowMs !== undefined
        ? template.doubleClickWindowMs
        : (template.doublePressAction ? 300 : undefined);

      const targetTemplateId = template.deployedTemplateId ?? template.templateId;

      const updateData: any = {
        clickBehavior,
        singlePressAction: template.singlePressAction !== undefined ? template.singlePressAction : undefined,
        doublePressAction: template.doublePressAction !== undefined ? template.doublePressAction : undefined,
        longPressAction: template.longPressAction !== undefined ? template.longPressAction : undefined,
        cancelWindowSeconds: template.cancelWindowSeconds !== undefined ? template.cancelWindowSeconds : undefined,
      };
      if (targetTemplateId !== undefined) {
        updateData.deployedTemplateId = targetTemplateId;
      }
      if (doubleClickWindowMs !== undefined) {
        updateData.doubleClickWindowMs = doubleClickWindowMs;
      }

      const updatedButton = await tx.ioTButton.update({
        where: { buttonId },
        data: updateData,
        include: {
          store: true,
          activeStore: true,
          custodyStore: true,
          customer: { include: { user: true } },
          address: true,
          buttonProducts: { include: { product: true } },
          buttonKeymaps: {
            orderBy: { keyCode: 'asc' },
            include: { store: true, product: true },
          },
          deployedTemplate: true,
          rental: {
            select: {
              rentalId: true,
              rentalCode: true,
              status: true,
              startDate: true,
              endDate: true,
              paidThrough: true,
              effectiveExpiresAt: true,
            },
          },
        },
      });

      // 3. Atomically map default product and default quantity if specified
      if (template.defaultProductId) {
        await tx.buttonProduct.deleteMany({ where: { buttonId } });
        await tx.buttonProduct.create({
          data: {
            buttonId,
            productId: template.defaultProductId,
            quantity: template.defaultQuantity && template.defaultQuantity > 0 ? template.defaultQuantity : 1,
          },
        });
      } else if (template.defaultQuantity && template.defaultQuantity > 0) {
        await tx.buttonProduct.updateMany({
          where: { buttonId },
          data: { quantity: template.defaultQuantity },
        });
      }

      return updatedButton;
    });
  }

  async allocateDevicesToStoreTx(targetStoreId: bigint, deviceIds: string[]) {
    return this.prisma.$transaction(async (tx) => {
      const store = await tx.store.findUnique({
        where: { storeId: targetStoreId },
        include: { owner: true },
      });
      if (!store) {
        throw new NotFoundException('Cửa hàng đích không tồn tại');
      }
      if (store.status !== 'ACTIVE') {
        throw new BadRequestException('Cửa hàng đích không hoạt động');
      }

      // Khóa các thiết bị bằng SELECT ... FOR UPDATE (Select đầy đủ trường trạng thái)
      const lockedButtons = await tx.$queryRawUnsafe<any[]>(
        'SELECT button_id, device_id, store_id, custody_store_id, inventory_state, rental_id, customer_id, status FROM iot_button WHERE device_id = ANY($1::text[]) FOR UPDATE',
        deviceIds,
      );

      const foundMap = new Map<string, any>();
      lockedButtons.forEach((b) => foundMap.set(b.device_id, b));

      const missingIds = deviceIds.filter((id) => !foundMap.has(id));
      if (missingIds.length > 0) {
        throw new NotFoundException(`Các thiết bị không tồn tại: ${missingIds.join(', ')}`);
      }

      for (const b of lockedButtons) {
        if (b.rental_id || b.customer_id) {
          throw new BadRequestException(`Thiết bị ${b.device_id} đang được khách hàng thuê/sở hữu, không thể phân bổ vào kho`);
        }
        if (b.inventory_state === 'RETURN_IN_TRANSIT') {
          throw new BadRequestException(`Thiết bị ${b.device_id} đang trong quá trình luân chuyển trả hàng`);
        }
        if (b.custody_store_id && BigInt(b.custody_store_id) !== targetStoreId) {
          throw new BadRequestException(`Thiết bị ${b.device_id} đã được giữ bởi kho cửa hàng khác`);
        }
      }

      // Cập nhật cả storeId và custodyStoreId để chủ cửa hàng nhìn thấy ngay thiết bị được cấp phát
      await tx.ioTButton.updateMany({
        where: { deviceId: { in: deviceIds } },
        data: {
          storeId: targetStoreId,
          custodyStoreId: targetStoreId,
          inventoryState: 'ALLOCATED_TO_STORE',
          status: 'ACTIVE',
        },
      });

      // Record device movements từ nguồn thực tế (từ custody hiện tại hoặc kho sàn)
      for (const b of lockedButtons) {
        const sourceStoreId = b.custody_store_id ? BigInt(b.custody_store_id) : null;
        await tx.deviceMovement.create({
          data: {
            buttonId: BigInt(b.button_id),
            sourceType: sourceStoreId ? 'STORE' : 'PLATFORM_WAREHOUSE',
            sourceStoreId,
            destType: 'STORE',
            destStoreId: targetStoreId,
            reason: 'Phân bổ nút từ kho sàn về kho cửa hàng',
          },
        });
      }

      return {
        store,
        targetStoreId,
        ownerUserId: store.ownerUserId ? store.ownerUserId.toString() : (store.owner?.userId ? store.owner.userId.toString() : null),
        deviceIds,
        inventoryState: 'ALLOCATED_TO_STORE',
        custodyStoreId: targetStoreId,
      };
    });
  }

  /**
   * Atomically bind a BLE-connected unassigned store button to a verified customer.
   * Rejects buttons that are rented, in transit/defective, or already claimed by another user.
   */
  async claimViaBleAtomicTx(params: {
    identifier: string;
    customerId: bigint;
    actorUserId?: bigint | null;
    buttonName?: string;
    addressId?: bigint | null;
  }) {
    const cleanId = params.identifier.trim();
    const isNum = /^\d+$/.test(cleanId);

    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRawUnsafe<any[]>(
        `SELECT * FROM iot_button
         WHERE UPPER(device_id) = UPPER($1)
            OR UPPER(button_code) = UPPER($1)
            ${isNum ? 'OR button_id = $2' : ''}
         LIMIT 1
         FOR UPDATE;`,
        ...(isNum ? [cleanId, BigInt(cleanId)] : [cleanId]),
      );

      if (!rows || rows.length === 0) {
        throw new NotFoundException('Không tìm thấy thiết bị');
      }

      const button = rows[0];
      const status = String(button.status || '').toUpperCase();
      const invState = String(button.inventory_state || '').toUpperCase();

      if (['RETIRED', 'DISABLED', 'LOCKED', 'MAINTENANCE', 'LOST', 'DAMAGED', 'SUSPENDED'].includes(status)) {
        throw new BadRequestException(`Thiết bị đang ở trạng thái ${status}, không thể ghép nối`);
      }
      if (['RETURN_IN_TRANSIT', 'DEFECTIVE_RETURN', 'WRITTEN_OFF', 'LOCKED', 'MAINTENANCE'].includes(invState)) {
        throw new BadRequestException(`Trạng thái kho thiết bị (${invState}) không cho phép nhận sở hữu`);
      }
      if (!button.store_id) {
        throw new BadRequestException('Thiết bị chưa được phân bổ cho cửa hàng hoạt động nào');
      }

      if (button.customer_id != null && BigInt(button.customer_id) !== params.customerId) {
        throw new BadRequestException('Thiết bị đã được liên kết với một tài khoản khách hàng khác');
      }

      const stores = await tx.$queryRawUnsafe<any[]>(
        `SELECT store_id, status FROM store WHERE store_id = $1 FOR SHARE;`,
        BigInt(button.store_id),
      );
      if (!stores || stores.length === 0 || String(stores[0].status).toUpperCase() !== 'ACTIVE') {
        throw new BadRequestException('Cửa hàng quản lý thiết bị hiện không hoạt động');
      }

      const blockedRows = await tx.$queryRawUnsafe<any[]>(
        `SELECT status FROM store_customer WHERE store_id = $1 AND customer_id = $2 FOR SHARE;`,
        BigInt(button.store_id),
        params.customerId,
      );
      if (blockedRows?.length && String(blockedRows[0].status).toUpperCase() === 'BLOCKED') {
        throw new BadRequestException('Tài khoản của bạn đã bị cửa hàng tạm từ chối phục vụ');
      }

      // Already owned by the same customer: idempotent read-through
      if (button.customer_id != null && BigInt(button.customer_id) === params.customerId) {
        return tx.ioTButton.findUnique({
          where: { buttonId: BigInt(button.button_id) },
          include: {
            store: true,
            activeStore: true,
            custodyStore: true,
            customer: { include: { user: true } },
            address: true,
            buttonProducts: { include: { product: true } },
            buttonKeymaps: {
              orderBy: { keyCode: 'asc' },
              include: { store: true, product: true },
            },
            deployedTemplate: true,
            rental: true,
          },
        });
      }

      if (button.rental_id != null) {
        throw new BadRequestException('Thiết bị đang thuộc hợp đồng thuê, vui lòng hoàn tất qua quy trình thuê thiết bị');
      }

      // Resolve valid customer address (prefer explicit addressId, then default address with GPS coordinates)
      let resolvedAddressId: bigint | null = null;
      if (params.addressId) {
        const addrRows = await tx.$queryRawUnsafe<any[]>(
          `SELECT address_id FROM customer_address WHERE address_id = $1 AND customer_id = $2;`,
          params.addressId,
          params.customerId,
        );
        if (!addrRows || addrRows.length === 0) {
          throw new BadRequestException('Địa chỉ giao hàng không thuộc về tài khoản của bạn');
        }
        resolvedAddressId = BigInt(addrRows[0].address_id);
      } else {
        const defaultAddrRows = await tx.$queryRawUnsafe<any[]>(
          `SELECT address_id FROM customer_address
           WHERE customer_id = $1
           ORDER BY is_default DESC, (latitude IS NOT NULL AND longitude IS NOT NULL) DESC, address_id ASC
           LIMIT 1;`,
          params.customerId,
        );
        if (defaultAddrRows && defaultAddrRows.length > 0) {
          resolvedAddressId = BigInt(defaultAddrRows[0].address_id);
        }
      }

      const nextName = params.buttonName?.trim() || button.button_name;
      await tx.$executeRawUnsafe(
        `UPDATE iot_button
         SET customer_id = $1,
             address_id = COALESCE($2, address_id),
             button_name = $3,
             status = 'ACTIVE',
             inventory_state = 'IN_CUSTOMER_CUSTODY',
             custody_store_id = NULL,
             can_order = true,
             installed_at = COALESCE(installed_at, NOW()),
             updated_at = NOW()
         WHERE button_id = $4;`,
        params.customerId,
        resolvedAddressId,
        nextName,
        BigInt(button.button_id),
      );

      await tx.$executeRawUnsafe(
        `INSERT INTO store_customer (store_id, customer_id, status, joined_at)
         VALUES ($1, $2, 'ACTIVE', NOW())
         ON CONFLICT (store_id, customer_id)
         DO UPDATE SET status = 'ACTIVE', updated_at = NOW()
         WHERE store_customer.status <> 'BLOCKED';`,
        BigInt(button.store_id),
        params.customerId,
      );

      const linkedRental = await autoLinkPendingHandoverRentalInTx(tx, {
        buttonId: BigInt(button.button_id),
        customerId: params.customerId,
        storeId: button.custody_store_id ? BigInt(button.custody_store_id) : BigInt(button.store_id),
        actorUserId: params.actorUserId ?? null,
        trigger: 'BLE_CLAIM',
      });

      const sourceStoreId = button.custody_store_id ? BigInt(button.custody_store_id) : BigInt(button.store_id);
      await tx.deviceMovement.create({
        data: {
          buttonId: BigInt(button.button_id),
          sourceType: 'STORE',
          sourceStoreId,
          destType: 'CUSTOMER',
          rentalId: linkedRental?.rentalId ?? null,
          actorUserId: params.actorUserId ?? null,
          reason: linkedRental
            ? 'Khách hàng ghép nối trực tiếp qua Bluetooth (BLE Claim) — tự động gắn hợp đồng thuê'
            : 'Khách hàng ghép nối trực tiếp qua Bluetooth (BLE Claim)',
        },
      });

      return tx.ioTButton.findUnique({
        where: { buttonId: BigInt(button.button_id) },
        include: {
          store: true,
          activeStore: true,
          custodyStore: true,
          customer: { include: { user: true } },
          address: true,
          buttonProducts: { include: { product: true } },
          buttonKeymaps: {
            orderBy: { keyCode: 'asc' },
            include: { store: true, product: true },
          },
          deployedTemplate: true,
          rental: true,
        },
      });
    });
  }

  async resolveCustomerOwnedAddress(customerId: bigint, addressId: bigint) {
    return this.prisma.customerAddress.findFirst({
      where: { customerId, addressId },
    });
  }

  async getStoreDeviceInventory(storeId: bigint) {
    const [inStockInStore, deployedOnStoreCatalog, rentedByCustomers, totalCustody] = await Promise.all([
      this.prisma.ioTButton.count({
        where: { custodyStoreId: storeId, inventoryState: 'ALLOCATED_TO_STORE', customerId: null },
      }),
      this.prisma.ioTButton.count({
        where: { storeId, buttonProducts: { some: {} } },
      }),
      this.prisma.ioTButton.count({
        where: { custodyStoreId: storeId, inventoryState: 'IN_CUSTOMER_CUSTODY' },
      }),
      this.prisma.ioTButton.count({
        where: { custodyStoreId: storeId },
      }),
    ]);

    return {
      storeId: storeId.toString(),
      inStockInStore,
      deployedOnStoreCatalog,
      rentedByCustomers,
      totalCustody,
    };
  }

  async findLifecycleHistory(buttonId: bigint) {
    const [movements, returns, warrantyTickets] = await Promise.all([
      this.prisma.deviceMovement.findMany({
        where: { buttonId },
        orderBy: [{ createdAt: 'desc' }, { movementId: 'desc' }],
      }),
      this.prisma.rentalReturn.findMany({
        where: { buttonId },
        include: {
          rental: {
            include: {
              package: { select: { packageId: true, packageName: true } },
              customer: {
                include: {
                  user: { select: { userId: true, fullName: true, phone: true, email: true } },
                },
              },
              fulfillmentStore: { select: { storeId: true, name: true, code: true } },
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { returnId: 'desc' }],
      }),
      this.prisma.warrantyTicket.findMany({
        where: { buttonId },
        select: {
          ticketId: true,
          ticketCode: true,
          storeId: true,
          faultGroup: true,
          faultCode: true,
          status: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: [{ createdAt: 'desc' }],
      }),
    ]);

    const rentalIdSet = new Set<string>();
    const storeIdSet = new Set<string>();
    const userIdSet = new Set<string>();

    for (const m of movements) {
      if (m.rentalId != null) rentalIdSet.add(m.rentalId.toString());
      if (m.sourceStoreId != null) storeIdSet.add(m.sourceStoreId.toString());
      if (m.destStoreId != null) storeIdSet.add(m.destStoreId.toString());
      if (m.actorUserId != null) userIdSet.add(m.actorUserId.toString());
    }
    for (const ret of returns) {
      if (ret.rentalId != null) rentalIdSet.add(ret.rentalId.toString());
      if (ret.receivedByUserId != null) userIdSet.add(ret.receivedByUserId.toString());
      if (ret.inspectedByUserId != null) userIdSet.add(ret.inspectedByUserId.toString());
      if (ret.rental?.fulfillmentStoreId != null) storeIdSet.add(ret.rental.fulfillmentStoreId.toString());
    }

    const rentalIds = Array.from(rentalIdSet).map(id => BigInt(id));
    const storeIds = Array.from(storeIdSet).map(id => BigInt(id));
    const userIds = Array.from(userIdSet).map(id => BigInt(id));

    const [rentals, stores, users] = await Promise.all([
      rentalIds.length > 0
        ? this.prisma.buttonRental.findMany({
            where: { rentalId: { in: rentalIds } },
            include: {
              package: { select: { packageId: true, packageName: true } },
              customer: {
                include: {
                  user: { select: { userId: true, fullName: true, phone: true, email: true } },
                },
              },
              fulfillmentStore: { select: { storeId: true, name: true, code: true } },
            },
          })
        : Promise.resolve([]),
      storeIds.length > 0
        ? this.prisma.store.findMany({
            where: { storeId: { in: storeIds } },
            select: { storeId: true, name: true, code: true },
          })
        : Promise.resolve([]),
      userIds.length > 0
        ? this.prisma.user.findMany({
            where: { userId: { in: userIds } },
            select: { userId: true, fullName: true },
          })
        : Promise.resolve([]),
    ]);

    return { movements, returns, warrantyTickets, rentals, stores, users };
  }
}
