import { Injectable, Inject, NotFoundException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { calculateRentalPricing } from './rental-pricing';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { settleInitialRentalInTx } from '../store-cash/store-cash-settlement.transaction';
import { lockRentalRenewalContext, priceRentalRenewal, RENEWABLE_RENTAL_STATES } from './rental-renewal.transaction';
import { Decimal } from '@prisma/client/runtime/library';
import { runWithTransactionRetry } from '../common/utils/transaction-retry.util';
import { handoverRentalButtonsInTx } from './rental-handover.transaction';
import { CryptoVaultUtil } from '../common/utils/crypto-vault.util';
import { ACTIVE_PLATFORM_ROLES } from '../auth/authority.policy';
import { JwtStrategy } from '../auth/jwt.strategy';
import { buildVietnamesePhoneVariants, formatCustomerAddressText } from '../common/utils/phone.util';

@Injectable()
export class RentalsRepository {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) { }

  async listAvailablePackages() {
    return this.prisma.rentalPackage.findMany({
      where: { isActive: true },
      orderBy: [{ buttonQuantity: 'asc' }, { depositFee: 'asc' }, { monthlyPrice: 'asc' }],
    });
  }

  async findPackageById(packageId: bigint) {
    return this.prisma.rentalPackage.findUnique({
      where: { packageId },
    });
  }

  async countCustomerPriorRentals(customerId: bigint): Promise<number> {
    const customer = await this.prisma.customerProfile.findUnique({
      where: { customerId },
      select: { userId: true },
    });

    const where: any = {
      status: { notIn: ['CANCELLED', 'PENDING_PAYMENT'] },
    };

    if (customer?.userId) {
      where.customer = { userId: customer.userId };
    } else {
      where.customerId = customerId;
    }

    return this.prisma.buttonRental.count({ where });
  }

  async createRental(data: any) {
    const { pricing, policy, ...rentalData } = data;
    const computedPricing = pricing || calculateRentalPricing({
      buttonQuantity: rentalData.buttonQuantity ?? 1,
      months: rentalData.monthsRented ?? 1,
      monthlyPackagePrice: rentalData.rentPerButton == null ? NaN : new Decimal(rentalData.rentPerButton)
        .mul(rentalData.buttonQuantity ?? 1).div(rentalData.monthsRented ?? 1),
      packageDepositFee: rentalData.depositAmount ?? NaN,
    });
    rentalData.monthlyRentPerButtonSnapshot = computedPricing.monthlyRentPerButton;
    rentalData.pricingReviewRequired = false;
    rentalData.totalRentAmount = computedPricing.totalAmount;
    rentalData.depositAmount = computedPricing.depositTotal;
    rentalData.depositPerButton = computedPricing.depositPerButton;
    rentalData.rentPerButton = computedPricing.rentPerButton;

    const billingPolicy: 'LEGACY_CUSTOMER_RENT' | 'STORE_RENT_CUSTOMER_DEPOSIT' =
      policy === 'LEGACY_CUSTOMER_RENT' ? 'LEGACY_CUSTOMER_RENT' : 'STORE_RENT_CUSTOMER_DEPOSIT';
    const isLegacyPolicy = billingPolicy === 'LEGACY_CUSTOMER_RENT';
    if (policy && policy !== 'LEGACY_CUSTOMER_RENT' && policy !== 'STORE_RENT_CUSTOMER_DEPOSIT') {
      throw new BadRequestException('Chính sách hợp đồng thuê không hợp lệ');
    }
    rentalData.billingPolicy = billingPolicy;
    rentalData.billingPolicyReviewRequired = false;

    return this.prisma.$transaction(async (tx) => {
      // Tự động hủy (CANCELLED) các đơn nháp PENDING_PAYMENT cũ chưa thanh toán của cùng khách hàng
      if (rentalData.customerId) {
        const staleDrafts = await tx.buttonRental.findMany({
          where: {
            customerId: rentalData.customerId,
            status: 'PENDING_PAYMENT',
          },
          select: { rentalId: true },
        });
        if (staleDrafts.length > 0) {
          const staleIds = staleDrafts.map((d) => d.rentalId);
          await tx.buttonRental.updateMany({
            where: { rentalId: { in: staleIds }, status: 'PENDING_PAYMENT' },
            data: { status: 'CANCELLED', updatedAt: new Date() },
          });
          await tx.billingCharge.updateMany({
            where: {
              targetType: 'RENTAL',
              targetId: { in: staleIds },
              status: 'PENDING',
            },
            data: { status: 'CANCELLED', updatedAt: new Date() },
          });
        }
      }

      const created = await tx.buttonRental.create({
        data: rentalData,
        include: {
          package: true,
          fulfillmentStore: {
            select: {
              storeId: true,
              name: true,
              code: true,
              phone: true,
              address: true,
              ownerUserId: true,
            },
          },
          customer: {
            include: {
              user: true,
            },
          },
        },
      });

      const chargeCode = `CHG-RENTAL_INITIAL-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
      let createdInitialCharge: any = null;

      if (isLegacyPolicy) {
        // Hợp đồng thu gộp kỳ đầu: Khách đóng cả RENT + DEPOSIT
        createdInitialCharge = await tx.billingCharge.create({
          data: {
            chargeCode,
            purpose: 'RENTAL_INITIAL',
            targetType: 'RENTAL',
            targetId: created.rentalId,
            currency: 'VND',
            totalAmount: computedPricing.totalAmount,
            status: 'PENDING',
            paymentMethod: rentalData.paymentMethod || 'PAYOS',
            lines: {
              create: [
                {
                  lineType: 'RENT',
                  amount: computedPricing.lines.rent.amount,
                  description: computedPricing.lines.rent.description,
                  durationUnit: 'MONTH',
                  durationCount: computedPricing.lines.rent.durationCount,
                  quantity: computedPricing.lines.rent.quantity,
                  unitPrice: computedPricing.lines.rent.unitPrice,
                },
                {
                  lineType: 'DEPOSIT',
                  amount: computedPricing.lines.deposit.amount,
                  description: computedPricing.lines.deposit.description,
                  quantity: computedPricing.lines.deposit.quantity,
                  unitPrice: computedPricing.lines.deposit.unitPrice,
                },
              ],
            },
          },
        });
      } else {
        // Hợp đồng mới: CUSTOMER chỉ đóng cọc DEPOSIT; phí thuê RENT thuộc Store/Hệ thống
        createdInitialCharge = await tx.billingCharge.create({
          data: {
            chargeCode,
            purpose: 'RENTAL_INITIAL',
            targetType: 'RENTAL',
            targetId: created.rentalId,
            currency: 'VND',
            totalAmount: computedPricing.depositTotal,
            status: 'PENDING',
            paymentMethod: rentalData.paymentMethod || 'PAYOS',
            lines: {
              create: [
                {
                  lineType: 'DEPOSIT',
                  amount: computedPricing.lines.deposit.amount,
                  description: computedPricing.lines.deposit.description,
                  quantity: computedPricing.lines.deposit.quantity,
                  unitPrice: computedPricing.lines.deposit.unitPrice,
                },
              ],
            },
          },
        });
      }

      return {
        ...created,
        initialCharge: createdInitialCharge,
      };
    });
  }

  private async attachInitialCharges(rentals: any[]) {
    if (!rentals.length) return rentals;
    const rentalIds = rentals.map((r) => r.rentalId);
    const charges = await this.prisma.billingCharge.findMany({
      where: {
        targetType: 'RENTAL',
        targetId: { in: rentalIds },
        purpose: 'RENTAL_INITIAL',
      },
      orderBy: { createdAt: 'desc' },
    });
    const chargeByRental = new Map<string, any>();
    for (const c of charges) {
      const k = c.targetId.toString();
      if (!chargeByRental.has(k)) chargeByRental.set(k, c);
    }
    return rentals.map((r) => ({
      ...r,
      initialCharge: chargeByRental.get(r.rentalId.toString()) || null,
    }));
  }

  async listCustomerRentals(customerId: bigint) {
    const items = await this.prisma.buttonRental.findMany({
      where: { customerId },
      include: {
        package: true,
        fulfillmentStore: {
          select: {
            storeId: true,
            name: true,
            code: true,
            phone: true,
            address: true,
            ownerUserId: true,
          },
        },
        buttons: true,
        customer: {
          include: { user: true },
        },
        payments: { orderBy: { createdAt: 'desc' } },
        deposit: true,
        returns: {
          include: {
            button: {
              select: {
                buttonId: true,
                deviceId: true,
                buttonCode: true,
                buttonName: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
        refunds: {
          include: { bankAccount: true },
          orderBy: { createdAt: 'desc' },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    return this.attachInitialCharges(items);
  }

  async listStoreRentals(
    storeId: bigint,
    opts: { page?: number; pageSize?: number; status?: string; paymentMethod?: string } = {},
  ) {
    const page = Math.max(1, Number(opts.page || 1));
    const pageSize = Math.max(1, Math.min(100, Number(opts.pageSize || 20)));
    const where: any = {
      fulfillmentStoreId: storeId,
    };
    if (opts.status) {
      where.status = opts.status;
    }
    if (opts.paymentMethod) {
      where.paymentMethod = opts.paymentMethod;
    }

    const [total, rawItems] = await Promise.all([
      this.prisma.buttonRental.count({ where }),
      this.prisma.buttonRental.findMany({
        where,
        include: {
          package: true,
          fulfillmentStore: {
            select: {
              storeId: true,
              name: true,
              code: true,
              phone: true,
              address: true,
              ownerUserId: true,
            },
          },
          buttons: true,
          customer: {
            include: { user: true },
          },
          payments: { orderBy: { createdAt: 'desc' } },
          deposit: true,
          returns: {
            include: {
              button: {
                select: {
                  buttonId: true,
                  deviceId: true,
                  buttonCode: true,
                  buttonName: true,
                },
              },
            },
            orderBy: { createdAt: 'desc' },
          },
          refunds: {
            include: { bankAccount: true },
            orderBy: { createdAt: 'desc' },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);

    const items = await this.attachInitialCharges(rawItems);
    return {
      items,
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / pageSize)),
      },
    };
  }

  async findRentalById(rentalId: bigint) {
    const rental = await this.prisma.buttonRental.findUnique({
      where: { rentalId },
      include: {
        package: true,
        fulfillmentStore: {
          select: {
            storeId: true,
            name: true,
            code: true,
            phone: true,
            address: true,
            ownerUserId: true,
          },
        },
        buttons: true,
        customer: {
          include: { user: true },
        },
        payments: { orderBy: { createdAt: 'desc' } },
        deposit: true,
        returns: {
          include: {
            button: {
              select: {
                buttonId: true,
                deviceId: true,
                buttonCode: true,
                buttonName: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
        refunds: {
          include: { bankAccount: true },
          orderBy: { createdAt: 'desc' },
        },
      },
    });
    if (!rental) return null;
    const [withCharge] = await this.attachInitialCharges([rental]);
    return withCharge;
  }

  async updateRentalStatus(rentalId: bigint, status: string) {
    return this.prisma.buttonRental.update({
      where: { rentalId },
      data: { status },
      include: {
        package: true,
        buttons: true,
        customer: {
          include: { user: true },
        },
        payments: { orderBy: { createdAt: 'desc' } },
        deposit: true,
        returns: {
          include: {
            button: {
              select: {
                buttonId: true,
                deviceId: true,
                buttonCode: true,
                buttonName: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
        refunds: {
          include: { bankAccount: true },
          orderBy: { createdAt: 'desc' },
        },
      },
    });
  }

  async createRentalPaymentTransaction(data: {
    rentalId: bigint;
    amount: number;
    provider: string;
    paymentMethod: string;
    transactionCode: string;
    status: string;
    paymentLinkId?: string;
    checkoutUrl?: string;
    qrCode?: string;
  }) {
    return this.prisma.paymentTransaction.create({
      data: {
        rentalId: data.rentalId,
        amount: new Decimal(data.amount),
        provider: data.provider,
        paymentMethod: data.paymentMethod,
        transactionCode: data.transactionCode,
        status: data.status,
        paymentLinkId: data.paymentLinkId,
        checkoutUrl: data.checkoutUrl,
        qrCode: data.qrCode,
      },
    });
  }

  async extendRentalAtomicTx(params: {
    rentalId: bigint;
    additionalMonths: number;
    additionalAmount: number;
    createPaymentTx?: boolean;
  }) {
    return runWithTransactionRetry(async () => {
      return this.prisma.$transaction(async (tx) => {
        // 1. Lock the rental row with SELECT FOR UPDATE to prevent race conditions
        const [lockedRental] = await tx.$queryRaw<Array<{
          rental_id: bigint;
          rental_code: string;
          status: string;
          end_date: Date;
          months_rented: number;
          total_rent_amount: any;
        }>>`
        SELECT rental_id, rental_code, status, end_date, months_rented, total_rent_amount
        FROM button_rentals
        WHERE rental_id = ${params.rentalId}
        FOR UPDATE
      `;

        if (!lockedRental) {
          throw new NotFoundException('Hợp đồng thuê không tồn tại');
        }

        if (['TERMINATED', 'CANCELLED'].includes(lockedRental.status)) {
          throw new BadRequestException('Không thể gia hạn hợp đồng thuê đã kết thúc hoặc hủy');
        }

        // 2. Calculate new expiration and amount on freshly locked state
        const currentEnd = new Date(lockedRental.end_date);
        const newEndDate = new Date(currentEnd.getTime() + params.additionalMonths * 30 * 24 * 60 * 60 * 1000);
        const newMonthsRented = Number(lockedRental.months_rented) + params.additionalMonths;
        const newTotalAmount = Number(lockedRental.total_rent_amount) + params.additionalAmount;

        // 3. Atomically update button_rental
        const updatedRental = await tx.buttonRental.update({
          where: { rentalId: params.rentalId },
          data: {
            endDate: newEndDate,
            monthsRented: newMonthsRented,
            totalRentAmount: new Decimal(newTotalAmount),
            updatedAt: new Date(),
          },
          include: {
            package: true,
            buttons: true,
            customer: {
              include: { user: true },
            },
            payments: { orderBy: { createdAt: 'desc' } },
            deposit: true,
            returns: { orderBy: { createdAt: 'desc' } },
            refunds: {
              include: { bankAccount: true },
              orderBy: { createdAt: 'desc' },
            },
          },
        });

        // 4. Optionally generate payment transaction in same transaction
        if (params.createPaymentTx) {
          // Cancel prior pending payment for this rental to satisfy uq_payment_active_per_rental
          await tx.paymentTransaction.updateMany({
            where: { rentalId: params.rentalId, status: 'PENDING' },
            data: { status: 'CANCELLED' },
          });

          const txCode = `EXT-RNT-${lockedRental.rental_code}-${Date.now().toString().slice(-4)}`;
          const paymentLinkId = `pl_ext_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
          await tx.paymentTransaction.create({
            data: {
              rentalId: params.rentalId,
              amount: new Decimal(params.additionalAmount),
              provider: 'PAYOS',
              paymentMethod: 'QR',
              transactionCode: txCode,
              status: 'PENDING',
              paymentLinkId,
              checkoutUrl: `https://pay.payos.vn/web/${paymentLinkId}`,
              qrCode: `vietqr://pay?bin=970422&acc=1029384756&amount=${params.additionalAmount}&desc=${txCode}`,
            },
          });
        }

        return updatedRental;
      });
    });
  }

  async extendRental(
    rentalId: bigint,
    newEndDate: Date,
    additionalMonths: number,
    additionalAmount: number,
  ) {
    return this.extendRentalAtomicTx({
      rentalId,
      additionalMonths,
      additionalAmount,
      createPaymentTx: false,
    });
  }

  async listAllRentalsAdmin(options: {
    skip: number;
    take: number;
    status?: string;
    pricingReviewRequired?: boolean;
  }) {
    const where: any = {};
    if (typeof options.pricingReviewRequired === 'boolean') where.pricingReviewRequired = options.pricingReviewRequired;
    if (options.status) {
      where.status = options.status;
    }

    const [total, items] = await Promise.all([
      this.prisma.buttonRental.count({ where }),
      this.prisma.buttonRental.findMany({
        where,
        skip: options.skip,
        take: options.take,
        include: {
          package: true,
          buttons: true,
          fulfillmentStore: {
            select: { storeId: true, name: true, code: true, phone: true, address: true },
          },
          customer: {
            include: { user: true },
          },
          payments: { orderBy: { createdAt: 'desc' } },
          deposit: true,
          returns: {
            include: {
              button: {
                select: {
                  buttonId: true,
                  deviceId: true,
                  buttonCode: true,
                  buttonName: true,
                },
              },
            },
            orderBy: { createdAt: 'desc' },
          },
          refunds: {
            include: { bankAccount: true },
            orderBy: { createdAt: 'desc' },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    return { total, items };
  }

  async listReturnRequestsPaginated(params: {
    storeId?: bigint;
    status?: string;
    search?: string;
    skip: number;
    take: number;
  }) {
    const where: any = {};
    if (params.status && params.status !== 'ALL') {
      where.status = params.status;
    }
    if (params.storeId !== undefined) {
      where.AND = [
        ...(where.AND || []),
        {
          OR: [
            { rental: { fulfillmentStoreId: params.storeId } },
            { button: { custodyStoreId: params.storeId } },
            { AND: [{ rentalId: null }, { button: { custodyStoreId: null, storeId: params.storeId } }] },
          ],
        },
      ];
    }
    const q = params.search?.trim();
    if (q) {
      where.AND = [
        ...(where.AND || []),
        {
          OR: [
            { returnCode: { contains: q, mode: 'insensitive' } },
            { rental: { rentalCode: { contains: q, mode: 'insensitive' } } },
            { button: { deviceId: { contains: q, mode: 'insensitive' } } },
            { button: { buttonCode: { contains: q, mode: 'insensitive' } } },
          ],
        },
      ];
    }

    const [items, total] = await Promise.all([
      this.prisma.rentalReturn.findMany({
        where,
        skip: params.skip,
        take: params.take,
        orderBy: [{ status: 'desc' }, { createdAt: 'desc' }],
        include: {
          rental: {
            select: {
              rentalId: true,
              rentalCode: true,
              status: true,
              fulfillmentStoreId: true,
              depositPerButton: true,
              fulfillmentStore: { select: { storeId: true, name: true, code: true } },
              customer: {
                select: {
                  customerId: true,
                  user: { select: { fullName: true, phone: true, email: true } },
                },
              },
            },
          },
          button: {
            select: {
              buttonId: true,
              deviceId: true,
              buttonCode: true,
              buttonName: true,
              inventoryState: true,
              custodyStoreId: true,
              storeId: true,
              custodyStore: { select: { storeId: true, name: true, code: true } },
              store: { select: { storeId: true, name: true, code: true } },
              customer: {
                select: {
                  customerId: true,
                  user: { select: { fullName: true, phone: true, email: true } },
                },
              },
            },
          },
          refunds: {
            take: 1,
            orderBy: { createdAt: 'desc' },
            select: {
              refundId: true,
              refundCode: true,
              status: true,
              amount: true,
            },
          },
        },
      }),
      this.prisma.rentalReturn.count({ where }),
    ]);

    return { items, total };
  }

  /**
   * Shared helper: marks button RETURN_IN_TRANSIT, creates PENDING_RECEIPT rental_returns ticket,
   * and emits RENTAL_RETURN_REQUESTED into outbox_events.
   */
  private async insertReturnRequestAndOutboxTx(
    tx: any,
    params: {
      buttonId: bigint;
      rentalId: bigint | null;
      customerId?: bigint | null;
      targetStoreId: bigint | null;
    },
  ) {
    await tx.ioTButton.update({
      where: { buttonId: params.buttonId },
      data: {
        inventoryState: 'RETURN_IN_TRANSIT',
        canOrder: false,
      },
    });

    const returnCode = `RET-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
    const createdReturn = await tx.rentalReturn.create({
      data: {
        returnCode,
        rentalId: params.rentalId,
        buttonId: params.buttonId,
        status: 'PENDING_RECEIPT',
      },
      include: {
        rental: true,
        button: true,
      },
    });

    const resolvedStoreId =
      params.targetStoreId ||
      createdReturn.rental?.fulfillmentStoreId ||
      createdReturn.button?.custodyStoreId ||
      null;
    const resolvedCustomerId =
      params.customerId ?? createdReturn.rental?.customerId ?? createdReturn.button?.customerId ?? null;

    await tx.outboxEvent.create({
      data: {
        eventType: 'RENTAL_RETURN_REQUESTED',
        payload: {
          returnId: createdReturn.returnId.toString(),
          returnCode: createdReturn.returnCode,
          rentalId: params.rentalId ? params.rentalId.toString() : null,
          buttonId: params.buttonId.toString(),
          customerId: resolvedCustomerId ? resolvedCustomerId.toString() : undefined,
          storeId: resolvedStoreId ? resolvedStoreId.toString() : null,
        },
        status: 'PENDING',
      },
    });

    return createdReturn;
  }

  /**
   * Shared helper: verifies return receiver authorization (SYSTEM_STAFF / ADMIN / Store Owner)
   * against the authorized receipt store.
   */
  private async verifyReturnReceiverAuthorityTx(tx: any, storeStaffUser: any, targetStoreId: bigint) {
    const actorRole = storeStaffUser.role || storeStaffUser.roleCode;
    const staffStoreId = storeStaffUser.storeId ? BigInt(storeStaffUser.storeId) : null;
    const isPlatformOperator = ['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN', 'SYSTEM_STAFF'].includes(actorRole);

    if (!isPlatformOperator && (!staffStoreId || staffStoreId.toString() !== targetStoreId.toString())) {
      throw new ForbiddenException('Bạn không thuộc cửa hàng chịu trách nhiệm nhận trả thiết bị cho hợp đồng này');
    }

    if (!storeStaffUser.userId) throw new ForbiddenException('Authenticated return receiver required');
    if (actorRole === 'SYSTEM_STAFF') {
      const staffAuth: any[] = await tx.$queryRawUnsafe(
        `SELECT pm.membership_id FROM platform_memberships pm
         JOIN roles ro ON ro.role_id = pm.role_id
         JOIN users u ON u.user_id = pm.user_id
         WHERE pm.user_id = $1 AND pm.status = 'ACTIVE' AND u.status = 'ACTIVE'
           AND ro.role_code IN ('SYSTEM_STAFF', 'ADMIN', 'SYSTEM_ADMIN', 'SUPER_ADMIN')`,
        BigInt(storeStaffUser.userId),
      );
      if (!staffAuth.length) throw new ForbiddenException('Active SYSTEM_STAFF membership required');
    } else if (!isPlatformOperator) {
      const authority: any[] = await tx.$queryRawUnsafe(
        `SELECT s.store_id FROM store s JOIN users u ON u.user_id = $2
         WHERE s.store_id = $1 AND s.status = 'ACTIVE' AND u.status = 'ACTIVE'
           AND s.owner_user_id = u.user_id`,
        targetStoreId,
        BigInt(storeStaffUser.userId),
      );
      if (!authority.length) throw new ForbiddenException('Active store owner authority required');
    }

    return {
      receiptStoreId: staffStoreId || targetStoreId,
      isPlatformOperator,
    };
  }

  /**
   * Shared helper: restores a returned button to either platform central warehouse
   * (IN_PLATFORM_WAREHOUSE) or receiving store custody (ALLOCATED_TO_STORE) and logs DeviceMovement.
   */
  private async restoreReturnedButtonToWarehouseTx(
    tx: any,
    params: {
      buttonId: bigint;
      rentalId: bigint | null;
      receiptStoreId: bigint;
      isPlatformOperator: boolean;
      staffUserId: bigint | null;
    },
  ) {
    // Khôi phục cài đặt gốc về Kho Nút Bấm Trống (tương đương factoryResetAtomicTx returnToWarehouse=true)
    const updatedButton = await tx.ioTButton.update({
      where: { buttonId: params.buttonId },
      data: {
        customerId: null,
        rentalId: null,
        addressId: null,
        activeStoreId: null,
        installedAt: null,
        custodyStoreId: null,
        deployedTemplateId: null,
        inventoryState: 'IN_PLATFORM_WAREHOUSE',
        status: 'UNASSIGNED',
        canOrder: false,
        customerChildLock: false,
      },
    });

    if (tx.buttonProduct?.deleteMany) {
      await tx.buttonProduct.deleteMany({
        where: { buttonId: params.buttonId },
      });
    }
    if ((tx as any).buttonKeymap?.deleteMany) {
      await (tx as any).buttonKeymap.deleteMany({
        where: { buttonId: params.buttonId },
      });
    }

    await tx.deviceMovement.create({
      data: {
        buttonId: params.buttonId,
        sourceType: 'CUSTOMER',
        destType: 'PLATFORM',
        destStoreId: null,
        rentalId: params.rentalId,
        actorUserId: params.staffUserId,
        reason: params.isPlatformOperator
          ? 'Kỹ thuật hệ thống tiếp nhận & khôi phục nút trả về kho nút bấm trống'
          : 'Cửa hàng tiếp nhận & khôi phục nút trả về kho nút bấm trống',
      },
    });

    return updatedButton;
  }

  private static readonly MIN_RETURN_USAGE_MS = 3 * 24 * 60 * 60 * 1000;

  private assertMinimumReturnUsage(activatedAtRaw: Date | string | null | undefined) {
    const activatedAt = activatedAtRaw ? new Date(activatedAtRaw as any) : null;
    if (!activatedAt || Number.isNaN(activatedAt.getTime())) {
      throw new BadRequestException(
        'Chính sách yêu cầu sử dụng tối thiểu 3 ngày kể từ khi kích hoạt mới được gửi yêu cầu trả nút',
      );
    }
    if (Date.now() - activatedAt.getTime() < RentalsRepository.MIN_RETURN_USAGE_MS) {
      throw new BadRequestException(
        'Chính sách yêu cầu sử dụng tối thiểu 3 ngày kể từ khi kích hoạt mới được gửi yêu cầu trả nút',
      );
    }
  }

  async createReturnRequestTx(rentalId: bigint, buttonId: bigint) {
    return this.prisma.$transaction(async (tx) => {
      // 1. Kiểm tra và khóa bi quan thiết bị
      const lockedButtons = await tx.$queryRawUnsafe<any[]>(
        'SELECT * FROM iot_button WHERE button_id = $1 FOR UPDATE',
        buttonId,
      );
      if (!lockedButtons || lockedButtons.length === 0) {
        throw new NotFoundException(`Thiết bị #${buttonId} không tồn tại`);
      }
      const button = lockedButtons[0];

      if (button.rental_id !== rentalId) {
        throw new BadRequestException('Nút bấm không thuộc hợp đồng thuê này');
      }
      if (button.inventory_state === 'RETURN_IN_TRANSIT') {
        throw new BadRequestException('Nút bấm đang trong quá trình yêu cầu trả hàng');
      }

      // 1b. Canonical Lock Order (iot_button -> button_rentals): khóa hợp đồng và kiểm tra điều kiện sau bàn giao (Ý 6)
      const lockedRentals = await tx.$queryRawUnsafe<any[]>(
        'SELECT * FROM button_rentals WHERE rental_id = $1 FOR UPDATE',
        rentalId,
      );
      if (!lockedRentals || lockedRentals.length === 0) {
        throw new NotFoundException(`Hợp đồng thuê #${rentalId} không tồn tại`);
      }
      const rental = lockedRentals[0];

      if (!['ACTIVE', 'EXPIRED', 'TERMINATED'].includes(rental.status)) {
        throw new BadRequestException(
          `Chỉ có thể gửi yêu cầu trả nút sau khi đã nhận bàn giao thiết bị (trạng thái hợp đồng hiện tại: ${rental.status})`,
        );
      }
      if (button.inventory_state !== 'IN_CUSTOMER_CUSTODY') {
        throw new BadRequestException(
          `Thiết bị chưa được bàn giao cho khách hàng (trạng thái kho hiện tại: ${button.inventory_state}), không thể gửi yêu cầu trả nút`,
        );
      }

      this.assertMinimumReturnUsage(rental.start_date ?? rental.created_at);

      // 2. Chặn duplicate return request đang PENDING_RECEIPT dưới khóa
      const existingPending = await tx.rentalReturn.findFirst({
        where: {
          buttonId,
          rentalId,
          status: 'PENDING_RECEIPT',
        },
      });
      if (existingPending) {
        throw new BadRequestException('Nút bấm đã có yêu cầu trả hàng đang chờ tiếp nhận');
      }

      // 3-5. Cập nhật nút, tạo phiếu PENDING_RECEIPT & Outbox Event RENTAL_RETURN_REQUESTED
      // P1 Invariant: Ưu tiên Store nhận fulfillment đã lưu trên hợp đồng thuê; chỉ dùng custody_store_id nếu có, tuyệt đối không dùng button.store_id
      return this.insertReturnRequestAndOutboxTx(tx, {
        buttonId,
        rentalId,
        customerId: rental.customer_id ?? button.customer_id ?? null,
        targetStoreId: rental.fulfillment_store_id || button.custody_store_id || null,
      });
    });
  }

  /**
   * Allows a customer to submit a button return request directly by device identifier
   * (supports both rental-linked buttons and standalone BLE/QR/store-assigned buttons without rental_id).
   */
  async createDeviceReturnRequestTx(identifier: string, actorUserId: bigint) {
    return this.prisma.$transaction(async (tx) => {
      const customer = await tx.customerProfile.findUnique({
        where: { userId: actorUserId },
        select: { customerId: true, userId: true },
      });
      if (!customer) {
        throw new ForbiddenException('Tài khoản khách hàng chưa có hồ sơ sở hữu thiết bị');
      }

      const trimmed = String(identifier || '').trim();
      const isNumeric = /^\d+$/.test(trimmed);
      const lockedButtons = isNumeric
        ? await tx.$queryRawUnsafe<any[]>(
          `SELECT * FROM iot_button
             WHERE device_id = $1 OR button_code = $1 OR button_id = $2
             LIMIT 1 FOR UPDATE`,
          trimmed,
          BigInt(trimmed),
        )
        : await tx.$queryRawUnsafe<any[]>(
          `SELECT * FROM iot_button
             WHERE device_id = $1 OR button_code = $1
             LIMIT 1 FOR UPDATE`,
          trimmed,
        );

      if (!lockedButtons || lockedButtons.length === 0) {
        throw new NotFoundException('Không tìm thấy thiết bị này trong hệ thống');
      }
      const button = lockedButtons[0];
      const buttonId = BigInt(button.button_id);

      if (button.customer_id == null || BigInt(button.customer_id) !== customer.customerId) {
        throw new ForbiddenException('Bạn không có quyền gửi yêu cầu trả cho thiết bị này');
      }
      if (button.inventory_state === 'RETURN_IN_TRANSIT') {
        throw new BadRequestException('Nút bấm đang trong quá trình yêu cầu trả hàng');
      }
      if (button.inventory_state !== 'IN_CUSTOMER_CUSTODY') {
        throw new BadRequestException(
          `Thiết bị chưa ở trạng thái khách hàng đang giữ (trạng thái hiện tại: ${button.inventory_state}), không thể gửi yêu cầu trả nút`,
        );
      }

      const existingPending = await tx.rentalReturn.findFirst({
        where: {
          buttonId,
          status: 'PENDING_RECEIPT',
        },
      });
      if (existingPending) {
        throw new BadRequestException('Nút bấm đã có yêu cầu trả hàng đang chờ tiếp nhận');
      }

      let resolvedRentalId: bigint | null = null;
      let targetStoreId: bigint | null = button.custody_store_id || button.store_id || null;

      if (button.rental_id != null) {
        resolvedRentalId = BigInt(button.rental_id);
        const lockedRentals = await tx.$queryRawUnsafe<any[]>(
          'SELECT * FROM button_rentals WHERE rental_id = $1 FOR UPDATE',
          resolvedRentalId,
        );
        if (!lockedRentals || lockedRentals.length === 0) {
          throw new NotFoundException(`Hợp đồng thuê #${resolvedRentalId} không tồn tại`);
        }
        const rental = lockedRentals[0];
        if (!['ACTIVE', 'EXPIRED', 'TERMINATED'].includes(rental.status)) {
          throw new BadRequestException(
            `Chỉ có thể gửi yêu cầu trả nút sau khi đã nhận bàn giao thiết bị (trạng thái hợp đồng hiện tại: ${rental.status})`,
          );
        }
        this.assertMinimumReturnUsage(rental.start_date ?? rental.created_at);
        targetStoreId = rental.fulfillment_store_id || targetStoreId;
      } else {
        this.assertMinimumReturnUsage(button.installed_at ?? button.created_at);
      }

      const createdReturn = await this.insertReturnRequestAndOutboxTx(tx, {
        buttonId,
        rentalId: resolvedRentalId,
        customerId: customer.customerId,
        targetStoreId,
      });

      return {
        createdReturn,
        customerUserId: customer.userId,
        targetStoreId,
      };
    });
  }

  async confirmReturnReceiptTx(
    returnId: bigint,
    storeStaffUser: any,
    inspectionNote?: string,
    options?: { condition?: 'GOOD' | 'MINOR_DAMAGE' | 'SEVERE_DAMAGE'; deductionPercent?: number },
  ) {
    return this.prisma.$transaction(async (tx) => {
      // 1. Khóa và kiểm tra return request dưới row lock
      const lockedReturns = await tx.$queryRawUnsafe<any[]>(
        'SELECT * FROM rental_returns WHERE return_id = $1 FOR UPDATE',
        returnId,
      );
      if (!lockedReturns || lockedReturns.length === 0) {
        throw new NotFoundException(`Yêu cầu trả nút #${returnId} không tồn tại`);
      }
      const rawReturn = lockedReturns[0];

      if (rawReturn.status !== 'PENDING_RECEIPT') {
        throw new BadRequestException(`Yêu cầu trả nút đã được xử lý (trạng thái: ${rawReturn.status})`);
      }

      // Khóa nút bấm tương ứng
      const lockedButtons = await tx.$queryRawUnsafe<any[]>(
        'SELECT * FROM iot_button WHERE button_id = $1 FOR UPDATE',
        rawReturn.button_id,
      );
      if (!lockedButtons || lockedButtons.length === 0) {
        throw new NotFoundException(`Nút bấm #${rawReturn.button_id} không tồn tại`);
      }
      const rawButton = lockedButtons[0];
      const staffUserId = storeStaffUser.userId ? BigInt(storeStaffUser.userId) : null;

      // Nhánh nút gắn trực tiếp (không có hợp đồng button_rentals): thu hồi về kho, không phát sinh hoàn cọc
      if (rawReturn.rental_id == null) {
        const directTargetStoreId = rawButton.custody_store_id || rawButton.store_id;
        if (!directTargetStoreId) {
          throw new BadRequestException('Thiết bị chưa xác định kho tiếp nhận để thu hồi');
        }
        const { receiptStoreId, isPlatformOperator } = await this.verifyReturnReceiverAuthorityTx(
          tx,
          storeStaffUser,
          BigInt(directTargetStoreId),
        );

        const updatedReturn = await tx.rentalReturn.update({
          where: { returnId },
          data: {
            status: 'RECEIVED',
            receivedByUserId: staffUserId,
            inspectedByUserId: staffUserId,
            inspectionNote: inspectionNote || 'Thiết bị hoạt động tốt, nhận trả hoàn tất',
            receivedAt: new Date(),
            inspectedAt: new Date(),
          },
        });

        const updatedButton = await this.restoreReturnedButtonToWarehouseTx(tx, {
          buttonId: rawReturn.button_id,
          rentalId: null,
          receiptStoreId,
          isPlatformOperator,
          staffUserId,
        });

        if ((tx as any).rentalAuditLog) {
          await (tx as any).rentalAuditLog.create({
            data: {
              actorType: storeStaffUser?.role ? (['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'].includes(storeStaffUser.role) ? 'ADMIN' : 'STAFF') : 'STAFF',
              actorUserId: staffUserId,
              action: 'CONFIRM_RETURN_RECEIPT',
              targetType: 'RENTAL_RETURN',
              targetId: returnId,
              beforeState: rawReturn.status,
              afterState: 'RECEIVED',
              amount: new Decimal(0),
              correlationId: rawReturn.return_code,
              metadata: {
                buttonId: rawReturn.button_id.toString(),
                rentalId: null,
                settlementMethod: 'NO_DEPOSIT_DIRECT_RETURN',
              },
            },
          });
        }

        return {
          returnId,
          status: updatedReturn.status,
          button: updatedButton,
          movementLogged: true,
          depositRefund: null,
          rentalCompleted: false,
        };
      }

      // Đọc hợp đồng thuê cùng thông tin gói
      const rental = await tx.buttonRental.findUnique({
        where: { rentalId: rawReturn.rental_id },
        include: { package: true },
      });
      if (!rental) {
        throw new NotFoundException(`Hợp đồng thuê #${rawReturn.rental_id} không tồn tại`);
      }

      // Khóa sổ cọc tương ứng
      const lockedLedgers = await tx.$queryRawUnsafe<any[]>(
        'SELECT * FROM rental_deposits WHERE rental_id = $1 FOR UPDATE',
        rawReturn.rental_id,
      );
      const lockedLedger = lockedLedgers && lockedLedgers.length > 0 ? lockedLedgers[0] : null;

      // Kiểm tra fulfillmentStoreId & quyền nhân viên/cửa hàng tiếp nhận
      const targetStoreId = rental.fulfillmentStoreId;
      if (!targetStoreId) throw new BadRequestException('Rental has no authorized fulfillment store for returns');
      const { receiptStoreId, isPlatformOperator } = await this.verifyReturnReceiverAuthorityTx(
        tx,
        storeStaffUser,
        targetStoreId,
      );

      // 2. Update RentalReturn sang RECEIVED
      const updatedReturn = await tx.rentalReturn.update({
        where: { returnId },
        data: {
          status: 'RECEIVED',
          receivedByUserId: staffUserId,
          inspectedByUserId: staffUserId,
          inspectionNote: inspectionNote || 'Thiết bị hoạt động tốt, nhận trả hoàn tất',
          receivedAt: new Date(),
          inspectedAt: new Date(),
        },
      });

      // 3-4. Khôi phục quyền sở hữu nút (kho hệ thống IN_PLATFORM_WAREHOUSE cho SYSTEM_STAFF/ADMIN, hoặc ALLOCATED_TO_STORE cho Store) & ghi nhận DeviceMovement
      const updatedButton = await this.restoreReturnedButtonToWarehouseTx(tx, {
        buttonId: rawReturn.button_id,
        rentalId: rawReturn.rental_id,
        receiptStoreId,
        isPlatformOperator,
        staffUserId,
      });

      // 5. Tính khoản cọc theo snapshot nghiệp vụ và bảo toàn chính xác:
      // R05: Không fallback sang rental.depositAmount; bắt buộc có sổ cọc hợp lệ
      if (!lockedLedger || Number(lockedLedger.collected_amount) <= 0) {
        throw new BadRequestException('Hợp đồng thuê không có bằng chứng cọc đã thu hợp lệ để hoàn trả (chuyển sang đối soát manual)');
      }

      const totalDepositCollected = Number(lockedLedger.collected_amount);
      const snapshotQuantity = rental.buttonQuantity;
      const snapshotPerButton = Number(rental.depositPerButton);
      if (!Number.isInteger(snapshotQuantity) || snapshotQuantity < 1 || !Number.isSafeInteger(snapshotPerButton) ||
        snapshotPerButton * snapshotQuantity !== totalDepositCollected) {
        throw new BadRequestException('RECONCILIATION_REQUIRED: inconsistent per-button deposit snapshot');
      }

      const fixedPerButtonDeposit = snapshotPerButton;

      if (fixedPerButtonDeposit <= 0) {
        throw new BadRequestException('Khoản cọc phân bổ cho thiết bị này bằng 0 hoặc không hợp lệ');
      }

      if (Number(lockedLedger.held_amount) < fixedPerButtonDeposit) {
        throw new BadRequestException('Số dư tiền cọc đang giữ không đủ để hoàn trả cho thiết bị này');
      }

      // Tính khấu trừ theo tình trạng hư hỏng (GOOD: 0%, MINOR_DAMAGE: 30%, SEVERE_DAMAGE: 70-100%)
      const condition = options?.condition || 'GOOD';
      let minPct = 0;
      let maxPct = 0;
      let defaultPct = 0;
      if (condition === 'MINOR_DAMAGE') {
        minPct = 30;
        maxPct = 30;
        defaultPct = 30;
      } else if (condition === 'SEVERE_DAMAGE') {
        minPct = 70;
        maxPct = 100;
        defaultPct = 100;
      }
      const rawPct =
        options?.deductionPercent !== undefined
          ? Number(options.deductionPercent)
          : defaultPct;
      const appliedDeductionPercent = Math.min(
        maxPct,
        Math.max(minPct, Number.isFinite(rawPct) ? rawPct : defaultPct),
      );
      const deductionAmount = Math.round((fixedPerButtonDeposit * appliedDeductionPercent) / 100);
      const refundAmount = Math.max(0, fixedPerButtonDeposit - deductionAmount);

      // Kiểm tra xem đã có refund claim cho return này chưa
      let depositRefund = await tx.depositRefund.findFirst({
        where: { returnId },
      });

      if (!depositRefund) {
        const refundCode = `REF-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
        depositRefund = await tx.depositRefund.create({
          data: {
            refundCode,
            returnId,
            rentalId: rawReturn.rental_id,
            customerId: rental.customerId,
            amount: refundAmount,
            deductionAmount,
            // Nhân viên thu hồi nút tại nhà khách và hoàn cọc bằng tiền mặt trực tiếp
            // (áp dụng cho mọi phương thức cọc) -> hệ thống chỉ ghi nhận đã hoàn, không chi PayOS.
            status: 'REFUNDED',
            approvedByUserId: staffUserId,
            providerReferenceId: `CASH_AT_CUSTOMER_${refundCode}`,
            refundedAt: new Date(),
          },
        });

        const settleRows = await tx.$executeRawUnsafe(
          `UPDATE rental_deposits
           SET held_amount = held_amount - $1,
               refunded_amount = refunded_amount + $2,
               deducted_amount = deducted_amount + $3,
               updated_at = NOW()
           WHERE rental_id = $4 AND held_amount >= $1`,
          refundAmount + deductionAmount,
          refundAmount,
          deductionAmount,
          rawReturn.rental_id,
        );
        if (settleRows === 0) {
          throw new BadRequestException('Không thể ghi nhận hoàn cọc tiền mặt do số dư cọc đang giữ không đủ');
        }
      }

      // 6. Đếm số nút còn lại để đánh dấu RETURNED khi toàn bộ nút của hợp đồng đã được trả hết
      const remainingRentedButtons = await tx.ioTButton.count({
        where: {
          rentalId: rawReturn.rental_id,
        },
      });

      if (remainingRentedButtons === 0) {
        await tx.buttonRental.update({
          where: { rentalId: rawReturn.rental_id },
          data: {
            status: 'RETURNED',
            returnedAt: new Date(),
          },
        });
      }

      // R08: Audit Log
      if ((tx as any).rentalAuditLog) {
        await (tx as any).rentalAuditLog.create({
          data: {
            actorType: storeStaffUser?.role ? (['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'].includes(storeStaffUser.role) ? 'ADMIN' : 'STAFF') : 'STAFF',
            actorUserId: staffUserId,
            action: 'CONFIRM_RETURN_RECEIPT',
            targetType: 'RENTAL_RETURN',
            targetId: returnId,
            beforeState: rawReturn.status,
            afterState: 'RECEIVED',
            amount: new Decimal(fixedPerButtonDeposit),
            correlationId: rawReturn.return_code,
            metadata: {
              buttonId: rawReturn.button_id.toString(),
              rentalId: rawReturn.rental_id.toString(),
              remainingButtons: remainingRentedButtons,
              condition,
              deductionPercent: appliedDeductionPercent,
              refundPercent: Math.max(0, 100 - appliedDeductionPercent),
              deductionAmount,
              refundAmount,
              settlementMethod: 'CASH_AT_CUSTOMER',
            },
          },
        });
      }

      return {
        returnId,
        status: updatedReturn.status,
        button: updatedButton,
        movementLogged: true,
        depositRefund,
        rentalCompleted: remainingRentedButtons === 0,
      };
    });
  }

  async approveDepositRefundTx(refundId: bigint, adminUser: any) {
    return this.prisma.$transaction(async (tx) => {
      // 1. Khóa bi-quan bản ghi deposit_refunds
      const lockedRefunds = await tx.$queryRawUnsafe<any[]>(
        'SELECT * FROM deposit_refunds WHERE refund_id = $1 FOR UPDATE',
        refundId,
      );
      if (!lockedRefunds || lockedRefunds.length === 0) {
        throw new NotFoundException(`Yêu cầu hoàn cọc #${refundId} không tồn tại`);
      }
      const refund = lockedRefunds[0];

      if (refund.status === 'REFUNDED' || refund.status === 'PENDING_PAYOUT') {
        return {
          alreadyProcessed: true,
          status: refund.status,
          refund,
          storeWalletDebited: false,
        };
      }

      if (refund.status !== 'PENDING_APPROVAL') {
        throw new BadRequestException(`Yêu cầu hoàn cọc ở trạng thái không thể phê duyệt: ${refund.status}`);
      }

      // 2. Khóa bi-quan sổ cọc cha (rental_deposits)
      const lockedLedgers = await tx.$queryRawUnsafe<any[]>(
        'SELECT * FROM rental_deposits WHERE rental_id = $1 FOR UPDATE',
        refund.rental_id,
      );
      if (!lockedLedgers || lockedLedgers.length === 0) {
        throw new BadRequestException('Không tìm thấy sổ tiền cọc cho hợp đồng thuê này');
      }
      const ledger = lockedLedgers[0];

      const adminUserId = adminUser.userId ? BigInt(adminUser.userId) : null;
      const refundAmount = Number(refund.amount || 0);
      const deductionAmount = Number(refund.deduction_amount || 0);
      const totalCollateralToSettle = refundAmount + deductionAmount;
      const isPreHandoverCancelRefund = !refund.return_id && !refund.warranty_ticket_id;
      const heldLedgerAmount = Number(ledger.held_amount || 0);
      const ledgerCollateralToSettle = isPreHandoverCancelRefund
        ? Math.min(heldLedgerAmount, totalCollateralToSettle)
        : totalCollateralToSettle;
      const ledgerRefundReserved = isPreHandoverCancelRefund
        ? Math.min(heldLedgerAmount, refundAmount)
        : refundAmount;

      if (!isPreHandoverCancelRefund && heldLedgerAmount < totalCollateralToSettle) {
        throw new BadRequestException('Số dư tiền cọc đang giữ không đủ để thực hiện yêu cầu hoàn/khấu trừ cọc');
      }

      // 3. Atomic CAS update duy nhất: trừ tổng cọc tất toán khỏi held_amount và đưa phần hoàn vào refund_reserved_amount + deducted_amount
      if (ledgerCollateralToSettle > 0) {
        const ledgerRowsUpdated = await tx.$executeRawUnsafe(
          `UPDATE rental_deposits
           SET held_amount = held_amount - $1,
               refund_reserved_amount = refund_reserved_amount + $2,
               deducted_amount = deducted_amount + $4,
               updated_at = NOW()
           WHERE rental_id = $3 AND held_amount >= $1`,
          ledgerCollateralToSettle,
          ledgerRefundReserved,
          refund.rental_id,
          deductionAmount,
        );
        if (ledgerRowsUpdated === 0) {
          throw new BadRequestException('Không thể khóa số dư hoàn cọc do tranh chấp hoặc số dư không đủ');
        }
      }

      const refundIdStr = (refund.refund_id ?? refund.refundId ?? refundId).toString();
      const rentalIdStr = (refund.rental_id ?? refund.rentalId ?? '').toString();
      const customerIdStr = (refund.customer_id ?? refund.customerId ?? '').toString();

      // Trường hợp khấu trừ 100% (refundAmount = 0, deductionAmount > 0): không cần chi trả ngân hàng, chốt REFUNDED/settled ngay
      if (refundAmount === 0) {
        const zeroRows = await tx.$executeRawUnsafe(
          `UPDATE deposit_refunds
           SET status = 'REFUNDED',
               approved_by_user_id = $1,
               provider_reference_id = $2,
               refunded_at = NOW(),
               updated_at = NOW()
           WHERE refund_id = $3 AND status = 'PENDING_APPROVAL'`,
          adminUserId,
          `WARRANTY_DEDUCTION_${refundIdStr}`,
          refundId,
        );
        if (zeroRows === 0) {
          throw new BadRequestException('Trạng thái yêu cầu hoàn cọc đã bị thay đổi bởi giao dịch khác');
        }

        const updatedLedger = await tx.rentalDeposit.findUnique({
          where: { rentalId: refund.rental_id },
        });
        if ((tx as any).rentalAuditLog) {
          await (tx as any).rentalAuditLog.create({
            data: {
              actorType: adminUser?.role ? (['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'].includes(adminUser.role) ? 'ADMIN' : 'STAFF') : 'ADMIN',
              actorUserId: adminUserId,
              action: 'APPROVE_DEPOSIT_REFUND',
              targetType: 'DEPOSIT_REFUND',
              targetId: refundId,
              beforeState: 'PENDING_APPROVAL',
              afterState: 'REFUNDED',
              amount: new Decimal(0),
              correlationId: refund.refund_code,
              metadata: {
                rentalId: rentalIdStr,
                customerId: customerIdStr,
                amount: 0,
                deductionAmount,
                warrantyTicketId: refund.warranty_ticket_id?.toString() || null,
              },
            },
          });
        }

        return {
          refundId,
          status: 'REFUNDED',
          amount: 0,
          deductionAmount,
          depositLedger: {
            rentalId: updatedLedger?.rentalId,
            collectedAmount: Number(updatedLedger?.collectedAmount),
            heldAmount: Number(updatedLedger?.heldAmount),
            refundReservedAmount: Number(updatedLedger?.refundReservedAmount),
            refundedAmount: Number(updatedLedger?.refundedAmount),
          },
          storeWalletDebited: false,
        };
      }

      // 4. Lock & snapshot recipient bank account (ưu tiên STK chỉ định, nếu không thì dùng STK nguồn PayOS trên chứng từ hoặc STK khách đã lưu)
      const target = await this.resolveRentalRefundTargetInTx(
        tx,
        refund.rental_id != null ? BigInt(refund.rental_id) : BigInt(0),
        refund.customer_id != null ? BigInt(refund.customer_id) : null,
        refund.bank_account_id ? BigInt(refund.bank_account_id) : null,
      );

      // Update DepositRefund status -> PENDING_PAYOUT with immutable recipient snapshot
      const refundRowsUpdated = await tx.$executeRawUnsafe(
        `UPDATE deposit_refunds
         SET status = 'PENDING_PAYOUT',
             approved_by_user_id = $1,
             bank_account_id = $2,
             recipient_bin = $3,
             recipient_account_number_encrypted = $4,
             recipient_account_number_hash = $5,
             recipient_account_holder_name = $6,
             recipient_account_number_masked = $7,
             updated_at = NOW()
         WHERE refund_id = $8 AND status = 'PENDING_APPROVAL'`,
        adminUserId,
        target.bankAccountId,
        target.bankBin,
        target.accountNumberEncrypted,
        target.accountNumberHash,
        target.accountName,
        target.accountNumberMasked,
        refundId,
      );
      if (refundRowsUpdated === 0) {
        throw new BadRequestException('Trạng thái yêu cầu hoàn cọc đã bị thay đổi bởi giao dịch khác');
      }

      // Đọc lại ledger mới cập nhật
      const updatedLedger = await tx.rentalDeposit.findUnique({
        where: { rentalId: refund.rental_id },
      });

      // 5. Outbox Event phát lệnh chi trả Payout
      await tx.outboxEvent.create({
        data: {
          eventType: 'DEPOSIT_REFUND_APPROVED',
          payload: {
            refundId: refundIdStr,
            rentalId: rentalIdStr,
            customerId: customerIdStr,
            amount: refundAmount,
            deductionAmount,
          },
          status: 'PENDING',
        },
      });

      // R08: Audit Log
      if ((tx as any).rentalAuditLog) {
        await (tx as any).rentalAuditLog.create({
          data: {
            actorType: adminUser?.role ? (['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'].includes(adminUser.role) ? 'ADMIN' : 'STAFF') : 'ADMIN',
            actorUserId: adminUserId,
            action: 'APPROVE_DEPOSIT_REFUND',
            targetType: 'DEPOSIT_REFUND',
            targetId: refundId,
            beforeState: 'PENDING_APPROVAL',
            afterState: 'PENDING_PAYOUT',
            amount: new Decimal(refundAmount),
            correlationId: refund.refund_code,
            metadata: {
              rentalId: rentalIdStr,
              customerId: customerIdStr,
              amount: refundAmount,
              deductionAmount,
              warrantyTicketId: refund.warranty_ticket_id?.toString() || null,
            },
          },
        });
      }

      return {
        refundId,
        status: 'PENDING_PAYOUT',
        amount: refundAmount,
        deductionAmount,
        depositLedger: {
          rentalId: updatedLedger?.rentalId,
          collectedAmount: Number(updatedLedger?.collectedAmount),
          heldAmount: Number(updatedLedger?.heldAmount),
          refundReservedAmount: Number(updatedLedger?.refundReservedAmount),
          refundedAmount: Number(updatedLedger?.refundedAmount),
        },
        storeWalletDebited: false, // Invariant: StoreWallet is NEVER debited!
      };
    });
  }

  /**
   * Tìm các yêu cầu hoàn cọc đang PENDING_PAYOUT (kể cả khoản chưa kịp lưu providerReferenceId)
   * để worker static-IP đối soát định kỳ với PayOS theo providerReferenceId hoặc refundCode.
   */
  async findPendingDepositRefundReconciliations(limit = 20) {
    return this.prisma.depositRefund.findMany({
      where: {
        status: 'PENDING_PAYOUT',
      },
      include: {
        customer: true,
        rental: true,
      },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
  }

  /**
   * Hoàn tác giữ cọc dự phòng khi PayOS payout bị từ chối dứt điểm (FAILED/CANCELLED)
   */
  async failDepositRefundPayoutTx(refundId: bigint, reason: string, actor?: any) {
    return this.prisma.$transaction(async (tx) => {
      const lockedRefunds = await tx.$queryRawUnsafe<any[]>(
        'SELECT * FROM deposit_refunds WHERE refund_id = $1 FOR UPDATE',
        refundId,
      );
      if (!lockedRefunds || lockedRefunds.length === 0) {
        return null;
      }
      const refund = lockedRefunds[0];
      if (refund.status === 'FAILED' || refund.status === 'REFUNDED') {
        return { alreadyFinalized: true, refund };
      }
      if (refund.status !== 'PENDING_PAYOUT') {
        return { skipped: true, refund };
      }

      const refundAmount = Number(refund.amount || 0);
      await tx.$executeRawUnsafe(
        `UPDATE rental_deposits
         SET refund_reserved_amount = GREATEST(0, refund_reserved_amount - $1),
             held_amount = held_amount + $1,
             updated_at = NOW()
         WHERE rental_id = $2`,
        refundAmount,
        refund.rental_id,
      );

      const updatedRefund = await tx.depositRefund.update({
        where: { refundId },
        data: {
          status: 'FAILED',
          payoutError: `[PAYOUT_FAILED] ${reason}`.slice(0, 1000),
          updatedAt: new Date(),
        },
      });

      return { refunded: false, rolledBack: true, refund: updatedRefund };
    });
  }

  /**
   * Bước 2 của Hoàn Cọc: Xác nhận Payout đã chuyển tiền thành công tới ngân hàng khách
   */
  async confirmDepositRefundPayoutTx(refundId: bigint, providerReferenceId: string, actor?: any) {
    return this.prisma.$transaction(async (tx) => {
      // 1. Khóa bi-quan bản ghi deposit_refunds
      const lockedRefunds = await tx.$queryRawUnsafe<any[]>(
        'SELECT * FROM deposit_refunds WHERE refund_id = $1 FOR UPDATE',
        refundId,
      );
      if (!lockedRefunds || lockedRefunds.length === 0) {
        throw new NotFoundException(`Yêu cầu hoàn cọc #${refundId} không tồn tại`);
      }
      const refund = lockedRefunds[0];

      if (refund.status === 'REFUNDED') {
        return { alreadyConfirmed: true, refund };
      }
      if (refund.status !== 'PENDING_PAYOUT') {
        throw new BadRequestException(`Yêu cầu hoàn cọc không ở trạng thái PENDING_PAYOUT (hiện tại: ${refund.status})`);
      }

      // 2. Khóa bi-quan sổ cọc
      const lockedLedgers = await tx.$queryRawUnsafe<any[]>(
        'SELECT * FROM rental_deposits WHERE rental_id = $1 FOR UPDATE',
        refund.rental_id,
      );
      if (!lockedLedgers || lockedLedgers.length === 0) {
        throw new BadRequestException('Không tìm thấy sổ tiền cọc cho hợp đồng');
      }
      const ledger = lockedLedgers[0];

      const refundAmount = Number(refund.amount);
      if (Number(ledger.refund_reserved_amount) < refundAmount) {
        throw new BadRequestException('Số dư cọc dự phòng không đủ để hoàn tất payout');
      }

      // 3. Chuyển tiền từ refund_reserved_amount sang refunded_amount
      const ledgerRowsUpdated = await tx.$executeRawUnsafe(
        `UPDATE rental_deposits
         SET refund_reserved_amount = refund_reserved_amount - $1,
             refunded_amount = refunded_amount + $1,
             updated_at = NOW()
         WHERE rental_id = $2 AND refund_reserved_amount >= $1`,
        refundAmount,
        refund.rental_id,
      );
      if (ledgerRowsUpdated === 0) {
        throw new BadRequestException('Không thể chuyển đổi trạng thái số dư cọc do tranh chấp hoặc số dư không đủ');
      }

      // 4. Cập nhật trạng thái REFUNDED
      const refundRowsUpdated = await tx.$executeRawUnsafe(
        `UPDATE deposit_refunds
         SET status = 'REFUNDED',
             provider_reference_id = $1,
             refunded_at = NOW(),
             updated_at = NOW()
         WHERE refund_id = $2 AND status = 'PENDING_PAYOUT'`,
        providerReferenceId,
        refundId,
      );
      if (refundRowsUpdated === 0) {
        throw new BadRequestException('Lệnh hoàn cọc đã bị thay đổi trạng thái');
      }

      const updatedLedger = await tx.rentalDeposit.findUnique({
        where: { rentalId: refund.rental_id },
      });

      // 5. Phát sự kiện DEPOSIT_REFUND_COMPLETED
      const refundIdStr = (refund.refund_id ?? refund.refundId ?? refundId).toString();
      const rentalIdStr = (refund.rental_id ?? refund.rentalId ?? '').toString();
      const customerIdStr = (refund.customer_id ?? refund.customerId ?? '').toString();

      await tx.outboxEvent.create({
        data: {
          eventType: 'DEPOSIT_REFUND_COMPLETED',
          payload: {
            refundId: refundIdStr,
            rentalId: rentalIdStr,
            customerId: customerIdStr,
            amount: refundAmount,
            providerReferenceId,
          },
          status: 'PENDING',
        },
      });

      // R08: Audit Log
      if ((tx as any).rentalAuditLog) {
        const actorType = actor?.role
          ? (['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'].includes(actor.role) ? 'ADMIN' : 'STAFF')
          : (actor ? 'ADMIN' : 'SYSTEM');
        const actorUserId = actor?.userId ? BigInt(actor.userId) : null;

        await (tx as any).rentalAuditLog.create({
          data: {
            actorType,
            actorUserId,
            action: 'CONFIRM_DEPOSIT_REFUND_PAYOUT',
            targetType: 'DEPOSIT_REFUND',
            targetId: refundId,
            beforeState: 'PENDING_PAYOUT',
            afterState: 'REFUNDED',
            amount: new Decimal(refundAmount),
            correlationId: refund.refund_code,
            idempotencyKey: providerReferenceId,
            metadata: {
              rentalId: refund.rental_id.toString(),
              providerReferenceId,
              previousProviderReferenceId: refund.provider_reference_id || null,
              isReferenceOverridden: Boolean(
                refund.provider_reference_id && refund.provider_reference_id !== providerReferenceId,
              ),
            },
          },
        });
      }

      return {
        refundId,
        status: 'REFUNDED',
        amount: refundAmount,
        depositLedger: {
          rentalId: updatedLedger?.rentalId,
          collectedAmount: Number(updatedLedger?.collectedAmount),
          heldAmount: Number(updatedLedger?.heldAmount),
          refundReservedAmount: Number(updatedLedger?.refundReservedAmount),
          refundedAmount: Number(updatedLedger?.refundedAmount),
        },
      };
    });
  }

  /**
   * Bàn giao thiết bị cho khách hàng và kích hoạt đếm lùi thời hạn thuê
   * R04: Thống nhất lock order (iot_button FOR UPDATE trước, rồi button_rentals FOR UPDATE)
   * Kiểm tra đủ số lượng serial, đúng custody kho, không bàn giao khi thiết bị = 0
   */
  async handoverRentalButtonsTx(rentalId: bigint, staffUser: any, handoverDate?: Date) {
    return this.prisma.$transaction((tx) => handoverRentalButtonsInTx(tx, rentalId, staffUser, handoverDate));
  }

  async findDepositRefundById(refundId: bigint) {
    return this.prisma.depositRefund.findUnique({
      where: { refundId },
      include: {
        bankAccount: true,
        customer: {
          include: {
            customerBankAccounts: true,
          },
        },
      },
    });
  }

  async createRentalExtensionCharge(rentalId: bigint, months: number, actorUserId: bigint) {
    return runWithTransactionRetry(() => this.prisma.$transaction(async tx => {
      const { rental, quantity } = await lockRentalRenewalContext(tx, rentalId, actorUserId);
      if (!RENEWABLE_RENTAL_STATES.includes(rental.status)) throw new BadRequestException('Rental cannot be renewed in this state');
      if (rental.pricing_review_required || rental.billing_policy_review_required) throw new BadRequestException('RECONCILIATION_REQUIRED: rental price or billing policy is not verified');

      // P1: Phân nhánh chính sách: Không tạo charge RENT thu từ khách hàng cho STORE_RENT_CUSTOMER_DEPOSIT
      if (rental.billing_policy === 'STORE_RENT_CUSTOMER_DEPOSIT') {
        throw new BadRequestException('NON_BILLABLE_TO_CUSTOMER: Hợp đồng thuộc chính sách Store chịu phí thuê. Khách hàng không trả phí gia hạn RENT.');
      }

      const pricing = priceRentalRenewal(rental.monthly_rent_per_button_snapshot, quantity, months);
      return tx.billingCharge.create({
        data: {
          chargeCode: 'CHG-RENEW-' + randomUUID(), purpose: 'RENTAL_EXTENSION', targetType: 'RENTAL',
          targetId: rentalId, currency: 'VND', totalAmount: pricing.amount, status: 'PENDING', paymentMethod: 'PAYOS',
          lines: {
            create: [{
              lineType: 'RENT', amount: pricing.amount, durationUnit: 'MONTH',
              durationCount: months, quantity, unitPrice: pricing.periodPricePerButton
            }]
          },
        }, include: { lines: true }
      });
    }), { operationName: 'CreateRentalRenewalQuote' });
  }

  async findActiveStoreById(storeId: bigint) {
    return this.prisma.store.findUnique({
      where: { storeId },
      select: { storeId: true, status: true },
    });
  }

  async countAvailableStoreButtonsForRental(storeId: bigint): Promise<number> {
    if (!this.prisma?.ioTButton?.count) return 0;
    const physicalAvailable = await this.prisma.ioTButton.count({
      where: {
        custodyStoreId: storeId,
        inventoryState: 'ALLOCATED_TO_STORE',
        rentalId: null,
        customerId: null,
        status: { not: 'DISABLED' },
      },
    });
    const pendingHandoverAgg =
      typeof (this.prisma as any)?.buttonRental?.aggregate === 'function'
        ? await (this.prisma as any).buttonRental.aggregate({
            where: {
              fulfillmentStoreId: storeId,
              status: 'PENDING_HANDOVER',
            },
            _sum: { buttonQuantity: true },
          })
        : null;
    const reservedQty = Number(pendingHandoverAgg?._sum?.buttonQuantity ?? 0);
    return Math.max(0, physicalAvailable - reservedQty);
  }

  async createStoreRentalExtensionObligation(rentalId: bigint, months: number, actorStoreId: bigint, actorUserId?: bigint) {
    return runWithTransactionRetry(() => this.prisma.$transaction(async tx => {
      await tx.$queryRawUnsafe('SELECT button_id FROM iot_button WHERE rental_id = $1 ORDER BY button_id ASC FOR UPDATE', rentalId);
      const lockedRentals = await tx.$queryRawUnsafe<any[]>(
        'SELECT * FROM button_rentals WHERE rental_id = $1 FOR UPDATE', rentalId,
      );
      const rental = lockedRentals[0];
      if (!rental) throw new NotFoundException('Hợp đồng thuê không tồn tại');
      if (rental.billing_policy !== 'STORE_RENT_CUSTOMER_DEPOSIT') {
        throw new BadRequestException('INVALID_POLICY_FOR_STORE_OBLIGATION: Hợp đồng không thuộc chính sách Store chịu phí thuê');
      }
      if (rental.fulfillment_store_id && BigInt(rental.fulfillment_store_id) !== actorStoreId) {
        throw new ForbiddenException('Hợp đồng thuê không thuộc quyền quản lý của Cửa hàng này');
      }
      if (!RENEWABLE_RENTAL_STATES.includes(rental.status)) throw new BadRequestException('Rental cannot be renewed in this state');
      if (rental.pricing_review_required || rental.billing_policy_review_required) throw new BadRequestException('RECONCILIATION_REQUIRED: rental price or billing policy is not verified');

      const returns = await tx.rentalReturn.findMany({
        where: { rentalId, status: { in: ['PENDING_RECEIPT', 'RECEIVED'] } }, select: { buttonId: true },
      });
      const returning = new Set(returns.map(r => String(r.buttonId)));
      const buttons = await tx.ioTButton.findMany({ where: { rentalId } });
      const eligibleButtons = buttons.filter(b => b.customerId === rental.customer_id &&
        b.inventoryState === 'IN_CUSTOMER_CUSTODY' && !returning.has(String(b.buttonId)));
      const quantity = rental.status === 'PENDING_HANDOVER' ? rental.button_quantity : eligibleButtons.length;

      const pricing = priceRentalRenewal(rental.monthly_rent_per_button_snapshot, quantity, months);

      // P1: Lưu riêng đối tượng được gia hạn (targetType=RENTAL, targetId=rentalId) và bên trả tiền (payerStoreId)
      return tx.billingCharge.create({
        data: {
          chargeCode: 'CHG-STORE-RENEW-' + randomUUID(),
          purpose: 'RENTAL_EXTENSION',
          targetType: 'RENTAL',
          targetId: rentalId,
          payerStoreId: actorStoreId,
          currency: 'VND',
          totalAmount: pricing.amount,
          status: 'PENDING',
          paymentMethod: 'PAYOS',
          lines: {
            create: [{
              lineType: 'STORE_RENT',
              amount: pricing.amount,
              durationUnit: 'MONTH',
              durationCount: months,
              quantity,
              unitPrice: pricing.periodPricePerButton,
              description: `Phí thuê thiết bị IoT do Store #${actorStoreId} chi trả cho hợp đồng ${rental.rental_code} (${months} tháng, ${quantity} nút)`,
            }],
          },
        },
        include: { lines: true },
      });
    }), { operationName: 'CreateStoreRentalRenewalObligation' });
  }

  async adjustRentalDurationAdminTx(
    rentalId: bigint,
    additionalDays: number,
    reason: string,
    adminUser: any,
  ) {
    if (!adminUser?.userId || !['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'].includes(adminUser.role || adminUser.roleCode)) {
      throw new ForbiddenException('An authenticated platform administrator is required');
    }
    if (!Number.isInteger(additionalDays) || additionalDays === 0 || Math.abs(additionalDays) > 365 || !reason?.trim()) {
      throw new BadRequestException('Invalid duration adjustment or reason');
    }
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRawUnsafe('SELECT button_id FROM iot_button WHERE rental_id = $1 ORDER BY button_id FOR UPDATE', rentalId);
      const locked = await tx.$queryRawUnsafe<any[]>(
        'SELECT * FROM button_rentals WHERE rental_id = $1 FOR UPDATE',
        rentalId,
      );
      if (!locked || locked.length === 0) throw new NotFoundException('Hợp đồng không tồn tại');
      const r = locked[0];
      if (!['ACTIVE', 'EXPIRED'].includes(r.status) || !r.effective_expires_at) {
        throw new BadRequestException('Only handed-over ACTIVE/EXPIRED rentals may have entitlement adjusted');
      }

      const currentExpiry = new Date(r.effective_expires_at);
      const newExpiry = new Date(currentExpiry.getTime() + additionalDays * 24 * 60 * 60 * 1000);
      const newStatus = newExpiry > new Date() ? 'ACTIVE' : 'EXPIRED';

      // R08: Chỉ cập nhật effectiveExpiresAt và endDate cho quyền sử dụng, KHÔNG chạm vào paidThrough (đã trả tiền đến ngày nào)
      await tx.buttonRental.update({
        where: { rentalId },
        data: {
          effectiveExpiresAt: newExpiry,
          endDate: newExpiry,
          status: newStatus,
        },
      });

      const adminUserId = adminUser?.userId ? BigInt(adminUser.userId) : null;
      await tx.$executeRawUnsafe(
        `UPDATE iot_button b SET can_order = (
           $1 > clock_timestamp() AND b.status = 'ACTIVE' AND b.inventory_state = 'IN_CUSTOMER_CUSTODY'
           AND NOT EXISTS (SELECT 1 FROM rental_returns rr WHERE rr.rental_id = $2 AND rr.button_id = b.button_id
                           AND rr.status IN ('PENDING_RECEIPT', 'RECEIVED'))
         ), updated_at = NOW() WHERE b.rental_id = $2 AND b.customer_id = $3`, newExpiry, rentalId, r.customer_id,
      );
      await tx.accessAdjustment.create({
        data: {
          targetType: 'RENTAL',
          targetId: rentalId,
          operation: 'EXTEND_DAYS',
          additionalDays,
          previousExpiresAt: currentExpiry,
          newExpiresAt: newExpiry,
          reason,
          actorUserId: adminUserId!,
        },
      });

      if ((tx as any).rentalAuditLog) {
        await (tx as any).rentalAuditLog.create({
          data: {
            actorType: adminUser?.role
              ? (['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'].includes(adminUser.role) ? 'ADMIN' : 'STAFF')
              : 'ADMIN',
            actorUserId: adminUserId,
            action: 'ADJUST_RENTAL_DURATION',
            targetType: 'RENTAL',
            targetId: rentalId,
            beforeState: r.status,
            afterState: newStatus,
            reason,
            metadata: {
              additionalDays,
              previousExpiry: currentExpiry,
              newExpiry,
            },
          },
        });
      }

      return {
        rentalId: rentalId.toString(),
        previousExpiresAt: currentExpiry,
        newExpiresAt: newExpiry,
        additionalDays,
        reason,
      };
    });
  }

  async assignFulfillmentAndDevicesAdminTx(
    rentalId: bigint,
    fulfillmentStoreId: bigint,
    buttonIds: bigint[],
    actor?: any,
  ) {
    return runWithTransactionRetry(async () => {
      return this.prisma.$transaction(async (tx) => {
        // 1. Lock rental row with SELECT FOR UPDATE
        const [lockedRental] = await tx.$queryRaw<Array<{
          rental_id: bigint;
          rental_code: string;
          status: string;
          button_quantity: number;
          fulfillment_store_id: bigint | null;
        }>>`
          SELECT rental_id, rental_code, status, button_quantity, fulfillment_store_id
          FROM button_rentals
          WHERE rental_id = ${rentalId}
          FOR UPDATE
        `;

        if (!lockedRental) {
          throw new NotFoundException('Không tìm thấy hợp đồng thuê');
        }

        if (lockedRental.status !== 'PENDING_HANDOVER') {
          throw new BadRequestException('Hợp đồng phải ở trạng thái PENDING_HANDOVER để gán cửa hàng và thiết bị');
        }

        // 2. Lock store
        const [store] = await tx.$queryRaw<Array<{ store_id: bigint; status: string }>>`
          SELECT store_id, status FROM store WHERE store_id = ${fulfillmentStoreId}
        `;
        if (!store || store.status !== 'ACTIVE') {
          throw new BadRequestException('Cửa hàng xử lý đơn không tồn tại hoặc không hoạt động');
        }

        // 3. Verify quantity
        const requiredCount = lockedRental.button_quantity || 1;
        if (buttonIds.length !== requiredCount) {
          throw new BadRequestException(
            `Số lượng nút bấm (${buttonIds.length}) không khớp với số lượng yêu cầu của gói thuê (${requiredCount})`
          );
        }

        // 4. Lock and verify each button
        for (const btnId of buttonIds) {
          const [btn] = await tx.$queryRaw<Array<{
            button_id: bigint;
            custody_store_id: bigint | null;
            inventory_state: string;
            rental_id: bigint | null;
          }>>`
            SELECT button_id, custody_store_id, inventory_state, rental_id
            FROM iot_button
            WHERE button_id = ${btnId}
            FOR UPDATE
          `;

          if (!btn) {
            throw new NotFoundException(`Không tìm thấy nút bấm #${btnId}`);
          }

          if (btn.custody_store_id?.toString() !== fulfillmentStoreId.toString()) {
            throw new BadRequestException(
              `Nút bấm #${btnId} không thuộc quyền lưu kho (custody) của Store #${fulfillmentStoreId}`
            );
          }

          if (btn.inventory_state !== 'ALLOCATED_TO_STORE') {
            throw new BadRequestException(
              `Nút bấm #${btnId} đang ở trạng thái kho '${btn.inventory_state}', không thể gán cho hợp đồng`
            );
          }

          if (btn.rental_id && btn.rental_id.toString() !== rentalId.toString()) {
            throw new BadRequestException(`Nút bấm #${btnId} đã được gán cho hợp đồng thuê khác`);
          }
        }

        // 5. Update rental fulfillmentStoreId
        await tx.$executeRaw`
          UPDATE button_rentals
          SET fulfillment_store_id = ${fulfillmentStoreId}, updated_at = NOW()
          WHERE rental_id = ${rentalId}
        `;

        // 6. Update buttons and record device movements
        const actorUserId = actor?.userId ? BigInt(actor.userId) : null;
        for (const btnId of buttonIds) {
          await tx.$executeRaw`
            UPDATE iot_button
            SET rental_id = ${rentalId}, inventory_state = 'ASSIGNED_TO_RENTAL', updated_at = NOW()
            WHERE button_id = ${btnId}
          `;

          await tx.deviceMovement.create({
            data: {
              buttonId: btnId,
              sourceType: 'STORE',
              sourceStoreId: fulfillmentStoreId,
              destType: 'RENTAL',
              destStoreId: fulfillmentStoreId,
              rentalId,
              actorUserId,
              reason: 'ASSIGN_TO_RENTAL',
            },
          });
        }

        // 7. Audit Log
        if ((tx as any).rentalAuditLog) {
          await (tx as any).rentalAuditLog.create({
            data: {
              actorType: actor?.role ? (['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'].includes(actor.role) ? 'ADMIN' : 'STAFF') : 'ADMIN',
              actorUserId,
              action: 'ASSIGN_FULFILLMENT_AND_DEVICES',
              targetType: 'RENTAL',
              targetId: rentalId,
              beforeState: lockedRental.status,
              afterState: lockedRental.status,
              correlationId: lockedRental.rental_code,
              metadata: {
                fulfillmentStoreId: fulfillmentStoreId.toString(),
                buttonIds: buttonIds.map((b) => b.toString()),
              },
            },
          });
        }

        return this.prisma.buttonRental.findUnique({
          where: { rentalId },
          include: {
            package: true,
            buttons: true,
            customer: {
              include: {
                user: {
                  select: {
                    userId: true,
                    email: true,
                    fullName: true,
                    phone: true,
                    avatarUrl: true,
                    status: true,
                  },
                },
              },
            },
          },
        });
      });
    });
  }

  async cancelRentalBeforeHandoverTx(
    rentalId: bigint,
    actor: { userId?: bigint | null; customerProfileId?: bigint | null; isAdmin: boolean },
    reason?: string,
  ) {
    return runWithTransactionRetry(async () => {
      return this.prisma.$transaction(async (tx) => {
        // Canonical lock order: iot_button (ASC) -> button_rentals -> rental_deposits
        const lockedButtons = await tx.$queryRawUnsafe<any[]>(
          `SELECT * FROM iot_button WHERE rental_id = $1 ORDER BY button_id ASC FOR UPDATE`,
          rentalId,
        );
        const lockedRentals = await tx.$queryRawUnsafe<any[]>(
          `SELECT * FROM button_rentals WHERE rental_id = $1 FOR UPDATE`,
          rentalId,
        );
        if (!lockedRentals || lockedRentals.length === 0) {
          throw new NotFoundException('Hợp đồng thuê không tồn tại');
        }
        const rental = lockedRentals[0];

        if (!actor.isAdmin) {
          const profile = await tx.customerProfile.findUnique({
            where: { customerId: BigInt(rental.customer_id) },
            select: { customerId: true, userId: true },
          });
          const matchByProfile =
            actor.customerProfileId != null &&
            BigInt(rental.customer_id) === BigInt(actor.customerProfileId);
          const matchByUser =
            actor.userId != null &&
            profile?.userId != null &&
            BigInt(profile.userId) === BigInt(actor.userId);
          if (!matchByProfile && !matchByUser) {
            throw new ForbiddenException('Bạn không có quyền hủy hợp đồng thuê này');
          }
        }

        const lockedDeposits = await tx.$queryRawUnsafe<any[]>(
          `SELECT * FROM rental_deposits WHERE rental_id = $1 FOR UPDATE`,
          rentalId,
        );
        const depositLedger = lockedDeposits?.[0] || null;

        if (rental.status === 'CANCELLED') {
          const existingRental = await tx.buttonRental.findUnique({
            where: { rentalId },
            include: {
              package: true,
              buttons: true,
              customer: { include: { user: true } },
              fulfillmentStore: { select: { storeId: true, name: true, ownerUserId: true } },
              payments: { orderBy: { createdAt: 'desc' } },
              deposit: true,
              returns: { orderBy: { createdAt: 'desc' } },
              refunds: { include: { bankAccount: true }, orderBy: { createdAt: 'desc' } },
            },
          });
          return {
            alreadyCancelled: true,
            rental: existingRental,
            depositRefund: existingRental?.refunds?.[0] || null,
            cancelledLinkIds: [] as string[],
          };
        }

        if (!['PENDING_PAYMENT', 'PENDING_HANDOVER'].includes(rental.status)) {
          throw new BadRequestException(
            `Chỉ có thể hủy hợp đồng khi đang chờ thanh toán hoặc chờ bàn giao thiết bị (trạng thái hiện tại: ${rental.status}). Nếu đã nhận nút, vui lòng dùng quy trình trả nút.`,
          );
        }

        const handedOverBtn = (lockedButtons || []).find((b: any) =>
          ['IN_CUSTOMER_CUSTODY', 'RETURN_IN_TRANSIT'].includes(b.inventory_state),
        );
        if (handedOverBtn) {
          throw new BadRequestException(
            'Thiết bị của hợp đồng đã được bàn giao cho khách hàng, không thể hủy theo luồng trước bàn giao',
          );
        }

        // Release any assigned devices back to store custody
        const actorUserId = actor.userId ? BigInt(actor.userId) : null;
        for (const btn of lockedButtons || []) {
          const targetStoreId = btn.custody_store_id || rental.fulfillment_store_id || btn.store_id || null;
          await tx.ioTButton.update({
            where: { buttonId: BigInt(btn.button_id) },
            data: {
              customerId: null,
              rentalId: null,
              addressId: null,
              ...(targetStoreId ? { custodyStoreId: BigInt(targetStoreId) } : {}),
              inventoryState: 'ALLOCATED_TO_STORE',
              status: 'INACTIVE',
              canOrder: false,
            },
          });

          await tx.deviceMovement.create({
            data: {
              buttonId: BigInt(btn.button_id),
              sourceType: 'RENTAL',
              sourceStoreId: rental.fulfillment_store_id ? BigInt(rental.fulfillment_store_id) : null,
              destType: targetStoreId ? 'STORE' : 'PLATFORM',
              destStoreId: targetStoreId ? BigInt(targetStoreId) : null,
              rentalId,
              actorUserId,
              reason: reason?.trim() || 'Hủy hợp đồng thuê trước khi bàn giao thiết bị',
            },
          });
        }

        // Cancel pending billing charges & payment transactions, collecting PayOS link IDs
        const cancelledLinkIds: string[] = [];
        if ((tx as any).billingCharge?.findMany) {
          const pendingCharges = await (tx as any).billingCharge.findMany({
            where: { targetType: 'RENTAL', targetId: rentalId, status: 'PENDING' },
            select: { chargeId: true, paymentLinkId: true },
          });
          if (pendingCharges?.length) {
            await (tx as any).billingCharge.updateMany({
              where: { targetType: 'RENTAL', targetId: rentalId, status: 'PENDING' },
              data: { status: 'CANCELLED' },
            });
            for (const c of pendingCharges) {
              if (c.paymentLinkId) cancelledLinkIds.push(String(c.paymentLinkId));
            }
          }
        }
        const pendingRentalPayments = await tx.paymentTransaction.findMany({
          where: { rentalId, status: 'PENDING' },
          select: { paymentTransactionId: true, paymentLinkId: true },
        });
        if (pendingRentalPayments?.length) {
          await tx.paymentTransaction.updateMany({
            where: { rentalId, status: 'PENDING' },
            data: { status: 'CANCELLED' },
          });
          for (const p of pendingRentalPayments) {
            if (p.paymentLinkId) cancelledLinkIds.push(String(p.paymentLinkId));
          }
        }

        await tx.buttonRental.update({
          where: { rentalId },
          data: { status: 'CANCELLED' },
        });

        let depositRefund: any = null;
        const heldAmount = Number(depositLedger?.held_amount || 0);
        let paidRentAmount = 0;
        if ((tx as any).billingCharge?.findMany) {
          const paidInitialCharges = await (tx as any).billingCharge.findMany({
            where: {
              targetType: 'RENTAL',
              targetId: rentalId,
              purpose: 'RENTAL_INITIAL',
              status: 'PAID',
            },
            include: { lines: true },
          });
          for (const ch of paidInitialCharges || []) {
            for (const line of ch.lines || []) {
              if (line.lineType === 'RENT') {
                paidRentAmount += Number(line.amount || 0);
              }
            }
          }
        }
        const totalRefundAmount = heldAmount + paidRentAmount;
        if (totalRefundAmount > 0) {
          const existingRefund = await tx.depositRefund.findFirst({
            where: {
              rentalId,
              status: { in: ['PENDING_APPROVAL', 'PENDING_PAYOUT', 'REFUNDED'] },
            },
          });
          depositRefund =
            existingRefund ||
            (await tx.depositRefund.create({
              data: {
                refundCode: `DRF-CANCEL-${rentalId.toString()}-${Date.now()}`,
                rentalId,
                customerId: BigInt(rental.customer_id),
                amount: totalRefundAmount,
                deductionAmount: 0,
                status: 'PENDING_APPROVAL',
              },
            }));
        }

        if ((tx as any).rentalAuditLog) {
          await (tx as any).rentalAuditLog.create({
            data: {
              actorType: actor.isAdmin ? 'ADMIN' : 'CUSTOMER',
              actorUserId,
              action: 'CANCEL_RENTAL_BEFORE_HANDOVER',
              targetType: 'RENTAL',
              targetId: rentalId,
              beforeState: rental.status,
              afterState: 'CANCELLED',
              amount: heldAmount > 0 ? new Decimal(heldAmount) : new Decimal(0),
              correlationId: rental.rental_code,
              reason: reason?.trim() || 'Hủy hợp đồng thuê trước khi bàn giao thiết bị',
              metadata: {
                releasedButtonsCount: (lockedButtons || []).length,
                depositRefundId: depositRefund?.refundId ? depositRefund.refundId.toString() : null,
                heldAmount,
              },
            },
          });
        }

        const updatedRental = await tx.buttonRental.findUnique({
          where: { rentalId },
          include: {
            package: true,
            buttons: true,
            customer: { include: { user: true } },
            fulfillmentStore: { select: { storeId: true, name: true, ownerUserId: true } },
            payments: { orderBy: { createdAt: 'desc' } },
            deposit: true,
            returns: { orderBy: { createdAt: 'desc' } },
            refunds: { include: { bankAccount: true }, orderBy: { createdAt: 'desc' } },
          },
        });

        await tx.outboxEvent.create({
          data: {
            eventType: 'RENTAL_CANCELLED',
            payload: {
              eventId: `rental-cancelled-${rentalId.toString()}`,
              rentalId: rentalId.toString(),
              rentalCode: rental.rental_code,
              storeId: updatedRental?.fulfillmentStoreId ? updatedRental.fulfillmentStoreId.toString() : null,
              storeOwnerUserId: updatedRental?.fulfillmentStore?.ownerUserId
                ? updatedRental.fulfillmentStore.ownerUserId.toString()
                : null,
              customerUserId: updatedRental?.customer?.userId ? updatedRental.customer.userId.toString() : null,
              refundId: depositRefund?.refundId ? depositRefund.refundId.toString() : null,
              refundAmount: totalRefundAmount,
              refundStatus: depositRefund?.status ?? null,
              paymentMethod: rental.payment_method || 'PAYOS',
            },
            status: 'PENDING',
          },
        });

        return {
          alreadyCancelled: false,
          rental: updatedRental,
          depositRefund,
          cancelledLinkIds,
        };
      });
    });
  }

  async findInitialChargeByRentalId(rentalId: bigint) {
    return (this.prisma as any).billingCharge.findFirst({
      where: {
        targetType: 'RENTAL',
        targetId: rentalId,
        purpose: 'RENTAL_INITIAL',
      },
      include: {
        lines: true,
      },
    });
  }

  private async verifyStoreRentalActorAccessInTx(
    tx: any,
    storeId: bigint,
    actorUserId: bigint,
    options?: { allowSystemStaffRead?: boolean; actorRole?: string },
  ) {
    const users: any[] = await tx.$queryRawUnsafe(
      `SELECT user_id FROM users WHERE user_id = $1 AND status = 'ACTIVE' FOR SHARE`,
      actorUserId,
    );
    if (!users.length) {
      throw new ForbiddenException('Tài khoản nhân viên không hợp lệ hoặc đang bị khóa');
    }

    const stores: any[] = await tx.$queryRawUnsafe(
      `SELECT store_id, owner_user_id, status FROM store WHERE store_id = $1 AND status = 'ACTIVE' FOR SHARE`,
      storeId,
    );
    if (!stores.length) {
      throw new NotFoundException('Cửa hàng không tồn tại hoặc đang tạm dừng hoạt động');
    }

    if (BigInt(stores[0].owner_user_id) !== actorUserId) {
      const normalizedRole = String(options?.actorRole || '').toUpperCase();
      if (
        options?.allowSystemStaffRead &&
        ['SYSTEM_STAFF', 'ADMIN', 'SYSTEM_ADMIN', 'SUPER_ADMIN'].includes(normalizedRole)
      ) {
        const memberships: any[] = await tx.$queryRawUnsafe(
          `SELECT pm.membership_id, r.role_code
           FROM platform_memberships pm
           JOIN roles r ON r.role_id = pm.role_id
           WHERE pm.user_id = $1 AND pm.status = 'ACTIVE'
             AND r.role_code IN ('SYSTEM_STAFF', 'ADMIN', 'SYSTEM_ADMIN', 'SUPER_ADMIN')
           LIMIT 1`,
          actorUserId,
        );
        if (memberships.length > 0) {
          return {
            actorRole: memberships[0].role_code || normalizedRole,
            ownerUserId: BigInt(stores[0].owner_user_id),
          };
        }
      }
      throw new ForbiddenException('Chỉ chủ cửa hàng (STORE_OWNER) mới có quyền thao tác hợp đồng thuê nút của cửa hàng này');
    }

    return { actorRole: 'STORE_OWNER', ownerUserId: BigInt(stores[0].owner_user_id) };
  }

  async verifyStoreRentalActorAccess(
    storeId: bigint,
    actorUserId: bigint,
    options?: { allowSystemStaffRead?: boolean; actorRole?: string },
  ) {
    return this.verifyStoreRentalActorAccessInTx(this.prisma, storeId, actorUserId, options);
  }

  private buildEligibleRentalUserWhere(excludeStoreId?: bigint) {
    const superAdminEmails = (process.env.SUPER_ADMIN_EMAILS || 'admin@smartorder.local')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);

    const notConditions: any[] = [
      { email: { endsWith: '.local', mode: 'insensitive' } },
      { email: { endsWith: '@example.com', mode: 'insensitive' } },
      { username: 'admin' },
      ...superAdminEmails.map((e) => ({ email: { equals: e, mode: 'insensitive' } })),
    ];

    const where: any = {
      status: 'ACTIVE',
      NOT: notConditions,
      platformMemberships: {
        none: {
          status: 'ACTIVE',
          role: { roleCode: { in: [...ACTIVE_PLATFORM_ROLES] } },
        },
      },
      storeStaffs: {
        none: {
          status: 'ACTIVE',
          role: { roleCode: { in: [...ACTIVE_PLATFORM_ROLES] } },
        },
      },
    };

    if (excludeStoreId != null) {
      where.ownedStores = {
        none: { storeId: excludeStoreId },
      };
    }

    return where;
  }

  async findCustomerProfileIdByUserId(userId: bigint): Promise<bigint | null> {
    const profile = await this.prisma.customerProfile.findUnique({
      where: { userId },
      select: { customerId: true },
    });
    return profile?.customerId ?? null;
  }

  async resolveStoreRentalAccount(input: {
    storeId?: bigint;
    customerId?: bigint;
    customerPhone?: string;
    customerEmail?: string;
  }) {
    const email = input.customerEmail?.trim();
    const phone = input.customerPhone?.trim();
    const customerId = input.customerId;

    if (customerId == null && !phone && !email) {
      throw new BadRequestException('Vui lòng cung cấp mã khách hàng, số điện thoại hoặc email khách hàng');
    }

    const eligibleWhere = this.buildEligibleRentalUserWhere();
    const rentalUserInclude = {
      ownedStores: { select: { storeId: true } },
      customerProfile: {
        include: {
          addresses: {
            orderBy: [{ isDefault: 'desc' as const }, { updatedAt: 'desc' as const }],
            take: 1,
          },
        },
      },
    };

    let resolvedUser: any = null;

    if (customerId != null) {
      resolvedUser = await this.prisma.user.findFirst({
        where: {
          ...eligibleWhere,
          customerProfile: { is: { customerId } },
        },
        include: rentalUserInclude,
      });
      if (resolvedUser && email && resolvedUser.email?.toLowerCase() !== email.toLowerCase()) {
        throw new BadRequestException('Mã khách hàng và email khách hàng không khớp cùng một tài khoản');
      }
    } else if (email) {
      resolvedUser = await this.prisma.user.findFirst({
        where: {
          ...eligibleWhere,
          email: { equals: email, mode: 'insensitive' },
        },
        include: rentalUserInclude,
      });
    } else if (phone) {
      const phoneVariants = buildVietnamesePhoneVariants(phone);
      resolvedUser = await this.prisma.user.findFirst({
        where: {
          ...eligibleWhere,
          phone: { in: phoneVariants },
        },
        include: rentalUserInclude,
      });
      if (!resolvedUser) {
        resolvedUser = await this.prisma.user.findFirst({
          where: {
            ...eligibleWhere,
            customerProfile: { is: { phone: { in: phoneVariants } } },
          },
          include: rentalUserInclude,
        });
      }
    }

    if (!resolvedUser) {
      throw new NotFoundException({
        success: false,
        message: 'Khách hàng chưa có tài khoản hoạt động trên hệ thống. Vui lòng hướng dẫn khách đăng ký tài khoản trước khi thuê nút.',
        errorCode: 'CUSTOMER_ACCOUNT_REQUIRED',
      });
    }

    if (
      input.storeId != null &&
      resolvedUser.ownedStores?.some((store: any) => BigInt(store.storeId) === input.storeId)
    ) {
      throw new BadRequestException('Không thể tạo hợp đồng thuê nút cho chính chủ sở hữu của cửa hàng này');
    }

    const existingProfile = resolvedUser.customerProfile || null;
    if (input.storeId != null && existingProfile?.customerId != null) {
      const storeCustomer = await this.prisma.storeCustomer.findUnique({
        where: {
          uq_store_customer: {
            storeId: input.storeId,
            customerId: existingProfile.customerId,
          },
        },
        select: { status: true },
      });
      if (storeCustomer?.status === 'BLOCKED') {
        throw new ForbiddenException('Khách hàng đã bị cửa hàng chặn giao dịch');
      }
    }

    const defaultAddress = formatCustomerAddressText(existingProfile?.addresses?.[0]);
    return {
      user: resolvedUser,
      customerProfile: existingProfile,
      defaultAddress,
    };
  }

  async ensureStoreRentalCustomerProfile(input: {
    storeId: bigint;
    customerId?: bigint;
    customerPhone?: string;
    customerEmail?: string;
  }) {
    const resolved = await this.resolveStoreRentalAccount(input);
    if (resolved.customerProfile) {
      return {
        ...resolved.customerProfile,
        user: resolved.user,
      };
    }

    const createdProfile = await this.prisma.customerProfile.upsert({
      where: { userId: resolved.user.userId },
      update: {},
      create: {
        userId: resolved.user.userId,
        phone: resolved.user.phone || null,
      },
      include: { user: true },
    });
    JwtStrategy.invalidateUserCache(resolved.user.userId);
    return createdProfile;
  }

  async findCustomerProfileByPhoneOrEmail(customerPhone?: string, customerEmail?: string) {
    try {
      const resolved = await this.resolveStoreRentalAccount({
        customerPhone,
        customerEmail,
      });
      if (resolved.customerProfile) {
        return {
          ...resolved.customerProfile,
          user: resolved.user,
        };
      }
      const createdProfile = await this.prisma.customerProfile.upsert({
        where: { userId: resolved.user.userId },
        update: {},
        create: {
          userId: resolved.user.userId,
          phone: resolved.user.phone || null,
        },
        include: { user: true },
      });
      JwtStrategy.invalidateUserCache(resolved.user.userId);
      return createdProfile;
    } catch (err) {
      if (err instanceof NotFoundException) {
        return null;
      }
      throw err;
    }
  }

  async searchActiveCustomerProfiles(options?: {
    search?: string;
    page?: number;
    pageSize?: number;
    storeId?: bigint;
  }) {
    const page = Math.max(1, Number(options?.page) || 1);
    const pageSize = Math.min(20, Math.max(1, Number(options?.pageSize) || 5));
    const skip = (page - 1) * pageSize;
    const trimmed = String(options?.search || '').trim();

    const where: any = this.buildEligibleRentalUserWhere(options?.storeId);
    if (trimmed) {
      const phoneVariants = buildVietnamesePhoneVariants(trimmed);
      where.OR = [
        { fullName: { contains: trimmed, mode: 'insensitive' } },
        { email: { contains: trimmed, mode: 'insensitive' } },
        { phone: { contains: trimmed, mode: 'insensitive' } },
        { customerProfile: { is: { phone: { contains: trimmed, mode: 'insensitive' } } } },
        ...(phoneVariants.length > 0
          ? [
              { phone: { in: phoneVariants } },
              { customerProfile: { is: { phone: { in: phoneVariants } } } },
            ]
          : []),
      ];
    }

    const [users, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: {
          userId: true,
          fullName: true,
          email: true,
          phone: true,
          status: true,
          customerProfile: {
            select: {
              customerId: true,
              phone: true,
              addresses: {
                orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }],
                take: 1,
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: pageSize,
      }),
      this.prisma.user.count({ where }),
    ]);

    const items = users.map((u: any) => ({
      userId: u.userId,
      customerId: u.customerProfile?.customerId ?? null,
      phone: u.customerProfile?.phone || u.phone || null,
      defaultAddress: formatCustomerAddressText(u.customerProfile?.addresses?.[0]),
      user: {
        userId: u.userId,
        fullName: u.fullName,
        email: u.email,
        phone: u.phone,
        status: u.status,
      },
    }));

    return { items, total, page, pageSize };
  }

  async getStoreWalletBalance(storeId: bigint): Promise<number> {
    const wallet = await this.prisma.storeWallet.findUnique({
      where: { storeId },
      select: { balance: true },
    });
    return Number(wallet?.balance || 0);
  }

  async collectCounterCashForStoreRentalTx(storeId: bigint, rentalId: bigint, actorUserId: bigint) {
    return runWithTransactionRetry(async () => {
      return this.prisma.$transaction(async (tx) => {
        const { actorRole } = await this.verifyStoreRentalActorAccessInTx(tx, storeId, actorUserId);

        let wallets = await tx.$queryRawUnsafe<any[]>(
          `SELECT * FROM store_wallets WHERE store_id = $1 FOR UPDATE`,
          storeId,
        );
        if (!wallets.length) {
          await tx.$executeRawUnsafe(
            `INSERT INTO store_wallets (store_id, balance, frozen_balance, created_at, updated_at)
             VALUES ($1, 0, 0, NOW(), NOW())
             ON CONFLICT (store_id) DO NOTHING`,
            storeId,
          );
          wallets = await tx.$queryRawUnsafe<any[]>(
            `SELECT * FROM store_wallets WHERE store_id = $1 FOR UPDATE`,
            storeId,
          );
        }
        const wallet = wallets[0];

        const charges = await tx.$queryRawUnsafe<any[]>(
          `SELECT * FROM billing_charges
           WHERE target_type = 'RENTAL' AND target_id = $1 AND purpose = 'RENTAL_INITIAL'
           FOR UPDATE`,
          rentalId,
        );
        const charge = charges[0];
        if (!charge) {
          throw new NotFoundException('Không tìm thấy khoản thu cọc ban đầu của hợp đồng');
        }
        if (charge.status === 'PAID') {
          const existingRental = await tx.buttonRental.findUnique({
            where: { rentalId },
            include: {
              package: true,
              buttons: true,
              customer: { include: { user: true } },
              fulfillmentStore: { select: { storeId: true, name: true, code: true, phone: true, address: true, ownerUserId: true } },
              deposit: true,
            },
          });
          return { rental: existingRental, receipt: null, amount: Number(charge.total_amount), idempotent: true };
        }
        if (charge.status !== 'PENDING') {
          throw new BadRequestException('Khoản thu của hợp đồng không ở trạng thái chờ thanh toán');
        }

        const rentals = await tx.$queryRawUnsafe<any[]>(
          `SELECT * FROM button_rentals WHERE rental_id = $1 FOR UPDATE`,
          rentalId,
        );
        const rental = rentals[0];
        if (!rental || rental.status !== 'PENDING_PAYMENT') {
          throw new BadRequestException('Hợp đồng không ở trạng thái chờ thanh toán');
        }

        const amount = new Decimal(charge.total_amount);
        if (!amount.isInteger() || amount.lte(0) || new Decimal(wallet.balance).lt(amount)) {
          throw new BadRequestException('Số dư khả dụng ví cửa hàng không đủ để cấn trừ tiền cọc thu tại quầy');
        }

        const debit = await tx.storeWallet.updateMany({
          where: { walletId: wallet.wallet_id, balance: { gte: amount as any } },
          data: { balance: { decrement: amount as any } },
        });
        if (debit.count !== 1) {
          throw new BadRequestException('Số dư khả dụng ví cửa hàng đã thay đổi, vui lòng thử lại');
        }

        const balanceBefore = new Decimal(wallet.balance);
        const balanceAfter = balanceBefore.minus(amount);
        const ledger = await tx.walletTransaction.create({
          data: {
            walletId: wallet.wallet_id,
            type: 'RENTAL_CASH_COLLECTION_OFFSET',
            referenceId: String(charge.charge_id),
            amount: amount.negated() as any,
            balanceBefore: balanceBefore as any,
            balanceAfter: balanceAfter as any,
            description: 'Store counter rental cash collection offset',
          },
        });

        const clock = await tx.$queryRawUnsafe<any[]>(`SELECT clock_timestamp() AS now`);
        const now = clock?.[0]?.now || new Date();
        const tokenHash = createHash('sha256').update(randomBytes(32)).digest('hex');
        const voucher = await tx.storeCashVoucher.create({
          data: {
            tokenHash,
            customerId: BigInt(rental.customer_id),
            rentalId,
            chargeId: BigInt(charge.charge_id),
            targetType: 'RENTAL',
            collectingStoreId: storeId,
            amount: amount as any,
            status: 'CONSUMED',
            expiresAt: new Date(Date.now() + 3600_000),
            consumedAt: now,
          },
        });

        await settleInitialRentalInTx(tx, charge, 'STORE_CASH_OFFSET', {
          userId: actorUserId,
          role: actorRole,
        });

        const requestHash = createHash('sha256')
          .update(JSON.stringify({ mode: 'STORE_COUNTER', storeId: String(storeId), rentalId: String(rentalId), chargeId: String(charge.charge_id) }))
          .digest('hex');

        const receipt = await tx.storeCashReceipt.create({
          data: {
            chargeId: BigInt(charge.charge_id),
            voucherId: voucher.id,
            collectingStoreId: storeId,
            amount: amount as any,
            walletTransactionId: ledger.transactionId,
            collectedByUserId: actorUserId,
            requestHash,
          },
        });

        const updatedRental = await tx.buttonRental.findUnique({
          where: { rentalId },
          include: {
            package: true,
            buttons: true,
            customer: { include: { user: true } },
            fulfillmentStore: { select: { storeId: true, name: true, code: true, phone: true, address: true, ownerUserId: true } },
            deposit: true,
          },
        });

        return { rental: updatedRental, receipt, amount: Number(amount), idempotent: false };
      }, { timeout: 15000 });
    }, { operationName: 'StoreCounterCashRental' });
  }

  async handoverAndActivateStoreRentalTx(
    storeId: bigint,
    rentalId: bigint,
    buttonIds: bigint[],
    actorUserId: bigint,
  ) {
    const uniqueIds = Array.from(new Set(buttonIds.map((id) => id.toString()))).map((s) => BigInt(s));
    if (uniqueIds.length !== buttonIds.length) {
      throw new BadRequestException('Danh sách nút bấm không được chứa ID trùng lặp');
    }

    return runWithTransactionRetry(async () => {
      return this.prisma.$transaction(async (tx) => {
        const { actorRole } = await this.verifyStoreRentalActorAccessInTx(tx, storeId, actorUserId);

        const sortedIds = [...uniqueIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const lockedButtons = sortedIds.length
          ? await tx.$queryRawUnsafe<any[]>(
            `SELECT * FROM iot_button WHERE button_id = ANY($1::bigint[]) ORDER BY button_id ASC FOR UPDATE`,
            sortedIds,
          )
          : [];

        const lockedRentals = await tx.$queryRawUnsafe<any[]>(
          `SELECT * FROM button_rentals WHERE rental_id = $1 FOR UPDATE`,
          rentalId,
        );
        if (!lockedRentals.length) {
          throw new NotFoundException('Không tìm thấy hợp đồng thuê nút');
        }
        const rental = lockedRentals[0];

        if (!rental.fulfillment_store_id || BigInt(rental.fulfillment_store_id) !== storeId) {
          throw new ForbiddenException('Hợp đồng thuê nút không thuộc quyền xử lý của cửa hàng này');
        }

        if (rental.status !== 'PENDING_HANDOVER') {
          throw new BadRequestException(
            `Chỉ có thể gắn nút và kích hoạt hợp đồng đã thanh toán cọc (trạng thái hiện tại: ${rental.status})`,
          );
        }

        const requiredCount = rental.button_quantity || 1;
        if (sortedIds.length !== requiredCount) {
          throw new BadRequestException(
            `Số lượng nút bấm (${sortedIds.length}) không khớp với số lượng yêu cầu của hợp đồng (${requiredCount})`,
          );
        }

        if (lockedButtons.length !== sortedIds.length) {
          throw new NotFoundException('Một hoặc nhiều nút bấm không tồn tại');
        }

        for (const btn of lockedButtons) {
          if (!btn.custody_store_id || BigInt(btn.custody_store_id) !== storeId) {
            throw new BadRequestException(
              `Nút bấm #${btn.button_id} không thuộc kho lưu giữ của cửa hàng #${storeId}`,
            );
          }
          if (!['ALLOCATED_TO_STORE', 'ASSIGNED_TO_RENTAL'].includes(btn.inventory_state)) {
            throw new BadRequestException(
              `Nút bấm #${btn.button_id} đang ở trạng thái '${btn.inventory_state}', không khả dụng để gắn`,
            );
          }
          if (btn.rental_id && BigInt(btn.rental_id) !== rentalId) {
            throw new BadRequestException(`Nút bấm #${btn.button_id} đã được gắn cho hợp đồng khác`);
          }
          if (btn.customer_id && BigInt(btn.customer_id) !== BigInt(rental.customer_id)) {
            throw new BadRequestException(`Nút bấm #${btn.button_id} đang gắn với khách hàng khác`);
          }
        }

        for (const btn of lockedButtons) {
          await tx.ioTButton.update({
            where: { buttonId: BigInt(btn.button_id) },
            data: {
              rentalId,
              inventoryState: 'ASSIGNED_TO_RENTAL',
              canOrder: false,
            },
          });
          btn.rental_id = rentalId;
          btn.inventory_state = 'ASSIGNED_TO_RENTAL';
        }

        await handoverRentalButtonsInTx(
          tx,
          rentalId,
          { userId: actorUserId, role: actorRole },
          new Date(),
          { buttons: lockedButtons, rental },
        );

        const updatedRental = await tx.buttonRental.findUnique({
          where: { rentalId },
          include: {
            package: true,
            buttons: true,
            customer: { include: { user: true } },
            fulfillmentStore: { select: { storeId: true, name: true, code: true, phone: true, address: true, ownerUserId: true } },
            deposit: true,
          },
        });

        return updatedRental;
      }, { timeout: 15000 });
    }, { operationName: 'StoreHandoverActivateRental' });
  }

  async refundStoreDepositTx(
    storeId: bigint,
    rentalId: bigint,
    actorUserId: bigint,
    note?: string,
  ) {
    return runWithTransactionRetry(async () => {
      return this.prisma.$transaction(async (tx) => {
        const { actorRole } = await this.verifyStoreRentalActorAccessInTx(tx, storeId, actorUserId);
        if (!['STORE_OWNER', 'STORE_MANAGER'].includes(actorRole)) {
          throw new ForbiddenException('Chỉ chủ cửa hàng hoặc quản lý cửa hàng mới được phép hoàn cọc');
        }

        const lockedRentals: any[] = await tx.$queryRawUnsafe(
          `SELECT * FROM button_rentals WHERE rental_id = $1 FOR UPDATE`,
          rentalId,
        );
        if (!lockedRentals.length) {
          throw new NotFoundException('Không tìm thấy hợp đồng thuê nút');
        }
        const rental = lockedRentals[0];

        if (!rental.fulfillment_store_id || BigInt(rental.fulfillment_store_id) !== storeId) {
          throw new ForbiddenException('Hợp đồng thuê nút không thuộc cửa hàng này');
        }

        if (!['CANCELLED', 'RETURN_REQUESTED', 'TERMINATED'].includes(rental.status)) {
          throw new BadRequestException(
            `Chỉ có thể hoàn cọc khi hợp đồng đã hủy hoặc đang trả/kết thúc (trạng thái hiện tại: ${rental.status})`,
          );
        }

        const existingRefunds: any[] = await tx.$queryRawUnsafe(
          `SELECT * FROM deposit_refunds WHERE rental_id = $1 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
          rentalId,
        );
        const existingRefund = existingRefunds[0] || null;
        if (existingRefund?.status === 'REFUNDED') {
          return {
            alreadyProcessed: true,
            rentalId: rentalId.toString(),
            rentalCode: rental.rental_code,
            customerId: rental.customer_id?.toString(),
            refundId: existingRefund.refund_id.toString(),
            status: 'REFUNDED',
            refundStatus: 'REFUNDED',
            paymentStatus: 'REFUNDED',
            amount: Number(existingRefund.amount || 0),
          };
        }
        if (existingRefund?.status === 'PENDING_PAYOUT') {
          return {
            alreadyProcessed: true,
            rentalId: rentalId.toString(),
            rentalCode: rental.rental_code,
            customerId: rental.customer_id?.toString(),
            refundId: existingRefund.refund_id.toString(),
            status: 'PENDING_PAYOUT',
            refundStatus: 'REFUND_PENDING',
            paymentStatus: 'REFUND_PENDING',
            amount: Number(existingRefund.amount || 0),
            payoutError: existingRefund.payout_error || null,
          };
        }

        const ledgers: any[] = await tx.$queryRawUnsafe(
          `SELECT * FROM rental_deposits WHERE rental_id = $1 FOR UPDATE`,
          rentalId,
        );
        const ledger = ledgers[0] || null;
        const heldAmount = Number(ledger?.held_amount || 0);
        const reservedAmount = Number(ledger?.refund_reserved_amount || 0);
        const refundAmount = existingRefund
          ? Number(existingRefund.amount || 0)
          : heldAmount + reservedAmount;

        if (!ledger || Number(ledger.collected_amount || 0) <= 0 || refundAmount <= 0) {
          throw new BadRequestException('Hợp đồng chưa thu tiền cọc hoặc không còn số dư cọc để hoàn');
        }

        let refundId = existingRefund ? BigInt(existingRefund.refund_id) : null;
        let refundCode = existingRefund?.refund_code || `DRF-STORE-${rentalId.toString()}-${Date.now()}`;
        if (!refundId) {
          const createdRefund = await tx.depositRefund.create({
            data: {
              refundCode,
              rentalId,
              customerId: BigInt(rental.customer_id),
              amount: refundAmount,
              deductionAmount: 0,
              status: 'PENDING_APPROVAL',
            },
          });
          refundId = createdRefund.refundId;
        }

        const isCashStore = rental.payment_method === 'CASH_STORE';
        if (isCashStore) {
          await tx.$executeRawUnsafe(
            `UPDATE rental_deposits
             SET held_amount = 0,
                 refund_reserved_amount = 0,
                 refunded_amount = COALESCE(refunded_amount, 0) + $1,
                 updated_at = NOW()
             WHERE rental_id = $2`,
            refundAmount,
            rentalId,
          );
          await tx.$executeRawUnsafe(
            `UPDATE deposit_refunds
             SET status = 'REFUNDED',
                 approved_by_user_id = $1,
                 refunded_at = NOW(),
                 updated_at = NOW()
             WHERE refund_id = $2`,
            actorUserId,
            refundId,
          );
          if ((tx as any).rentalAuditLog) {
            await (tx as any).rentalAuditLog.create({
              data: {
                actorType: 'STAFF',
                actorUserId,
                action: 'STORE_COUNTER_DEPOSIT_REFUND',
                targetType: 'DEPOSIT_REFUND',
                targetId: refundId,
                beforeState: existingRefund?.status || 'PENDING_APPROVAL',
                afterState: 'REFUNDED',
                amount: new Decimal(refundAmount),
                correlationId: refundCode,
                metadata: { storeId: storeId.toString(), rentalId: rentalId.toString(), paymentMethod: 'CASH_STORE' },
              },
            });
          }

          return {
            alreadyProcessed: false,
            rentalId: rentalId.toString(),
            rentalCode: rental.rental_code,
            customerId: rental.customer_id?.toString(),
            refundId: refundId.toString(),
            status: 'REFUNDED',
            refundStatus: 'REFUNDED',
            paymentStatus: 'REFUNDED',
            amount: refundAmount,
          };
        }

        // PAYOS path: dùng trực tiếp STK nguồn PayOS trên billing_payment_receipts nếu đủ chứng từ, hoặc fallback STK khách đã lưu
        const target = await this.resolveRentalRefundTargetInTx(
          tx,
          rentalId,
          BigInt(rental.customer_id),
          existingRefund?.bank_account_id ? BigInt(existingRefund.bank_account_id) : null,
        );

        if (heldAmount > 0) {
          await tx.$executeRawUnsafe(
            `UPDATE rental_deposits
             SET held_amount = GREATEST(0, held_amount - $1),
                 refund_reserved_amount = COALESCE(refund_reserved_amount, 0) + $1,
                 updated_at = NOW()
             WHERE rental_id = $2`,
            heldAmount,
            rentalId,
          );
        }

        await tx.$executeRawUnsafe(
          `UPDATE deposit_refunds
           SET status = 'PENDING_PAYOUT',
               approved_by_user_id = $1,
               bank_account_id = $2,
               recipient_bin = $3,
               recipient_account_number_encrypted = $4,
               recipient_account_number_hash = $5,
               recipient_account_holder_name = $6,
               recipient_account_number_masked = $7,
               payout_error = NULL,
               updated_at = NOW()
           WHERE refund_id = $8`,
          actorUserId,
          target.bankAccountId,
          target.bankBin,
          target.accountNumberEncrypted,
          target.accountNumberHash,
          target.accountName,
          target.accountNumberMasked,
          refundId,
        );

        await tx.outboxEvent.create({
          data: {
            eventType: 'DEPOSIT_REFUND_APPROVED',
            payload: {
              refundId: refundId.toString(),
              rentalId: rentalId.toString(),
              customerId: rental.customer_id.toString(),
              amount: refundAmount,
              deductionAmount: 0,
            },
            status: 'PENDING',
          },
        });

        if ((tx as any).rentalAuditLog) {
          await (tx as any).rentalAuditLog.create({
            data: {
              actorType: 'STAFF',
              actorUserId,
              action: 'STORE_APPROVE_DEPOSIT_REFUND',
              targetType: 'DEPOSIT_REFUND',
              targetId: refundId,
              beforeState: existingRefund?.status || 'PENDING_APPROVAL',
              afterState: 'PENDING_PAYOUT',
              amount: new Decimal(refundAmount),
              correlationId: refundCode,
              metadata: { storeId: storeId.toString(), rentalId: rentalId.toString(), paymentMethod: 'PAYOS' },
            },
          });
        }

        return {
          alreadyProcessed: false,
          rentalId: rentalId.toString(),
          rentalCode: rental.rental_code,
          customerId: rental.customer_id?.toString(),
          refundId: refundId.toString(),
          status: 'PENDING_PAYOUT',
          refundStatus: 'REFUND_PENDING',
          paymentStatus: 'REFUND_PENDING',
          amount: refundAmount,
        };
      }, { timeout: 15000 });
    }, { operationName: 'StoreRefundDeposit' });
  }

  /**
   * Validates that all 5 immutable payout snapshot fields exist and pass decryption/hash integrity
   * without requiring legacy bank account verification status checks.
   */
  private buildValidatedRefundTargetSnapshot(raw: {
    bankAccountId: bigint | null;
    bankBin?: string | null;
    accountNumberEncrypted?: string | null;
    accountNumberHash?: string | null;
    accountName?: string | null;
    accountNumberMasked?: string | null;
  }) {
    const bankBin = typeof raw.bankBin === 'string' ? raw.bankBin.trim() : '';
    const accountNumberEncrypted = typeof raw.accountNumberEncrypted === 'string' ? raw.accountNumberEncrypted : '';
    const accountName = typeof raw.accountName === 'string' ? raw.accountName.trim() : '';

    if (!bankBin || !accountNumberEncrypted) {
      throw new BadRequestException({
        message: 'Thiếu mã BIN hoặc số tài khoản nhận hoàn tiền cọc',
        errorCode: 'REFUND_RECIPIENT_INCOMPLETE',
      });
    }

    let decryptedAcc = '';
    try {
      decryptedAcc = CryptoVaultUtil.decryptAccountNumber(accountNumberEncrypted).trim();
    } catch {
      decryptedAcc = '';
    }
    if (!/^\d{6,19}$/.test(decryptedAcc)) {
      throw new BadRequestException({
        message: 'Số tài khoản nhận hoàn tiền không giải mã được hoặc không hợp lệ',
        errorCode: 'REFUND_RECIPIENT_INCOMPLETE',
      });
    }

    const expectedHash = CryptoVaultUtil.computeDeterministicAccountHash(decryptedAcc);
    const legacyHash = CryptoVaultUtil.hashAccountNumber(decryptedAcc);
    const storedHash = typeof raw.accountNumberHash === 'string' ? raw.accountNumberHash.trim() : '';
    if (storedHash && storedHash !== expectedHash && storedHash !== legacyHash) {
      throw new BadRequestException({
        message: 'Mã hash kiểm tra số tài khoản nhận hoàn không khớp với dữ liệu mã hóa',
        errorCode: 'REFUND_RECIPIENT_HASH_MISMATCH',
      });
    }

    if (!accountName) {
      throw new BadRequestException({
        message: 'Thiếu tên chủ tài khoản nhận hoàn tiền. Vui lòng cập nhật tên chủ tài khoản trước khi chi.',
        errorCode: 'REFUND_RECIPIENT_HOLDER_NAME_REQUIRED',
      });
    }

    const accountNumberMasked =
      (typeof raw.accountNumberMasked === 'string' ? raw.accountNumberMasked.trim() : '') ||
      CryptoVaultUtil.maskAccountNumber(decryptedAcc);

    return {
      bankAccountId: raw.bankAccountId,
      bankBin,
      accountNumberEncrypted,
      accountNumberHash: storedHash || expectedHash,
      accountName,
      accountNumberMasked,
    };
  }

  private async resolveRentalRefundTargetInTx(
    tx: any,
    rentalId: bigint,
    customerId: bigint | null,
    explicitBankAccountId?: bigint | null,
  ): Promise<{
    bankAccountId: bigint | null;
    bankBin: string;
    accountNumberEncrypted: string;
    accountNumberHash: string;
    accountName: string;
    accountNumberMasked: string;
  }> {
    if (explicitBankAccountId != null) {
      const lockedBankAccounts: any[] = await tx.$queryRawUnsafe(
        'SELECT * FROM customer_bank_accounts WHERE id = $1 AND customer_id = $2 FOR UPDATE',
        explicitBankAccountId,
        customerId,
      );
      if (!lockedBankAccounts || lockedBankAccounts.length === 0) {
        throw new BadRequestException({
          message: 'Tài khoản ngân hàng chỉ định không tồn tại hoặc không thuộc quyền sở hữu của khách hàng',
          errorCode: 'REFUND_RECIPIENT_NOT_FOUND',
        });
      }
      const bankAcc = lockedBankAccounts[0];
      return this.buildValidatedRefundTargetSnapshot({
        bankAccountId: BigInt(bankAcc.id),
        bankBin: bankAcc.bank_bin,
        accountNumberEncrypted: bankAcc.account_number_encrypted,
        accountNumberHash: bankAcc.account_number_hash,
        accountName: bankAcc.account_name,
        accountNumberMasked: bankAcc.account_number_masked,
      });
    }

    // Ưu tiên lấy trực tiếp từ chứng từ nguồn PayOS của khoản cọc ban đầu (nếu đủ 5 trường thông tin)
    const receipts: any[] = await tx.$queryRawUnsafe(
      `SELECT bpr.source_bank_bin, bpr.source_account_encrypted, bpr.source_account_hash,
              bpr.source_account_masked, bpr.source_account_name, bpr.source_evidence_status
       FROM billing_payment_receipts bpr
       JOIN billing_charges bc ON bc.charge_id = bpr.charge_id
       WHERE bc.target_type = 'RENTAL'
         AND bc.target_id = $1
         AND bc.purpose = 'RENTAL_INITIAL'
         AND bpr.classification = 'SETTLEMENT_RECEIPT'
       ORDER BY bpr.id DESC
       LIMIT 1`,
      rentalId,
    );
    const receipt = receipts?.[0] || null;
    if (
      receipt &&
      receipt.source_evidence_status === 'SUFFICIENT' &&
      receipt.source_bank_bin &&
      receipt.source_account_encrypted &&
      typeof receipt.source_account_name === 'string' &&
      receipt.source_account_name.trim().length > 0
    ) {
      try {
        return this.buildValidatedRefundTargetSnapshot({
          bankAccountId: null,
          bankBin: receipt.source_bank_bin,
          accountNumberEncrypted: receipt.source_account_encrypted,
          accountNumberHash: receipt.source_account_hash,
          accountName: receipt.source_account_name,
          accountNumberMasked: receipt.source_account_masked,
        });
      } catch {
        // Fallback sang tài khoản ngân hàng khách đã lưu nếu chứng từ PayOS không giải mã được hoặc sai hash
      }
    }

    // Fallback: lấy tài khoản ngân hàng mặc định / gần nhất mà khách đã lưu trong hồ sơ (không kiểm tra verified)
    const defaultAccounts: any[] =
      customerId != null
        ? await tx.$queryRawUnsafe(
          `SELECT * FROM customer_bank_accounts
             WHERE customer_id = $1
             ORDER BY is_default DESC, id DESC LIMIT 1 FOR UPDATE`,
          customerId,
        )
        : [];
    const bankAcc = defaultAccounts?.[0] || null;
    if (!bankAcc) {
      throw new BadRequestException({
        message: 'Chứng từ PayOS chưa đủ thông tin tài khoản nguồn và khách hàng chưa lưu tài khoản ngân hàng trong hồ sơ để nhận hoàn tiền cọc',
        errorCode: 'REFUND_RECIPIENT_MISSING',
      });
    }

    return this.buildValidatedRefundTargetSnapshot({
      bankAccountId: BigInt(bankAcc.id),
      bankBin: bankAcc.bank_bin,
      accountNumberEncrypted: bankAcc.account_number_encrypted,
      accountNumberHash: bankAcc.account_number_hash,
      accountName: bankAcc.account_name,
      accountNumberMasked: bankAcc.account_number_masked,
    });
  }
}
