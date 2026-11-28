import { Injectable, Inject, UnauthorizedException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class AuthRepository {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async findByEmail(email: string) {
    return this.prisma.user.findUnique({
      where: { email },
    });
  }

  async findByUsername(username: string) {
    return this.prisma.user.findUnique({
      where: { username },
    });
  }

  async findById(userId: bigint) {
    return this.prisma.user.findUnique({
      where: { userId },
      include: {
        ownedStores: true,
        customerProfile: {
          include: {
            addresses: true,
            iotButtons: {
              select: {
                buttonId: true,
                storeId: true,
                customerId: true,
                addressId: true,
                deviceId: true,
                buttonCode: true,
                buttonName: true,
                status: true,
                batteryLevel: true,
                warrantyUntil: true,
                clickBehavior: true,
                doubleClickWindowMs: true,
                holdDurationMs: true,
                singlePressAction: true,
                doublePressAction: true,
                longPressAction: true,
                cancelWindowSeconds: true,
                deployedTemplateId: true,
                installedAt: true,
                createdAt: true,
                updatedAt: true,
                rentalId: true,
                custodyStoreId: true,
                inventoryState: true,
                canOrder: true,
                buttonProducts: { include: { product: true } },
                store: true,
              },
            },
          },
        },
        storeStaffs: {
          include: {
            role: true,
            store: true,
          },
        },
        platformMemberships: {
          where: { status: 'ACTIVE' },
          include: { role: true },
        },
      },
    });
  }

  async findUserWithAuthRelations(identifier: string) {
    return this.prisma.user.findFirst({
      where: {
        OR: [{ email: identifier }, { username: identifier }],
      },
      include: {
        customerProfile: { include: { addresses: true } },
        ownedStores: true,
        storeStaffs: { where: { status: 'ACTIVE' }, include: { role: true, store: true } },
        platformMemberships: { where: { status: 'ACTIVE' }, include: { role: true } },
      },
    });
  }

  async countByEmail(email: string): Promise<number> {
    return this.prisma.user.count({
      where: { email },
    });
  }

  async countByUsername(username: string): Promise<number> {
    return this.prisma.user.count({
      where: { username },
    });
  }

  async createUser(data: {
    username: string;
    email?: string | null;
    passwordHash?: string | null;
    fullName: string;
    avatarUrl?: string | null;
    phone?: string | null;
    status: string;
    authId?: string | null;
    emailVerificationToken?: string | null;
    emailVerificationExpiresAt?: Date | null;
  }) {
    return this.prisma.user.create({
      data,
    });
  }

  async createStoreWithOwner(data: {
    ownerUserId: bigint;
    name: string;
    code: string;
    phone: string;
    email: string;
    address: string;
    status: string;
  }) {
    return this.prisma.store.create({
      data,
    });
  }

  async findRoleByCode(roleCode: string) {
    return this.prisma.role.findUnique({
      where: { roleCode },
    });
  }

  async createRole(data: { roleCode: string; roleName: string; description: string }) {
    return this.prisma.role.create({
      data,
    });
  }

  async createStoreStaff(data: {
    storeId: bigint;
    userId: bigint;
    roleId: bigint;
    status: string;
  }) {
    return this.prisma.storeStaff.create({
      data,
    });
  }

  async createCustomerProfile(data: { userId: bigint; phone?: string | null }) {
    return this.prisma.customerProfile.create({
      data,
    });
  }

  async createCustomerAddress(data: {
    customerId: bigint;
    recipientName: string;
    phone: string;
    addressDetail: string;
    isDefault: boolean;
  }) {
    return this.prisma.customerAddress.create({
      data,
    });
  }

  async setPasswordResetToken(userId: bigint, tokenHash: string, expiresAt: Date) {
    return this.prisma.user.update({
      where: { userId },
      data: {
        passwordResetToken: tokenHash,
        passwordResetExpiresAt: expiresAt,
      },
    });
  }

  async findByPasswordResetToken(tokenHash: string) {
    return this.prisma.user.findFirst({
      where: {
        passwordResetToken: tokenHash,
        passwordResetExpiresAt: {
          gt: new Date(),
        },
      },
    });
  }

  async updatePasswordAndClearResetToken(userId: bigint, newPasswordHash: string) {
    return this.prisma.user.update({
      where: { userId },
      data: {
        passwordHash: newPasswordHash,
        passwordResetToken: null,
        passwordResetExpiresAt: null,
      },
    });
  }

  // --- Email Verification Methods ---
  async setEmailVerificationToken(userId: bigint, tokenHash: string, expiresAt: Date) {
    return this.prisma.user.update({
      where: { userId },
      data: {
        emailVerificationToken: tokenHash,
        emailVerificationExpiresAt: expiresAt,
      },
    });
  }

  async findByEmailVerificationToken(tokenHash: string) {
    return this.prisma.user.findFirst({
      where: {
        emailVerificationToken: tokenHash,
        emailVerificationExpiresAt: {
          gt: new Date(),
        },
      },
    });
  }

    async verifyEmailAtomicTx(params: {
    tokenHash: string;
    email?: string;
  }): Promise<{ success: boolean; user?: any; reason?: string }> {
    const normalizedEmail = params.email ? params.email.toLowerCase().trim() : null;

    return this.prisma.$transaction(async (tx) => {
      const rows: any[] = await tx.$queryRaw<any[]>`
        UPDATE auth_otps
        SET consumed_at = NOW()
        WHERE id = (
          SELECT id FROM auth_otps
          WHERE token_hash = ${params.tokenHash}
            AND purpose = 'EMAIL_VERIFICATION'
            AND (${normalizedEmail}::text IS NULL OR LOWER(email) = LOWER(${normalizedEmail}))
            AND consumed_at IS NULL
            AND expires_at > CURRENT_TIMESTAMP
            AND attempts < max_attempts
          ORDER BY id DESC
          LIMIT 1
          FOR UPDATE
        )
        RETURNING id, user_id, email;
      `;

      if (!rows || rows.length === 0) {
        return { success: false, reason: 'Mã xác thực không hợp lệ hoặc đã được sử dụng.' };
      }

      const otp = rows[0];
      const targetUserId = BigInt(otp.user_id);

      const userRows: any[] = await tx.$queryRaw<any[]>`
        SELECT status FROM users WHERE user_id = ${targetUserId} FOR UPDATE
      `;

      if (!userRows || userRows.length === 0) {
        return { success: false, reason: 'Tài khoản không tồn tại.' };
      }

      const existingStatus = userRows[0].status;
      if (existingStatus !== 'PENDING_VERIFICATION' && existingStatus !== 'ACTIVE') {
        return {
          success: false,
          reason: 'Tài khoản hiện đang bị vô hiệu hóa hoặc khóa, không thể tự kích hoạt qua email.',
        };
      }

      const user = await tx.user.update({
        where: { userId: targetUserId },
        data: {
          status: 'ACTIVE',
          emailVerifiedAt: new Date(),
          emailVerificationToken: null,
          emailVerificationExpiresAt: null,
        },
      });

      return { success: true, user };
    });
  }

  async markEmailVerified(userId: bigint, otpId?: bigint) {
    return this.prisma.$transaction(async (tx) => {
      const user = await tx.user.update({
        where: { userId },
        data: {
          status: 'ACTIVE',
          emailVerifiedAt: new Date(),
          emailVerificationToken: null,
          emailVerificationExpiresAt: null,
        },
      });

      if (otpId) {
        await tx.authOtp.update({
          where: { id: otpId },
          data: { consumedAt: new Date() },
        });
      }

      return user;
    });
  }

  // --- Refresh Token Rotation Methods ---

  async updateAuthId(userId: bigint, authId: string) {
    return this.prisma.user.update({
      where: { userId },
      data: { authId },
    });
  }

  async findByAuthId(authId: string) {
    return this.prisma.user.findUnique({
      where: { authId },
      include: {
        customerProfile: { include: { addresses: true } },
        ownedStores: true,
        storeStaffs: { where: { status: 'ACTIVE' }, include: { role: true, store: true } },
        platformMemberships: { where: { status: 'ACTIVE' }, include: { role: true } },
      },
    });
  }

  async findByProviderSubject(authProvider: string, providerSubject: string) {
    // 1. Check user_auth_identities table first
    const identity = await this.prisma.userAuthIdentity.findUnique({
      where: {
        uq_user_auth_identities_provider_subject: {
          provider: authProvider,
          providerSubject,
        },
      },
      include: {
        user: {
          include: {
            customerProfile: { include: { addresses: true } },
            ownedStores: true,
            storeStaffs: { where: { status: 'ACTIVE' }, include: { role: true, store: true } },
            platformMemberships: { where: { status: 'ACTIVE' }, include: { role: true } },
            authIdentities: true,
          },
        },
      },
    });
    if (identity?.user) return identity.user;

    // 2. Fallback to direct columns on user for backwards compatibility
    return this.prisma.user.findFirst({
      where: { authProvider, providerSubject },
      include: {
        customerProfile: { include: { addresses: true } },
        ownedStores: true,
        storeStaffs: { where: { status: 'ACTIVE' }, include: { role: true, store: true } },
        platformMemberships: { where: { status: 'ACTIVE' }, include: { role: true } },
        authIdentities: true,
      },
    });
  }

  async findIdentityForUserAndProvider(userId: bigint, provider: string) {
    return this.prisma.userAuthIdentity.findUnique({
      where: {
        uq_user_auth_identities_user_provider: {
          userId,
          provider,
        },
      },
    });
  }

  async linkProviderSubject(userId: bigint, authProvider: string, providerSubject: string, clearPreLinkCredentials = false) {
    return this.prisma.$transaction(async (tx) => {
      // 1. Row-lock user to serialize concurrent linking operations
      await tx.$queryRaw`SELECT user_id FROM users WHERE user_id = ${userId} FOR UPDATE`;

      // 2. Invariant: Check if providerSubject is already owned by someone else
      const existingBySubject = await tx.userAuthIdentity.findUnique({
        where: {
          uq_user_auth_identities_provider_subject: {
            provider: authProvider,
            providerSubject,
          },
        },
      });

      if (existingBySubject && existingBySubject.userId !== userId) {
        throw new ConflictException(
          'PROVIDER_SUBJECT_MISMATCH: This external identity is already linked to another account.',
        );
      }

      // 3. Invariant: Check if user is already bound to a different providerSubject
      const existingByUserProvider = await tx.userAuthIdentity.findUnique({
        where: {
          uq_user_auth_identities_user_provider: {
            userId,
            provider: authProvider,
          },
        },
      });

      if (existingByUserProvider && existingByUserProvider.providerSubject !== providerSubject) {
        throw new ConflictException(
          'PROVIDER_SUBJECT_MISMATCH: User account is already linked to a different provider subject.',
        );
      }

      // 4. Create identity if not yet created (never reassign ownership)
      if (!existingBySubject && !existingByUserProvider) {
        try {
          await tx.userAuthIdentity.create({
            data: {
              userId,
              provider: authProvider,
              providerSubject,
            },
          });
        } catch (dbErr: any) {
          if (dbErr.code === 'P2002') {
            throw new ConflictException(
              'PROVIDER_SUBJECT_MISMATCH: Concurrent identity conflict during link.',
            );
          }
          throw dbErr;
        }
      }

      // 5. Anti-Pre-Account Takeover Defense:
      // If clearPreLinkCredentials is true, wipe pre-link password credentials and revoke all active refresh tokens!
      if (clearPreLinkCredentials) {
        await tx.refreshToken.updateMany({
          where: { userId, isRevoked: false },
          data: { isRevoked: true },
        });
      }

      // 6. Sync to direct user columns and return updated user object
      const updateData: any = { authProvider, providerSubject, emailVerifiedAt: new Date() };
      if (clearPreLinkCredentials) {
        updateData.passwordHash = null;
        updateData.passwordChangedAt = new Date();
        updateData.emailVerificationToken = null;
        updateData.emailVerificationExpiresAt = null;
      }

      return tx.user.update({
        where: { userId },
        data: updateData,
        include: {
          customerProfile: { include: { addresses: true } },
          ownedStores: true,
          storeStaffs: { where: { status: 'ACTIVE' }, include: { role: true, store: true } },
          platformMemberships: { where: { status: 'ACTIVE' }, include: { role: true } },
          authIdentities: true,
        },
      });
    });
  }

  async createRefreshToken(userId: bigint, tokenHash: string, expiresAt: Date) {
    return this.prisma.refreshToken.create({
      data: {
        userId,
        tokenHash,
        expiresAt,
        isRevoked: false,
      },
    });
  }

  async findRefreshToken(tokenHash: string) {
    return this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });
  }

  async registerStoreOwnerTx(userData: any, storeData: any, roleData: any) {
    return this.prisma.$transaction(async (tx) => {
      const newUser = await tx.user.create({ data: userData });
      const newStore = await tx.store.create({
        data: { ...storeData, ownerUserId: newUser.userId },
      });
      let ownerRole = await tx.role.findUnique({ where: { roleCode: 'STORE_OWNER' } });
      if (!ownerRole) {
        ownerRole = await tx.role.create({ data: roleData });
      }
      await tx.storeStaff.create({
        data: {
          storeId: newStore.storeId,
          userId: newUser.userId,
          roleId: ownerRole.roleId,
          status: 'ACTIVE',
        },
      });
      return { newUser, newStore, ownerRole };
    });
  }

  async registerCustomerTx(userData: any, customerProfileData: any, addressData?: any) {
    return this.prisma.$transaction(async (tx) => {
      const newUser = await tx.user.create({ data: userData });
      const customerProfile = await tx.customerProfile.create({
        data: { ...customerProfileData, userId: newUser.userId },
      });
      let customerAddress = null;
      if (addressData) {
        customerAddress = await tx.customerAddress.create({
          data: { ...addressData, customerId: customerProfile.customerId },
        });
      }
      return { newUser, customerProfile, customerAddress };
    });
  }

  async rotateRefreshToken(oldTokenHash: string, newTokenData: any) {
    return this.prisma.$transaction(async (tx) => {
      const updateResult = await tx.refreshToken.updateMany({
        where: { tokenHash: oldTokenHash, isRevoked: false },
        data: { isRevoked: true },
      });
      if (updateResult.count === 0) {
        throw new UnauthorizedException('Refresh token không hợp lệ hoặc đã bị thu hồi/hết hạn');
      }
      return tx.refreshToken.create({
        data: newTokenData,
      });
    });
  }

  async revokeRefreshToken(tokenHash: string) {
    return this.prisma.refreshToken.updateMany({
      where: { tokenHash },
      data: { isRevoked: true },
    });
  }

  async revokeAllUserRefreshTokens(userId: bigint) {
    return this.prisma.refreshToken.updateMany({
      where: { userId },
      data: { isRevoked: true },
    });
  }

  async updatePasswordTx(userId: bigint, newPasswordHash: string, passwordChangedAt: Date) {
    return this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { userId },
        data: {
          passwordHash: newPasswordHash,
          passwordChangedAt,
          updatedAt: new Date(),
        },
      });
      await tx.refreshToken.updateMany({
        where: { userId },
        data: { isRevoked: true },
      });
    });
  }

  // --- Dedicated OTP Table Methods (Atomic & Peppered) ---
  async invalidateUnconsumedOtps(userId: bigint, purpose: string) {
    return this.prisma.authOtp.updateMany({
      where: {
        userId,
        purpose,
        consumedAt: null,
      },
      data: {
        consumedAt: new Date(),
      },
    });
  }

  async updatePasswordChangedAt(userId: bigint, date: Date = new Date()) {
    return this.prisma.user.update({
      where: { userId },
      data: { passwordChangedAt: date },
    });
  }

  async createAuthOtp(data: {
    userId?: bigint;
    email: string;
    purpose: string;
    tokenHash: string;
    expiresAt: Date;
    maxAttempts?: number;
  }) {
    return this.prisma.authOtp.create({
      data: {
        userId: data.userId || null,
        email: data.email.toLowerCase().trim(),
        purpose: data.purpose,
        tokenHash: data.tokenHash,
        expiresAt: data.expiresAt,
        maxAttempts: data.maxAttempts || 5,
        attempts: 0,
      },
    });
  }

  async consumeOtpAtomically(params: {
    tokenHash: string;
    purpose: string;
    email?: string;
  }): Promise<{ success: boolean; otp?: any; reason?: string }> {
    const normalizedEmail = params.email ? params.email.toLowerCase().trim() : null;

    // Atomic update using SELECT ... FOR UPDATE in raw SQL
    const result = await this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE auth_otps
       SET consumed_at = NOW()
       WHERE id = (
         SELECT id FROM auth_otps
         WHERE token_hash = $1
           AND purpose = $2
           AND ($3::text IS NULL OR LOWER(email) = LOWER($3))
           AND consumed_at IS NULL
           AND expires_at > CURRENT_TIMESTAMP
           AND attempts < max_attempts
         ORDER BY id DESC
         LIMIT 1
         FOR UPDATE
       )
       RETURNING id, user_id, email, attempts, max_attempts;`,
      params.tokenHash,
      params.purpose,
      normalizedEmail,
    );

    if (result && result.length > 0) {
      return { success: true, otp: result[0] };
    }

    if (normalizedEmail) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE auth_otps
         SET attempts = attempts + 1
         WHERE LOWER(email) = LOWER($1)
           AND purpose = $2
           AND consumed_at IS NULL
           AND expires_at > CURRENT_TIMESTAMP
           AND attempts < max_attempts;`,
        normalizedEmail,
        params.purpose,
      );

      const existingOtp = await this.prisma.authOtp.findFirst({
        where: {
          email: { equals: normalizedEmail, mode: 'insensitive' },
          purpose: params.purpose,
        },
        orderBy: { id: 'desc' },
      });

      if (existingOtp) {
        if (existingOtp.attempts >= existingOtp.maxAttempts) {
          return { success: false, reason: 'Mã OTP đã bị vô hiệu hóa do thử sai quá 5 lần. Vui lòng yêu cầu mã mới.' };
        }
        if (existingOtp.expiresAt <= new Date()) {
          return { success: false, reason: 'Mã OTP đã hết hạn. Vui lòng yêu cầu mã mới.' };
        }
      }
    }

    return { success: false, reason: 'Mã xác thực không hợp lệ hoặc đã được sử dụng.' };
  }

  async resetPasswordTx(params: {
    userId: bigint;
    newPasswordHash: string;
    otpId?: bigint;
  }) {
    return this.prisma.$transaction(async (tx) => {
      const user = await tx.user.update({
        where: { userId: params.userId },
        data: {
          passwordHash: params.newPasswordHash,
          passwordResetToken: null,
          passwordResetExpiresAt: null,
        },
      });

      if (params.otpId) {
        await tx.authOtp.update({
          where: { id: params.otpId },
          data: { consumedAt: new Date() },
        });
      }

      return user;
    });
  }

  async verifyResetOtpTx(params: {
    tokenHash: string;
    purpose: string;
    email: string;
  }): Promise<{ success: boolean; reason?: string }> {
    const normalizedEmail = params.email.toLowerCase().trim();

    return this.prisma.$transaction(async (tx) => {
      const otps = await tx.$queryRawUnsafe<any[]>(
        `SELECT id, token_hash, attempts, max_attempts, expires_at
         FROM auth_otps
         WHERE LOWER(email) = LOWER($1)
           AND purpose = $2
           AND consumed_at IS NULL
         ORDER BY id DESC
         LIMIT 1
         FOR UPDATE`,
        normalizedEmail,
        params.purpose,
      );

      if (!otps || otps.length === 0) {
        return { success: false, reason: 'Mã OTP không hợp lệ hoặc đã được sử dụng.' };
      }

      const otp = otps[0];
      if (Number(otp.attempts) >= Number(otp.max_attempts)) {
        return { success: false, reason: 'Mã OTP đã bị vô hiệu hóa do thử sai quá nhiều lần.' };
      }
      if (new Date(otp.expires_at) <= new Date()) {
        return { success: false, reason: 'Mã OTP đã hết hạn. Vui lòng yêu cầu mã mới.' };
      }

      if (otp.token_hash !== params.tokenHash) {
        const nextAttempts = Number(otp.attempts) + 1;
        await tx.$executeRawUnsafe(
          `UPDATE auth_otps
           SET attempts = attempts + 1
           WHERE id = $1`,
          otp.id,
        );
        if (nextAttempts >= Number(otp.max_attempts)) {
          return { success: false, reason: 'Mã OTP đã bị vô hiệu hóa do thử sai quá nhiều lần.' };
        }
        return { success: false, reason: 'Mã OTP không hợp lệ hoặc đã được sử dụng.' };
      }

      return { success: true };
    });
  }

  async atomicResetPasswordWithOtpTx(params: {
    tokenHash: string;
    purpose: string;
    email?: string;
    newPasswordHash: string;
  }): Promise<{ success: boolean; userId?: any; reason?: string }> {
    const normalizedEmail = params.email ? params.email.toLowerCase().trim() : null;

    return this.prisma.$transaction(async (tx) => {
      // 1. Pessimistic lock and verify OTP
      const otps = await tx.$queryRawUnsafe<any[]>(
        `SELECT id, user_id, email, attempts, max_attempts, expires_at, consumed_at
         FROM auth_otps
         WHERE token_hash = $1
           AND purpose = $2
           AND ($3::text IS NULL OR LOWER(email) = LOWER($3))
           AND consumed_at IS NULL
         ORDER BY id DESC
         LIMIT 1
         FOR UPDATE`,
        params.tokenHash,
        params.purpose,
        normalizedEmail,
      );

      if (!otps || otps.length === 0) {
        if (normalizedEmail) {
          await tx.$executeRawUnsafe(
            `UPDATE auth_otps
             SET attempts = attempts + 1
             WHERE LOWER(email) = LOWER($1)
               AND purpose = $2
               AND consumed_at IS NULL`,
            normalizedEmail,
            params.purpose,
          );
        }
        return { success: false, reason: 'Mã xác thực không hợp lệ hoặc đã được sử dụng.' };
      }

      const otp = otps[0];
      if (otp.attempts >= otp.max_attempts) {
        return { success: false, reason: 'Mã OTP đã bị vô hiệu hóa do thử sai quá nhiều lần.' };
      }
      if (new Date(otp.expires_at) <= new Date()) {
        return { success: false, reason: 'Mã OTP đã hết hạn. Vui lòng yêu cầu mã mới.' };
      }

      // 2. Consume OTP inside same transaction
      await tx.$executeRawUnsafe(
        `UPDATE auth_otps SET consumed_at = NOW() WHERE id = $1`,
        otp.id,
      );

      // 3. Update User password
      await tx.user.update({
        where: { userId: BigInt(otp.user_id) },
        data: {
          passwordHash: params.newPasswordHash,
          passwordResetToken: null,
          passwordResetExpiresAt: null,
          passwordChangedAt: new Date(),
        },
      });

      // 4. Revoke all refresh tokens
      await tx.refreshToken.updateMany({
        where: { userId: BigInt(otp.user_id), isRevoked: false },
        data: { isRevoked: true },
      });

      return { success: true, userId: otp.user_id };
    });
  }

  async createGoogleUserTx(userData: any, customerProfileData: any) {
    return this.prisma.$transaction(async (tx) => {
      const newUser = await tx.user.create({ data: userData });
      const customerProfile = await tx.customerProfile.create({
        data: { ...customerProfileData, userId: newUser.userId },
      });
      return { newUser, customerProfile };
    });
  }

  async deactivateUserFcmTokens(userId: bigint, token?: string) {
    if (token && token.trim().length > 0) {
      return (this.prisma as any).userFcmToken.updateMany({
        where: {
          userId,
          token: token.trim(),
        },
        data: {
          isActive: false,
          updatedAt: new Date(),
        },
      });
    }
    return (this.prisma as any).userFcmToken.updateMany({
      where: {
        userId,
        isActive: true,
      },
      data: {
        isActive: false,
        updatedAt: new Date(),
      },
    });
  }

  async findByFirebaseUid(firebaseUid: string) {
    return this.prisma.user.findUnique({
      where: { firebaseUid },
    });
  }

  async updatePhoneVerification(
    userId: bigint,
    phoneNumber: string,
    firebaseUid: string,
    verifiedAt: Date,
  ) {
    return this.prisma.user.update({
      where: { userId },
      data: {
        phone: phoneNumber,
        firebaseUid,
        phoneVerifiedAt: verifiedAt,
      },
    });
  }

  async updateProfile(
    userId: bigint,
    data: {
      fullName?: string;
      avatarUrl?: string | null;
      avatarPublicId?: string | null;
      phone?: string;
      phoneVerifiedAt?: Date | null;
      firebaseUid?: string | null;
    },
  ) {
    return this.prisma.user.update({
      where: { userId },
      data: {
        ...(data.fullName !== undefined ? { fullName: data.fullName } : {}),
        ...(data.avatarUrl !== undefined ? { avatarUrl: data.avatarUrl } : {}),
        ...(data.avatarPublicId !== undefined ? { avatarPublicId: data.avatarPublicId } : {}),
        ...(data.phone !== undefined ? { phone: data.phone } : {}),
        ...(data.phoneVerifiedAt !== undefined ? { phoneVerifiedAt: data.phoneVerifiedAt } : {}),
        ...(data.firebaseUid !== undefined ? { firebaseUid: data.firebaseUid } : {}),
      },
      include: {
        customerProfile: { include: { addresses: true } },
        ownedStores: true,
        storeStaffs: { where: { status: 'ACTIVE' }, include: { role: true, store: true } },
        platformMemberships: { where: { status: 'ACTIVE' }, include: { role: true } },
      },
    });
  }

  async findByPhone(phone: string) {
    return this.prisma.user.findFirst({
      where: { phone },
      include: {
        customerProfile: { include: { addresses: true } },
        ownedStores: true,
        storeStaffs: { where: { status: 'ACTIVE' }, include: { role: true, store: true } },
        platformMemberships: { where: { status: 'ACTIVE' }, include: { role: true } },
      },
    });
  }

  async findUserByFirebaseUidWithRelations(firebaseUid: string) {
    return this.prisma.user.findUnique({
      where: { firebaseUid },
      include: {
        customerProfile: { include: { addresses: true } },
        ownedStores: true,
        storeStaffs: { where: { status: 'ACTIVE' }, include: { role: true, store: true } },
        platformMemberships: { where: { status: 'ACTIVE' }, include: { role: true } },
      },
    });
  }

  async registerByPhoneTx(params: {
    userData: {
      username: string;
      fullName: string;
      email?: string | null;
      phone: string;
      phoneVerifiedAt: Date;
      firebaseUid: string;
      status: string;
      passwordHash?: string | null;
    };
    customerProfileData: {
      phone: string;
    };
    refreshTokenData: {
      tokenHash: string;
      expiresAt: Date;
    };
  }) {
    return this.prisma.$transaction(async (tx) => {
      const newUser = await tx.user.create({
        data: params.userData,
      });

      const customerProfile = await tx.customerProfile.create({
        data: {
          ...params.customerProfileData,
          userId: newUser.userId,
        },
      });

      const refreshTokenRecord = await tx.refreshToken.create({
        data: {
          userId: newUser.userId,
          tokenHash: params.refreshTokenData.tokenHash,
          expiresAt: params.refreshTokenData.expiresAt,
        },
      });

      return { newUser, customerProfile, refreshTokenRecord };
    });
  }
}


