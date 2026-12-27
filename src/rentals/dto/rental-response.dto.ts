export interface RentalReturnSummaryDto {
  returnId: string;
  returnCode: string;
  buttonId: string;
  deviceId?: string | null;
  buttonCode?: string | null;
  buttonName?: string | null;
  status: string;
  requestedAt: Date;
  receivedAt: Date | null;
  inspectedAt: Date | null;
  inspectionNote: string | null;
  damageCondition: 'GOOD' | 'MINOR_DAMAGE' | 'SEVERE_DAMAGE' | null;
  deductionPercent: number | null;
  refundPercent: number | null;
  deductionAmount: number | null;
  refundAmount: number | null;
}

export interface DepositRefundSummaryDto {
  refundId: string;
  refundCode: string;
  returnId: string | null;
  amount: number;
  deductionAmount: number;
  deductionPercent: number;
  refundPercent: number;
  damageCondition: 'GOOD' | 'MINOR_DAMAGE' | 'SEVERE_DAMAGE';
  status: string;
  recipientBankBin: string | null;
  recipientBankCode: string | null;
  recipientBankName: string | null;
  recipientAccountNumberMasked: string | null;
  recipientAccountHolderName: string | null;
  refundedAt: Date | null;
  failureReason: string | null;
  createdAt: Date;
}

export interface DepositLedgerBalancesDto {
  collectedAmount: number;
  heldAmount: number;
  reservedAmount: number;
  refundedAmount: number;
}

export interface RefundProgressDto {
  pendingApprovalAmount: number;
  pendingPayoutAmount: number;
  refundedAmount: number;
  totalPendingAmount: number;
}

export interface DepositBreakdownDto {
  depositAmount: number;
  holdingAmount: number;
  pendingRefundAmount: number;
  refundedAmount: number;
  ledgerBalances: DepositLedgerBalancesDto;
  refundProgress: RefundProgressDto;
}

export class RentalResponseDto {
  rentalId: string;
  rentalCode: string;
  customerId: string;
  customer: {
    customerId: string;
    fullName: string;
    phone: string | null;
    email: string | null;
  } | null;
  packageId: string;
  package: {
    packageId: string;
    packageName: string;
    monthlyPrice: number;
    depositFee: number;
    buttonQuantity: number;
  } | null;
  monthsRented: number;
  buttonQuantity: number;
  totalRentAmount: number;
  depositAmount: number;
  totalPayableAmount: number;
  rentFeeAmount: number;
  paymentMethod: string;
  paymentStatus: string;
  chargeId: string | null;
  chargeStatus: string | null;
  pickupStoreId: string | null;
  collectingStoreId: string | null;
  pickupStore: {
    storeId: string;
    name: string;
    code: string | null;
    phone: string | null;
    address: string | null;
  } | null;
  recipientName: string | null;
  recipientPhone: string | null;
  deliveryAddress: string | null;
  note: string | null;
  startDate: Date;
  endDate: Date;
  returnedAt?: Date | null;
  status: string;
  payments: Array<{
    paymentTransactionId: string;
    amount: number;
    status: string;
    checkoutUrl: string | null;
    qrCode: string | null;
    paidAt: Date | null;
    createdAt: Date;
  }>;
  buttons: Array<{
    buttonId: string;
    buttonCode: string;
    name: string;
    status: string;
    inventoryState: string;
    canOrder: boolean;
  }>;
  returns: RentalReturnSummaryDto[];
  refunds: DepositRefundSummaryDto[];
  depositBreakdown: DepositBreakdownDto;
  fulfillmentStoreId?: string | null;
  effectiveExpiresAt?: Date | null;
  paidThrough?: Date | null;
  monthlyRentPerButtonSnapshot?: number | null;
  pricingReviewRequired?: boolean;
  billingPolicyReviewRequired?: boolean;
  billingPolicy: string;
  remainingSeconds: number;
  canOrder: boolean;
  serverNow: string;
  createdAt: Date;
  updatedAt: Date;

  static fromEntity(r: any): RentalResponseDto {
    const now = new Date();
    const handedOver = !['PENDING_PAYMENT', 'PENDING_HANDOVER', 'CANCELLED'].includes(r.status);
    const effectiveExpiry = handedOver ? r.effectiveExpiresAt : null;
    let remainingSeconds = 0;
    let canOrder = false;
    if (effectiveExpiry) {
      const expiryTime = new Date(effectiveExpiry).getTime();
      remainingSeconds = Math.max(0, Math.floor((expiryTime - now.getTime()) / 1000));
      canOrder = remainingSeconds > 0 && r.status === 'ACTIVE';
    }

    const refunds: DepositRefundSummaryDto[] = (r.refunds || []).map((ref: any) => {
      const amount = Number(ref.amount || 0);
      const deductionAmount = Number(ref.deductionAmount || 0);
      const gross = amount + deductionAmount;
      const deductionPercent = gross > 0 ? Math.round((deductionAmount * 100) / gross) : 0;
      const refundPercent = gross > 0 ? Math.max(0, 100 - deductionPercent) : 100;
      const damageCondition: 'GOOD' | 'MINOR_DAMAGE' | 'SEVERE_DAMAGE' =
        deductionPercent === 0 ? 'GOOD' : deductionPercent <= 30 ? 'MINOR_DAMAGE' : 'SEVERE_DAMAGE';
      return {
        refundId: ref.refundId.toString(),
        refundCode: ref.refundCode,
        returnId: ref.returnId ? ref.returnId.toString() : null,
        amount,
        deductionAmount,
        deductionPercent,
        refundPercent,
        damageCondition,
        status: ref.status,
        recipientBankBin: ref.recipientBin || ref.bankAccount?.bankBin || null,
        recipientBankCode: ref.bankAccount?.bankCode || null,
        recipientBankName: ref.bankAccount?.bankName || null,
        recipientAccountNumberMasked: ref.recipientAccountNumberMasked || ref.bankAccount?.accountNumberMasked || null,
        recipientAccountHolderName: ref.recipientAccountHolderName || ref.bankAccount?.accountName || null,
        refundedAt: ref.refundedAt || null,
        failureReason: ref.rejectionReason || ref.payoutError || null,
        createdAt: ref.createdAt,
      };
    });

    const refundByReturnId = new Map<string, DepositRefundSummaryDto>();
    for (const ref of refunds) {
      if (ref.returnId) refundByReturnId.set(ref.returnId, ref);
    }

    const returns: RentalReturnSummaryDto[] = (r.returns || []).map((ret: any) => {
      const retId = ret.returnId.toString();
      const matchedRefund = refundByReturnId.get(retId) || null;
      return {
        returnId: retId,
        returnCode: ret.returnCode,
        buttonId: ret.buttonId.toString(),
        deviceId: ret.button?.deviceId || null,
        buttonCode: ret.button?.buttonCode || null,
        buttonName: ret.button?.buttonName || null,
        status: ret.status,
        requestedAt: ret.createdAt,
        receivedAt: ret.receivedAt || null,
        inspectedAt: ret.inspectedAt || null,
        inspectionNote: ret.inspectionNote || null,
        damageCondition: matchedRefund ? matchedRefund.damageCondition : null,
        deductionPercent: matchedRefund ? matchedRefund.deductionPercent : null,
        refundPercent: matchedRefund ? matchedRefund.refundPercent : null,
        deductionAmount: matchedRefund ? matchedRefund.deductionAmount : null,
        refundAmount: matchedRefund ? matchedRefund.amount : null,
      };
    });

    // 1. Tiến độ yêu cầu (Request Progress): tách bạch chờ duyệt, chờ chi, đã hoàn
    const pendingApprovalAmount = refunds
      .filter((ref) => ref.status === 'PENDING_APPROVAL')
      .reduce((sum, ref) => sum + ref.amount, 0);
    const pendingPayoutAmount = refunds
      .filter((ref) => ['PENDING_PAYOUT', 'APPROVED', 'PROCESSING'].includes(ref.status))
      .reduce((sum, ref) => sum + ref.amount, 0);
    const refundedProgressAmount = refunds
      .filter((ref) => ['REFUNDED', 'COMPLETED', 'PAID'].includes(ref.status))
      .reduce((sum, ref) => sum + ref.amount, 0);
    const totalPendingAmount = pendingApprovalAmount + pendingPayoutAmount;

    // 2. Số dư kế toán sổ cái (Accounting Ledger Balances): held / reserved / refunded
    const ledgerCollected = Number(r.deposit?.collectedAmount ?? r.depositAmount ?? 0);
    const ledgerHeld = Number(r.deposit?.heldAmount ?? (r.status === 'ACTIVE' ? Math.max(0, ledgerCollected - totalPendingAmount - refundedProgressAmount) : 0));
    const ledgerReserved = Number(r.deposit?.refundReservedAmount ?? pendingPayoutAmount);
    const ledgerRefunded = Number(r.deposit?.refundedAmount ?? refundedProgressAmount);

    const depositBreakdown: DepositBreakdownDto = {
      depositAmount: ledgerCollected,
      holdingAmount: ledgerHeld,
      pendingRefundAmount: totalPendingAmount, // Hiển thị đầy đủ cho client (chờ duyệt + chờ chi)
      refundedAmount: ledgerRefunded,
      ledgerBalances: {
        collectedAmount: ledgerCollected,
        heldAmount: ledgerHeld,
        reservedAmount: ledgerReserved, // Không cộng pending approval vào reserved, giữ nguyên ý nghĩa sổ cái
        refundedAmount: ledgerRefunded,
      },
      refundProgress: {
        pendingApprovalAmount,
        pendingPayoutAmount,
        refundedAmount: refundedProgressAmount,
        totalPendingAmount,
      },
    };

    const initialCharge = r.initialCharge || null;
    const totalPayableAmount = initialCharge?.totalAmount != null
      ? Number(initialCharge.totalAmount)
      : Number(r.totalRentAmount || 0);
    const depositAmount = Number(r.depositAmount || 0);
    const rentFeeAmount = Math.max(0, totalPayableAmount - depositAmount);
    const paymentMethod = r.paymentMethod || 'PAYOS';
    const paymentStatus =
      r.status === 'CANCELLED'
        ? 'CANCELLED'
        : initialCharge?.status === 'PAID' || ['PENDING_HANDOVER', 'PAID_PENDING_HANDOVER', 'ACTIVE', 'EXPIRED', 'RETURN_REQUESTED', 'RETURNED', 'COMPLETED'].includes(r.status)
          ? 'PAID'
          : paymentMethod === 'CASH_STORE'
            ? 'PENDING_CASH'
            : 'PENDING_PAYOS';

    return {
      rentalId: r.rentalId ? r.rentalId.toString() : '',
      rentalCode: r.rentalCode || '',
      customerId: r.customerId ? r.customerId.toString() : '',
      customer: r.customer
        ? {
            customerId: r.customer.customerId?.toString() || (r.customerId ? r.customerId.toString() : ''),
            fullName: r.customer.user?.fullName || '',
            phone: r.customer.phone || r.customer.user?.phone || null,
            email: r.customer.user?.email || null,
          }
        : null,
      packageId: r.packageId ? r.packageId.toString() : '',
      package: r.package
        ? {
            packageId: r.package.packageId ? r.package.packageId.toString() : '',
            packageName: r.package.packageName || '',
            monthlyPrice: Number(r.package.monthlyPrice || 0),
            depositFee: Number(r.package.depositFee || 0),
            buttonQuantity: Number(r.package.buttonQuantity || 0),
          }
        : null,
      monthsRented: r.monthsRented,
      buttonQuantity: Number(r.buttonQuantity || r.package?.buttonQuantity || 1),
      totalRentAmount: Number(r.totalRentAmount || 0),
      depositAmount,
      totalPayableAmount,
      rentFeeAmount,
      paymentMethod,
      paymentStatus,
      chargeId: initialCharge?.chargeId ? initialCharge.chargeId.toString() : null,
      chargeStatus: initialCharge?.status || null,
      pickupStoreId: r.fulfillmentStoreId ? r.fulfillmentStoreId.toString() : null,
      collectingStoreId: r.fulfillmentStoreId ? r.fulfillmentStoreId.toString() : null,
      pickupStore: r.fulfillmentStore
        ? {
            storeId: r.fulfillmentStore.storeId.toString(),
            name: r.fulfillmentStore.name || '',
            code: r.fulfillmentStore.code || null,
            phone: r.fulfillmentStore.phone || null,
            address: r.fulfillmentStore.address || null,
          }
        : null,
      recipientName: r.recipientName || r.customer?.user?.fullName || null,
      recipientPhone: r.recipientPhone || r.customer?.phone || r.customer?.user?.phone || null,
      deliveryAddress: r.deliveryAddress || null,
      note: r.note || null,
      startDate: r.startDate,
      endDate: r.endDate,
      returnedAt: r.returnedAt || null,
      effectiveExpiresAt: effectiveExpiry || null,
      paidThrough: handedOver ? (r.paidThrough || null) : null,
      monthlyRentPerButtonSnapshot: r.monthlyRentPerButtonSnapshot == null ? null : Number(r.monthlyRentPerButtonSnapshot),
      pricingReviewRequired: r.pricingReviewRequired ?? r.monthlyRentPerButtonSnapshot == null,
      billingPolicyReviewRequired: Boolean(r.billingPolicyReviewRequired),
      billingPolicy: r.billingPolicy || 'STORE_RENT_CUSTOMER_DEPOSIT',
      remainingSeconds,
      canOrder,
      serverNow: now.toISOString(),
      status: r.status,
      payments: (r.payments || []).map((p: any) => ({
        paymentTransactionId: p.paymentTransactionId.toString(),
        amount: Number(p.amount || 0),
        status: p.status,
        checkoutUrl: p.checkoutUrl || null,
        qrCode: p.qrCode || null,
        paidAt: p.paidAt || null,
        createdAt: p.createdAt,
      })),
      buttons: (r.buttons || []).map((b: any) => ({
        buttonId: b.buttonId.toString(),
        buttonCode: b.buttonCode,
        name: b.buttonName || b.name || 'Smart Order Button',
        status: b.status,
        inventoryState: b.inventoryState || 'IN_PLATFORM_WAREHOUSE',
        canOrder: Boolean(b.canOrder ?? (b.status === 'ACTIVE' && b.inventoryState !== 'RETURN_IN_TRANSIT')),
      })),
      returns,
      refunds,
      depositBreakdown,
      fulfillmentStoreId: r.fulfillmentStoreId ? r.fulfillmentStoreId.toString() : null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }
}
