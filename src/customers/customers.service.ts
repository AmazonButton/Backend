import { Injectable, Inject, Optional, NotFoundException, BadRequestException } from '@nestjs/common';
import { CustomersRepository } from './customers.repository';
import { DashboardCacheService } from '../common/cache/dashboard-cache.service';
import { buildAnalyticsDateRange } from '../analytics/utils/analytics-date-range.util';
import { buildCashflowDateRange, CASHFLOW_TIMEZONE_OFFSET } from '../common/cashflow/cashflow-date.util';
import { CashflowQueryDto } from '../common/cashflow/cashflow-query.dto';
import { CreateCustomerBankAccountDto } from './dto/create-customer-bank-account.dto';
import { VerifyCustomerBankAccountDto } from './dto/verify-customer-bank-account.dto';
import { CryptoVaultUtil } from '../common/utils/crypto-vault.util';
import { requirePositivePostgresBigInt } from '../common/utils/validation.util';
import { EventsGateway } from '../websocket/events.gateway';

@Injectable()
export class CustomersService {
  constructor(
    @Inject(CustomersRepository)
    private readonly customersRepo: CustomersRepository,
    @Optional()
    private readonly cacheService?: DashboardCacheService,
    @Optional()
    @Inject(EventsGateway)
    private readonly eventsGateway?: EventsGateway,
  ) { }

  private emitBankAccountEvent(
    action: string,
    customerId: bigint | string | null | undefined,
    userId?: bigint | string | null,
    accountId?: bigint | string | null,
  ) {
    const payload = {
      customerId: customerId?.toString(),
      userId: userId?.toString(),
      accountId: accountId?.toString(),
      action,
    };
    if (customerId) {
      this.eventsGateway?.emitToCustomer?.(customerId.toString(), 'CUSTOMER_BANK_ACCOUNT_UPDATED', payload);
    }
    if (userId) {
      this.eventsGateway?.emitToUser?.(userId.toString(), 'CUSTOMER_BANK_ACCOUNT_UPDATED', payload);
    }
  }

  async getDashboard(user: any) {
    const userId = BigInt(user.userId || user.id);
    const cacheKey = `customer:dashboard:${userId.toString()}`;

    const fetcher = async () => this.customersRepo.getCustomerDashboard(userId);

    if (this.cacheService && typeof this.cacheService.getOrSet === 'function') {
      return this.cacheService.getOrSet(cacheKey, 30, fetcher);
    }
    return fetcher();
  }

  async getOrdersAnalytics(user: any, fromDate?: string, toDate?: string) {
    const userId = BigInt(user.userId || user.id);
    const cacheKey = `customer:orders:${userId.toString()}:${fromDate || 'all'}:${toDate || 'all'}`;

    const fetcher = async () => {
      const dateRange = fromDate || toDate ? buildAnalyticsDateRange(fromDate, toDate, 'day') : {};
      return this.customersRepo.getCustomerOrdersAnalytics(userId, dateRange);
    };

    if (this.cacheService && typeof this.cacheService.getOrSet === 'function') {
      return this.cacheService.getOrSet(cacheKey, 30, fetcher);
    }
    return fetcher();
  }

  async getDevicesAnalytics(user: any) {
    const userId = BigInt(user.userId || user.id);
    const cacheKey = `customer:devices:${userId.toString()}`;

    const fetcher = async () => this.customersRepo.getCustomerDevicesAnalytics(userId);

    if (this.cacheService && typeof this.cacheService.getOrSet === 'function') {
      return this.cacheService.getOrSet(cacheKey, 30, fetcher);
    }
    return fetcher();
  }

  async getRentalsAnalytics(user: any) {
    const userId = BigInt(user.userId || user.id);
    const cacheKey = `customer:rentals:${userId.toString()}`;

    const fetcher = async () => this.customersRepo.getCustomerRentalsAnalytics(userId);

    if (this.cacheService && typeof this.cacheService.getOrSet === 'function') {
      return this.cacheService.getOrSet(cacheKey, 30, fetcher);
    }
    return fetcher();
  }

  async addBankAccount(user: any, dto: CreateCustomerBankAccountDto) {
    const userId = BigInt(user.userId || user.id);
    const profile = await this.customersRepo.getCustomerProfileByUserId(userId);
    if (!profile) {
      throw new NotFoundException('Hồ sơ khách hàng không tồn tại');
    }

    const cleanBin = (dto.bankBin || '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(cleanBin)) {
      throw new BadRequestException('Mã BIN ngân hàng phải gồm đúng 6 chữ số');
    }

    const cleanAcc = (dto.accountNumber || '').replace(/\s+/g, '').toUpperCase();
    if (!/^\d{6,20}$/.test(cleanAcc)) {
      throw new BadRequestException('Số tài khoản ngân hàng phải gồm từ 6 đến 20 chữ số');
    }

    const accountNumberHash = CryptoVaultUtil.computeDeterministicAccountHash(cleanAcc);
    const accountNumberEncrypted = CryptoVaultUtil.encryptAccountNumber(cleanAcc);
    const accountNumberMasked = CryptoVaultUtil.maskAccountNumber(cleanAcc);

    const created = await this.customersRepo.createCustomerBankAccount({
      customerId: profile.customerId,
      bankBin: cleanBin,
      bankCode: dto.bankCode,
      bankName: dto.bankName.trim(),
      accountNumberEncrypted,
      accountNumberHash,
      accountNumberMasked,
      accountName: dto.accountName.trim(),
      isDefault: dto.isDefault ?? true,
    });

    this.emitBankAccountEvent('CREATED', profile.customerId, userId, created.id);

    return {
      id: created.id.toString(),
      customerId: created.customerId.toString(),
      bankBin: created.bankBin,
      bankCode: created.bankCode,
      bankName: created.bankName,
      accountNumberMasked: created.accountNumberMasked,
      accountName: created.accountName,
      verificationStatus: created.verificationStatus,
      isDefault: created.isDefault,
      createdAt: created.createdAt,
    };
  }

  async getBankAccounts(user: any) {
    const userId = BigInt(user.userId || user.id);
    const profile = await this.customersRepo.getCustomerProfileByUserId(userId);
    if (!profile) {
      throw new NotFoundException('Hồ sơ khách hàng không tồn tại');
    }

    const accounts = await this.customersRepo.findCustomerBankAccounts(profile.customerId);
    return accounts.map((acc) => ({
      id: acc.id.toString(),
      customerId: acc.customerId.toString(),
      bankBin: acc.bankBin,
      bankCode: acc.bankCode,
      bankName: acc.bankName,
      accountNumberMasked: acc.accountNumberMasked,
      accountName: acc.accountName,
      verificationStatus: acc.verificationStatus,
      isDefault: acc.isDefault,
      createdAt: acc.createdAt,
    }));
  }

  async setDefaultBankAccount(user: any, accountId: string | number | bigint) {
    const userId = BigInt(user.userId || user.id);
    const profile = await this.customersRepo.getCustomerProfileByUserId(userId);
    if (!profile) {
      throw new NotFoundException('Hồ sơ khách hàng không tồn tại');
    }

    const rawAccountId = requirePositivePostgresBigInt(accountId, 'accountId');
    const account = await this.customersRepo.findCustomerBankAccountById(profile.customerId, rawAccountId);
    if (!account) {
      throw new NotFoundException('Tài khoản ngân hàng không tồn tại hoặc không thuộc sở hữu của bạn');
    }

    const updated = await this.customersRepo.setDefaultCustomerBankAccount(profile.customerId, rawAccountId);
    this.emitBankAccountEvent('SET_DEFAULT', profile.customerId, userId, updated.id);
    return {
      id: updated.id.toString(),
      customerId: updated.customerId.toString(),
      bankBin: updated.bankBin,
      bankCode: updated.bankCode,
      bankName: updated.bankName,
      accountNumberMasked: updated.accountNumberMasked,
      accountName: updated.accountName,
      verificationStatus: updated.verificationStatus,
      isDefault: updated.isDefault,
    };
  }

  async deleteBankAccount(user: any, accountId: string | number | bigint) {
    const userId = BigInt(user.userId || user.id);
    const profile = await this.customersRepo.getCustomerProfileByUserId(userId);
    if (!profile) {
      throw new NotFoundException('Hồ sơ khách hàng không tồn tại');
    }

    const rawAccountId = requirePositivePostgresBigInt(accountId, 'accountId');
    const account = await this.customersRepo.findCustomerBankAccountById(profile.customerId, rawAccountId);
    if (!account) {
      throw new NotFoundException('Tài khoản ngân hàng không tồn tại hoặc không thuộc sở hữu của bạn');
    }

    await this.customersRepo.deleteCustomerBankAccount(profile.customerId, rawAccountId);
    this.emitBankAccountEvent('DELETED', profile.customerId, userId, rawAccountId);
    return {
      success: true,
      message: 'Xóa tài khoản ngân hàng thành công',
    };
  }

  async getBankAccountVerificationStatus(user: any, accountId: string | number | bigint) {
    const userId = BigInt(user.userId || user.id);
    const profile = await this.customersRepo.getCustomerProfileByUserId(userId);
    if (!profile) {
      throw new NotFoundException('Hồ sơ khách hàng không tồn tại');
    }

    const rawAccountId = requirePositivePostgresBigInt(accountId, 'accountId');
    const account = await this.customersRepo.findCustomerBankAccountById(profile.customerId, rawAccountId);
    if (!account) {
      throw new NotFoundException('Tài khoản ngân hàng không tồn tại hoặc không thuộc sở hữu của bạn');
    }

    return {
      id: account.id.toString(),
      customerId: account.customerId.toString(),
      bankBin: account.bankBin,
      bankCode: account.bankCode,
      bankName: account.bankName,
      accountNumberMasked: account.accountNumberMasked,
      accountName: account.accountName,
      verificationStatus: account.verificationStatus,
      isDefault: account.isDefault,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    };
  }

  async initiateBankAccountVerification(
    user: any,
    accountId: string | number | bigint,
  ) {
    const userId = BigInt(user.userId || user.id);
    const profile = await this.customersRepo.getCustomerProfileByUserId(userId);
    if (!profile) {
      throw new NotFoundException('Hồ sơ khách hàng không tồn tại');
    }

    const rawAccountId = requirePositivePostgresBigInt(accountId, 'accountId');
    const account = await this.customersRepo.findCustomerBankAccountById(profile.customerId, rawAccountId);
    if (!account) {
      throw new NotFoundException('Tài khoản ngân hàng không tồn tại hoặc không thuộc sở hữu của bạn');
    }

    if (account.verificationStatus === 'VERIFIED') {
      return {
        accountId: account.id.toString(),
        verificationStatus: 'VERIFIED',
        message: 'Tài khoản ngân hàng đã được xác minh trước đó',
      };
    }

    // Generate cryptographically unique proof reference bound to this specific account
    const proofReference = `CUST_VRF_${account.bankBin}_${CryptoVaultUtil.generateReferenceCode('')}`.slice(0, 64);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes TTL

    // CRITICAL: Initiation MUST always set PENDING. SUCCESS is ONLY granted upon independent confirmation from bank/provider!
    const proof = await this.customersRepo.createBankVerificationProof({
      proofReference,
      customerId: profile.customerId,
      accountId: account.id,
      bankBin: account.bankBin,
      accountNumberHash: (account as any).accountNumberHash,
      status: 'PENDING',
      provider: 'PAYOS',
      expiresAt,
    });

    return {
      accountId: account.id.toString(),
      proofReference: proof.proofReference,
      expiresAt: proof.expiresAt.toISOString(),
      status: 'PENDING',
      integrationStatus: 'PENDING_PROVIDER_ADAPTER',
      message:
        'Phiên xác minh tài khoản đã được khởi tạo ở trạng thái PENDING. Tính năng xác minh tự động từ đối tác đang được hoàn thiện tích hợp adapter, tài khoản chưa thể tự động chuyển VERIFIED.',
    };
  }

  async confirmProviderBankVerification(params: {
    proofReference: string;
    providerStatus: 'SUCCESS' | 'FAILED';
    providerEventId?: string;
    expectedBinding?: {
      customerId?: bigint;
      accountId?: bigint;
      bankBin?: string;
      accountNumberHash?: string;
    };
  }) {
    return this.customersRepo.confirmBankVerificationProof({
      proofReference: params.proofReference,
      status: params.providerStatus,
      providerEventId: params.providerEventId,
      expectedBinding: params.expectedBinding,
    });
  }

  async verifyBankAccount(
    user: any,
    accountId: string | number | bigint,
    dto: VerifyCustomerBankAccountDto,
  ) {
    const userId = BigInt(user.userId || user.id);
    const profile = await this.customersRepo.getCustomerProfileByUserId(userId);
    if (!profile) {
      throw new NotFoundException('Hồ sơ khách hàng không tồn tại');
    }

    const rawAccountId = requirePositivePostgresBigInt(accountId, 'accountId');
    const account = await this.customersRepo.findCustomerBankAccountById(profile.customerId, rawAccountId);
    if (!account) {
      throw new NotFoundException('Tài khoản ngân hàng không tồn tại hoặc không thuộc sở hữu của bạn');
    }

    // Idempotent early return if already verified
    if (account.verificationStatus === 'VERIFIED') {
      return {
        id: account.id.toString(),
        customerId: account.customerId.toString(),
        bankBin: account.bankBin,
        bankCode: account.bankCode,
        bankName: account.bankName,
        accountNumberMasked: account.accountNumberMasked,
        accountName: account.accountName,
        verificationStatus: 'VERIFIED',
        isDefault: account.isDefault,
        message: 'Tài khoản ngân hàng đã được xác minh trước đó',
      };
    }

    // Validate DTO parameter
    if (!dto?.proofReference || typeof dto.proofReference !== 'string' || dto.proofReference.trim().length === 0) {
      throw new BadRequestException('Mã tham chiếu xác minh (proofReference) không được để trống');
    }

    // Execute atomic row-locked CAS transaction in repository
    const result = await this.customersRepo.consumeBankVerificationProofTx({
      proofReference: dto.proofReference.trim(),
      customerId: profile.customerId,
      accountId: rawAccountId,
    });

    const updated = await this.customersRepo.findCustomerBankAccountById(profile.customerId, rawAccountId);
    if (!result.alreadyVerified) {
      this.emitBankAccountEvent('VERIFIED', profile.customerId, userId, rawAccountId);
    }
    return {
      id: updated!.id.toString(),
      customerId: updated!.customerId.toString(),
      bankBin: updated!.bankBin,
      bankCode: updated!.bankCode,
      bankName: updated!.bankName,
      accountNumberMasked: updated!.accountNumberMasked,
      accountName: updated!.accountName,
      verificationStatus: updated!.verificationStatus,
      isDefault: updated!.isDefault,
      message: result.alreadyVerified
        ? 'Tài khoản ngân hàng đã được xác minh trước đó'
        : 'Xác minh tài khoản ngân hàng thành công',
    };
  }

  async getCustomerCashflow(userIdInput: string | number | bigint | any, query?: CashflowQueryDto) {
    const userId = BigInt(typeof userIdInput === 'object' ? (userIdInput?.userId || userIdInput?.id) : userIdInput);
    const groupBy = query?.groupBy || 'month';
    const dateRange = buildCashflowDateRange(query?.fromDate, query?.toDate, groupBy);
    const bypassCache = query?.refresh === 'true' || query?.refresh === '1';
    const cacheKey = `cashflow:customer:${userId.toString()}:${query?.fromDate || 'none'}:${query?.toDate || 'none'}:${groupBy}`;

    const load = async () => {
      const data = await this.customersRepo.getCustomerCashflowData(userId, dateRange, groupBy);
      return {
        filter: {
          fromDate: query?.fromDate || null,
          toDate: query?.toDate || null,
          groupBy,
        },
        timezone: CASHFLOW_TIMEZONE_OFFSET,
        periodBoundary: {
          from: dateRange.fromDate ? dateRange.fromDate.toISOString() : null,
          toExclusive: dateRange.toDateExclusive ? dateRange.toDateExclusive.toISOString() : null,
        },
        asOf: new Date().toISOString(),
        ...data,
      };
    };

    if (!bypassCache && this.cacheService && typeof this.cacheService.getOrSet === 'function') {
      return this.cacheService.getOrSet(cacheKey, 30, load);
    }
    return load();
  }

  async getCustomerCashflowTransactions(userIdInput: string | number | bigint | any, query?: CashflowQueryDto) {
    const userId = BigInt(typeof userIdInput === 'object' ? (userIdInput?.userId || userIdInput?.id) : userIdInput);
    const dateRange = buildCashflowDateRange(query?.fromDate, query?.toDate, 'month');
    return this.customersRepo.getCustomerCashflowTransactions(userId, dateRange, {
      page: query?.page,
      pageSize: query?.pageSize,
      type: query?.type,
      paymentMethod: query?.paymentMethod,
    });
  }
}
