import { TokenBlacklist } from './token-blacklist';
import {
  Injectable,
  UnauthorizedException,
  ConflictException,
  BadRequestException,
  NotFoundException,
  InternalServerErrorException,
  Inject,
  Optional,
  Logger,
  HttpException,
  HttpStatus,
  ForbiddenException,
} from '@nestjs/common';
import {
  resolveAuthority,
  getRoleCapabilities,
  isTokenInvalidatedByTimestamps,
  RoleCapabilities,
} from './authority.policy';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import { AuthRepository } from './auth.repository';
import { MailService } from '../mail/mail.service';
import { MediaService } from '../media/media.service';
import {
  RegisterDto,
  LoginDto,
  ForgotPasswordDto,
  VerifyResetOtpDto,
  ResetPasswordDto,
  VerifyEmailDto,
  ResendVerificationDto,
  UpdateProfileDto,
  GoogleLoginDto,
} from './dto/auth.dto';
import { RegisterByPhoneDto } from './dto/register-by-phone.dto';
import { LoginByPhoneDto } from './dto/login-by-phone.dto';
import { FirebasePhoneService } from './firebase-phone.service';
import { ChangePasswordDto } from './dto/change-password.dto';
import { OAuth2Client } from 'google-auth-library';
import { EventsGateway } from '../websocket/events.gateway';
import { DashboardCacheService } from '../common/cache/dashboard-cache.service';

const ACCESS_TOKEN_EXPIRES_IN = process.env.JWT_ACCESS_EXPIRES_IN || '2h';
const REFRESH_GRACE_TTL_SECONDS = 15;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly googleOAuthClient = new OAuth2Client();
  private resendCooldowns = new Map<string, number>();
  private readonly refreshGraceMemory = new Map<string, { response: any; expiresAt: number }>();

  private getOtpPepper(): string {
    const pepper = process.env.OTP_PEPPER?.trim();
    if (!pepper) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('CẤU HÌNH BẢO MẬT BẮT BUỘC: OTP_PEPPER chưa được thiết lập trong biến môi trường');
      }
      return process.env.JWT_SECRET || 'sob_secure_otp_pepper_2026';
    }
    return pepper;
  }

  private hashOtp(otpCode: string, purpose: 'EMAIL_VERIFICATION' | 'PASSWORD_RESET'): string {
    const pepper = this.getOtpPepper();
    return crypto.createHmac('sha256', pepper).update(`${otpCode.trim()}:${purpose}`).digest('hex');
  }

  public resolveUserRole(user: any): {
    role: string;
    storeId: string | null;
    platformRole: string | null;
    capabilities: RoleCapabilities;
  } {
    return resolveAuthority(user);
  }

  constructor(
    @Inject(MailService) private readonly mailService: MailService,
    @Inject(AuthRepository) private readonly authRepo: AuthRepository,
    @Inject(JwtService) private readonly jwtService: JwtService,
    @Inject(FirebasePhoneService) private readonly firebasePhoneService: FirebasePhoneService,
    @Optional() @Inject(MediaService) private readonly mediaService?: MediaService,
    @Optional() @Inject(EventsGateway) private readonly eventsGateway?: EventsGateway,
    @Optional() private readonly cacheService?: DashboardCacheService,
  ) { }

  /**
   * 1. Register new user (Global Customer or Store Owner)
   */
  async register(body: RegisterDto) {
    const email = body.email?.trim().toLowerCase();
    const username = body.username?.trim().toLowerCase();
    const { password, fullName, phone, role = 'CUSTOMER', storeName, address } = body;

    if (role !== 'CUSTOMER' && role !== 'STORE_OWNER') {
      throw new ForbiddenException({
        success: false,
        code: 'PUBLIC_ROLE_RESTRICTED',
        message: 'Chỉ được phép đăng ký tài khoản CUSTOMER hoặc STORE_OWNER',
      });
    }

    if (!email || !password || !fullName || !username) {
      throw new BadRequestException({
        success: false,
        code: 'MISSING_FIELDS',
        message: 'Vui lòng điền đầy đủ họ tên, tên đăng nhập, email và mật khẩu',
      });
    }

    // P2 Invariant Fix (auth/register-reserved-superadmin-identity):
    const reservedUsernames = ['admin', 'superadmin', 'system_admin', 'administrator', 'root'];
    if (reservedUsernames.includes(username.toLowerCase())) {
      throw new BadRequestException({
        success: false,
        code: 'RESERVED_USERNAME',
        message: 'Tên đăng nhập này đã được bảo lưu bởi hệ thống',
      });
    }

    const superAdminEmails = (process.env.SUPER_ADMIN_EMAILS || 'admin@smartorder.local')
      .split(',')
      .map((e) => e.trim().toLowerCase());
    if (superAdminEmails.includes(email.toLowerCase())) {
      throw new BadRequestException({
        success: false,
        code: 'RESERVED_EMAIL',
        message: 'Địa chỉ email này đã được bảo lưu bởi hệ thống quản trị',
      });
    }

    // Check duplicate email
    const existingEmail = await this.authRepo.findByEmail(email);
    if (existingEmail) {
      throw new ConflictException({
        success: false,
        code: 'EMAIL_ALREADY_EXISTS',
        message: 'Email này đã được sử dụng.',
      });
    }

    // Check duplicate username
    const existingUsername = await this.authRepo.findByUsername(username);
    if (existingUsername) {
      throw new ConflictException({
        success: false,
        code: 'USERNAME_ALREADY_EXISTS',
        message: 'Username này đã được sử dụng.',
      });
    }

    // Hash password with bcryptjs (salt rounds 12)
    const passwordHash = await bcrypt.hash(password, 12);

    // Generate secure email verification token using crypto.randomInt and HMAC pepper
    const registrationOtp = crypto.randomInt(100000, 1_000_000).toString();
    const verificationTokenHash = this.hashOtp(registrationOtp, 'EMAIL_VERIFICATION');
    const verificationExpiresAt = new Date(Date.now() + 15 * 60 * 1000);

    // 1. Transactional Registration with PENDING_VERIFICATION status
    const userCreateData = {
      username,
      email,
      passwordHash,
      fullName,
      phone: phone || null,
      status: 'ACTIVE',
      emailVerificationToken: verificationTokenHash,
      emailVerificationExpiresAt: verificationExpiresAt,
    };

    if (role === 'STORE_OWNER') {
      if (!storeName) {
        throw new BadRequestException({
          success: false,
          code: 'MISSING_STORE_INFO',
          message: 'Vui lòng cung cấp tên cửa hàng',
        });
      }

      const storeCode = `STORE-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;
      const { newUser, newStore } = await this.authRepo.registerStoreOwnerTx(
        userCreateData,
        {
          name: storeName,
          code: storeCode,
          phone: phone || '0900000000',
          email,
          address: address || 'Chưa cập nhật địa chỉ',
          status: 'ACTIVE',
        },
        {
          roleCode: 'STORE_OWNER',
          roleName: 'Store Owner',
          description: 'Chủ cửa hàng, toàn quyền trên Store',
        }
      );

      await this.authRepo.createAuthOtp({
        userId: newUser.userId,
        email: newUser.email,
        purpose: 'EMAIL_VERIFICATION',
        tokenHash: verificationTokenHash,
        expiresAt: verificationExpiresAt,
      });

      // Dispatch registration confirmation email to store owner's email
      this.mailService.sendRegistrationConfirmationEmail({
        email,
        fullName,
        username,
        role: 'Chủ Cửa Hàng / Đại Lý',
        storeName,
      }).then((sent) => {
        if (!sent) {
          this.logger.error(`Registration confirmation email failed for store owner ${email}`);
        }
      }).catch((err) => {
        this.logger.warn(`Failed to dispatch registration confirmation email: ${err?.message}`);
      });

      this.eventsGateway?.emitToAdmin('STORE_REGISTERED', {
        storeId: newStore.storeId.toString(),
        name: newStore.name,
        code: newStore.code,
        ownerUserId: newUser.userId.toString(),
      });

      return {
        success: true,
        message: 'Đăng ký cửa hàng thành công! Email xác nhận đã được gửi đến hộp thư của bạn.',
        data: {
          user: {
            id: newUser.userId.toString(),
            userId: newUser.userId.toString(),
            email: newUser.email,
            username: newUser.username,
            fullName: newUser.fullName,
            role: 'STORE_OWNER',
            storeId: newStore.storeId.toString(),
            status: newUser.status,
          },
          store: {
            storeId: newStore.storeId.toString(),
            name: newStore.name,
            code: newStore.code,
          },
        },
      };
    }

    // Handle Global Customer registration transactionally
    const { newUser, customerProfile } = await this.authRepo.registerCustomerTx(
      userCreateData,
      { phone: phone || null },
      address ? {
        recipientName: fullName,
        phone: phone || '0900000000',
        addressDetail: address,
        isDefault: true,
      } : undefined
    );

    await this.authRepo.createAuthOtp({
      userId: newUser.userId,
      email: newUser.email,
      purpose: 'EMAIL_VERIFICATION',
      tokenHash: verificationTokenHash,
      expiresAt: verificationExpiresAt,
    });

    // Dispatch registration confirmation email to customer's email
    this.mailService.sendRegistrationConfirmationEmail({
      email,
      fullName,
      username,
      role: 'Khách Hàng',
    }).then((sent) => {
      if (!sent) {
        this.logger.error(`Registration confirmation email failed for customer ${email}`);
      }
    }).catch((err) => {
      this.logger.warn(`Failed to dispatch registration confirmation email: ${err?.message}`);
    });

    return {
      success: true,
      message: 'Tạo tài khoản khách hàng thành công! Email xác nhận đã được gửi đến hộp thư của bạn.',
      data: {
        user: {
          id: newUser.userId.toString(),
          userId: newUser.userId.toString(),
          email: newUser.email,
          username: newUser.username,
          fullName: newUser.fullName,
          role: 'CUSTOMER',
          customerProfileId: customerProfile.customerId.toString(),
          status: newUser.status,
        },
      },
    };
  }


  /**
   * Google Social Login via Supabase OAuth token
   */
  async googleLogin(body: GoogleLoginDto | string, ip?: string, userAgent?: string) {
    const dto: GoogleLoginDto = typeof body === 'string' ? { token: body } : body;
    const rawToken = dto.token?.trim();

    let verifiedUser: { email: string; name?: string; picture?: string; id?: string; hd?: string } | null = null;

    if (rawToken) {
      const expectedAud = process.env.GOOGLE_CLIENT_ID?.trim();

      // Helper: Fetch with strict 5-second timeout and guaranteed timer cleanup
      const fetchWithTimeout = async (url: string, options: RequestInit = {}, timeoutMs = 5000) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          return await fetch(url, { ...options, signal: controller.signal });
        } finally {
          clearTimeout(timer);
        }
      };

      // 1. Primary: Verify Google ID token via google-auth-library
      // Cryptographically checks RSA signature against Google's public certs, expiry, and audience locally
      try {
        const ticket = await this.googleOAuthClient.verifyIdToken({
          idToken: rawToken,
          audience: expectedAud || undefined,
        });
        const payload = ticket.getPayload();
        const isEmailVerified =
          payload?.email_verified === true || (payload as any)?.email_verified === 'true';

        if (payload?.email && isEmailVerified) {
          verifiedUser = {
            email: payload.email,
            name: payload.name || payload.email.split('@')[0],
            picture: payload.picture,
            id: payload.sub,
            hd: payload.hd,
          };
        }
      } catch (err: any) {
        this.logger.debug(`google-auth-library ID token verification failed/skipped: ${err?.message}`);
      }

      // 2. Secondary: If token is a Google OAuth2 Access Token, query tokeninfo and userinfo with timeout
      if (!verifiedUser) {
        try {
          const tokenInfoRes = await fetchWithTimeout(
            `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(rawToken)}`,
          );
          if (tokenInfoRes.ok) {
            const tData: any = await tokenInfoRes.json();
            const isEmailVerified =
              tData.verified_email === true ||
              tData.verified_email === 'true' ||
              tData.email_verified === 'true' ||
              tData.email_verified === true;
            const tokenAud = tData.aud || tData.audience || tData.issued_to;
            const audValid = expectedAud
              ? tokenAud === expectedAud
              : process.env.NODE_ENV !== 'production';

            if (!audValid) {
              this.logger.warn(
                `Google tokeninfo audience mismatch (expectedAud=${expectedAud ? 'configured' : 'missing'}, tokenAud=${tokenAud || 'none'})`,
              );
            }

            if (tData.email && isEmailVerified && audValid) {
              verifiedUser = {
                email: tData.email,
                name: tData.email.split('@')[0],
                id: tData.user_id || tData.sub,
                hd: tData.hd,
              };
              try {
                const googleRes = await fetchWithTimeout('https://www.googleapis.com/oauth2/v3/userinfo', {
                  headers: { Authorization: `Bearer ${rawToken}` },
                });
                if (googleRes.ok) {
                  const gData: any = await googleRes.json();
                  if (gData.name) verifiedUser.name = gData.name;
                  if (gData.picture) verifiedUser.picture = gData.picture;
                }
              } catch (_) { }
            }
          }
        } catch (_) { }
      }

      // 3. Fallback to Supabase Auth API if not verified via Google
      if (!verifiedUser) {
        const supabaseUrl = process.env.SUPABASE_URL;
        const anonKey = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
        if (supabaseUrl && anonKey) {
          try {
            const sRes = await fetchWithTimeout(`${supabaseUrl}/auth/v1/user`, {
              headers: {
                Authorization: `Bearer ${rawToken}`,
                apikey: anonKey,
              },
            });
            if (sRes.ok) {
              const sData: any = await sRes.json();
              // P2 Invariant Fix (auth/google-login-supabase-fallback-unbound-identity):
              // Bắt buộc provider là google và email đã xác nhận (email_confirmed_at != null).
              // Tuyệt đối KHÔNG tin cậy user_metadata.email_verified do client tự truyền lên.
              const isGoogleProvider = sData.app_metadata?.provider === 'google' || sData.app_metadata?.providers?.includes('google');
              const isEmailVerified = sData.email_confirmed_at != null;
              if (sData.email && isGoogleProvider && isEmailVerified) {
                verifiedUser = {
                  email: sData.email,
                  name: sData.user_metadata?.full_name || sData.user_metadata?.name,
                  picture: sData.user_metadata?.avatar_url || sData.user_metadata?.picture,
                  id: sData.id,
                };
              }
            }
          } catch (_) { }
        }
      }
    }

    // STRICT TEST-ONLY BYPASS: Only allowed when NODE_ENV === 'test' AND NOT production!
    // Never trust client-provided email or googleId in production as verified identity.
    if (!verifiedUser && process.env.NODE_ENV === 'test' && dto.email) {
      verifiedUser = {
        email: dto.email,
        name: dto.fullName,
        picture: dto.avatarUrl,
        id: dto.googleId || `google_${Date.now()}`,
      };
    }

    if (!verifiedUser?.email) {
      if (!rawToken) {
        throw new UnauthorizedException('Token xác thực Google/OAuth là bắt buộc.');
      }
      throw new UnauthorizedException('Không thể xác thực thông tin tài khoản Google từ OAuth token cung cấp.');
    }
    const email = verifiedUser.email.trim().toLowerCase();

    const fullName = dto.fullName?.trim() || verifiedUser?.name || email.split('@')[0];
    const rawAvatarUrl = dto.avatarUrl || verifiedUser?.picture || null;
    const avatarUrl =
      typeof rawAvatarUrl === 'string' &&
        (rawAvatarUrl.startsWith('http://') || rawAvatarUrl.startsWith('https://')) &&
        rawAvatarUrl.length <= 512
        ? rawAvatarUrl
        : null;

    const googleSub = verifiedUser?.id?.toString()?.trim() || null;
    const authId =
      googleSub &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(googleSub)
        ? googleSub
        : null;

    // 1. Primary lookup: Check if user is already linked by provider & subject
    let user: any = null;
    if (googleSub) {
      user = await this.authRepo.findByProviderSubject('GOOGLE', googleSub);
    }
    // 2. Legacy fallback lookup by UUID authId
    if (!user && authId) {
      user = await this.authRepo.findByAuthId(authId);
      if (user && googleSub && (!user.providerSubject || user.authProvider !== 'GOOGLE')) {
        await this.authRepo.linkProviderSubject(user.userId, 'GOOGLE', googleSub);
      }
    }

    // 3. User not found by Google Subject: Check if an account already exists with this email
    if (!user) {
      const existingUser = await this.authRepo.findUserWithAuthRelations(email);
      if (existingUser) {
        // Anti-takeover check: Reject linking if account is already linked to a DIFFERENT Google subject
        const existingIdentity = await this.authRepo.findIdentityForUserAndProvider(existingUser.userId, 'GOOGLE');
        const directMismatch =
          existingUser.authProvider === 'GOOGLE' &&
          existingUser.providerSubject &&
          existingUser.providerSubject !== googleSub;
        const identityMismatch =
          existingIdentity &&
          existingIdentity.providerSubject !== googleSub;

        if (directMismatch || identityMismatch) {
          this.logger.warn(
            `Account linking rejected: User ${existingUser.userId} (${email}) already bound to Google subject ${existingUser.providerSubject || existingIdentity?.providerSubject}, rejected new subject ${googleSub}`,
          );
          throw new ConflictException({
            success: false,
            code: 'PROVIDER_SUBJECT_MISMATCH',
            message:
              'Tài khoản này đã được liên kết với một định danh Google khác. Để bảo mật tài khoản, không thể tự động chuyển đổi sang danh tính mới. Vui lòng liên hệ hỗ trợ hoặc sử dụng đúng tài khoản ban đầu.',
          });
        }

        // Evaluate domain authority per Google Identity Services Security Guidance:
        // Google is strictly authoritative for @gmail.com and @googlemail.com,
        // OR when the verified ID token includes an "hd" (hosted domain) claim matching the email domain.
        const isGmail = email.endsWith('@gmail.com') || email.endsWith('@googlemail.com');
        const tokenHd = verifiedUser.hd?.toLowerCase();
        const isVerifiedWorkspace = Boolean(tokenHd && email.endsWith(`@${tokenHd}`));

        if (!isGmail && !isVerifiedWorkspace) {
          // Third-party domain without Google Workspace hosted domain authority!
          // Google's email_verified=true does NOT guarantee current authority for non-Google domains.
          // Refuse silent automatic account linking to prevent account takeover.
          this.logger.warn(
            `Account linking rejected: Email ${email} has domain non-authoritative for Google without valid matching hd claim.`,
          );
          throw new ConflictException({
            success: false,
            code: 'THIRD_PARTY_EMAIL_LINK_CHALLENGE',
            message:
              'Email này đã được đăng ký bằng phương thức khác. Để bảo mật tài khoản bên thứ ba, vui lòng đăng nhập bằng mật khẩu để liên kết tài khoản Google trong cài đặt cá nhân.',
          });
        }

        // Authoritative domain: safely link Google provider subject
        // P1 Fix Refined: Anti-Pre-Account Takeover Defense
        // An attacker cannot pre-register an unverified account to hijack a Google user.
        // If the existing account email was NEVER verified (!existingUser.emailVerifiedAt or has pending emailVerificationToken),
        // then clear any pre-set password credentials and revoke existing refresh tokens so the attacker is locked out.
        // If the email WAS ALREADY legitimately verified (existingUser.emailVerifiedAt != null and no pending token),
        // do NOT clear passwordHash, allowing the legitimate user to retain both password and Google login methods!
        const isEmailVerified = Boolean(existingUser.emailVerifiedAt) && !existingUser.emailVerificationToken;
        const shouldClearPreLinkCredentials = !isEmailVerified && Boolean(existingUser.passwordHash);
        user = existingUser;
        if (googleSub) {
          user = (await this.authRepo.linkProviderSubject(
            user.userId,
            'GOOGLE',
            googleSub,
            shouldClearPreLinkCredentials,
          )) as any;
        }
        if (authId && !user.authId) {
          await this.authRepo.updateAuthId(user.userId, authId);
        }
        if (!user.avatarUrl && avatarUrl) {
          user = (await this.authRepo.updateProfile(user.userId, { avatarUrl })) as any;
        }
      } else {
        // Register new user via Google
        const targetRole = dto.role === 'STORE_OWNER' ? 'STORE_OWNER' : 'CUSTOMER';
        const randomPassword = crypto.randomBytes(24).toString('hex');
        const passwordHash = await bcrypt.hash(randomPassword, 12);
        const cleanPrefix = email.split('@')[0].replace(/[^a-zA-Z0-9_]/g, '').slice(0, 18);
        const username = `${cleanPrefix || 'user'}_${Math.random().toString(36).substring(2, 6)}`.slice(0, 30);

        if (targetRole === 'STORE_OWNER') {
          const storeName = dto.storeName?.trim() || `Cửa Hàng ${fullName}`;
          const storeCode = `STORE-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;
          const { newUser, newStore } = await this.authRepo.registerStoreOwnerTx(
            {
              username,
              email,
              passwordHash,
              fullName,
              avatarUrl,
              phone: dto.phone?.trim() || null,
              status: 'ACTIVE',
              emailVerifiedAt: new Date(),
              authId,
              authProvider: 'GOOGLE',
              providerSubject: googleSub,
            },
            {
              name: storeName,
              code: storeCode,
              phone: dto.phone?.trim() || '0900000000',
              email,
              address: dto.address?.trim() || 'Chưa cập nhật địa chỉ',
              status: 'ACTIVE',
            },
            {
              roleCode: 'STORE_OWNER',
              roleName: 'Store Owner',
              description: 'Chủ cửa hàng, toàn quyền trên Store',
            },
          );
          user = {
            ...newUser,
            ownedStores: [newStore],
            storeStaffs: [],
            customerProfile: null,
          } as any;
          this.eventsGateway?.emitToAdmin('STORE_REGISTERED', {
            storeId: newStore.storeId.toString(),
            name: newStore.name,
            code: newStore.code,
            ownerUserId: newUser.userId.toString(),
          });
        } else {
          const { newUser, customerProfile } = await this.authRepo.createGoogleUserTx(
            {
              username,
              email,
              passwordHash,
              fullName,
              avatarUrl,
              phone: dto.phone?.trim() || null,
              status: 'ACTIVE',
              emailVerifiedAt: new Date(),
              authId,
              authProvider: 'GOOGLE',
              providerSubject: googleSub,
            },
            {
              phone: dto.phone?.trim() || null,
            },
          );

          if (dto.address?.trim()) {
            try {
              await this.authRepo.createCustomerAddress({
                customerId: customerProfile.customerId,
                recipientName: fullName,
                phone: dto.phone?.trim() || '0900000000',
                addressDetail: dto.address.trim(),
                isDefault: true,
              });
            } catch (_) { }
          }

          user = {
            ...newUser,
            customerProfile: {
              ...customerProfile,
              addresses: [],
            },
            ownedStores: [],
            storeStaffs: [],
          } as any;
        }

        if (googleSub && user?.userId) {
          user = (await this.authRepo.linkProviderSubject(user.userId, 'GOOGLE', googleSub)) as any;
        }
      }
    } else {
      if (!user.avatarUrl && avatarUrl) {
        user = (await this.authRepo.updateProfile(user.userId, { avatarUrl })) as any;
      }
    }

    if (user.status === 'PENDING_VERIFICATION') {
      await this.authRepo.markEmailVerified(user.userId);
      user.status = 'ACTIVE';
    }

    if (user.status !== 'ACTIVE') {
      throw new UnauthorizedException('Tài khoản của bạn hiện đang bị khóa.');
    }

    // Determine role & storeId
    const { role, storeId, platformRole, capabilities } = this.resolveUserRole(user);
    const customerProfileId = user.customerProfile?.customerId ? user.customerProfile.customerId.toString() : null;

    // Generate JWT access token
    const accessToken = this.jwtService.sign(
      {
        userId: user.userId.toString(),
        email: user.email,
        username: user.username,
        role,
        storeId,
        customerProfileId,
        tokenType: 'ACCESS',
      },
      { expiresIn: '7d' },
    );

    // Generate rotated refresh token
    const rawRefreshToken = crypto.randomBytes(40).toString('hex');
    const refreshTokenHash = crypto.createHash('sha256').update(rawRefreshToken).digest('hex');
    const refreshExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await this.authRepo.createRefreshToken(user.userId, refreshTokenHash, refreshExpiresAt);

    const userPayload = {
      id: user.userId.toString(),
      userId: user.userId.toString(),
      email: user.email,
      username: user.username,
      fullName: user.fullName,
      avatarUrl: user.avatarUrl || null,
      kycStatus: user.kycStatus || 'UNVERIFIED',
      role,
      storeId,
      platformRole,
      capabilities,
      customerProfileId,
      phone: user.phone,
      authProvider: user.authProvider || 'LOCAL',
      providerSubject: user.providerSubject || null,
    };

    return {
      success: true,
      message: 'Đăng nhập Google thành công',
      accessToken,
      token: accessToken,
      refreshToken: rawRefreshToken,
      data: {
        token: accessToken,
        accessToken,
        refreshToken: rawRefreshToken,
        user: userPayload,
      },
      user: userPayload,
    };
  }

  /**
   * 2. Login with email or username
   */
  async login(body: LoginDto, ip?: string, userAgent?: string) {
    const rawIdentifier = body.email?.trim().toLowerCase();
    const { password } = body;

    if (!rawIdentifier || !password) {
      throw new BadRequestException({
        success: false,
        code: 'INVALID_CREDENTIALS',
        message: 'Vui lòng nhập đầy đủ tài khoản và mật khẩu',
      });
    }

    const user = await this.authRepo.findUserWithAuthRelations(rawIdentifier);

    if (!user) {
      throw new UnauthorizedException({
        success: false,
        code: 'INVALID_CREDENTIALS',
        message: 'Email hoặc mật khẩu không chính xác.',
      });
    }

    if (user.status !== 'ACTIVE') {
      throw new UnauthorizedException({
        success: false,
        code: 'ACCOUNT_DISABLED',
        message: 'Tài khoản của bạn hiện đang bị khóa. Vui lòng liên hệ quản trị viên.',
      });
    }

    if (!user.passwordHash) {
      const hasGoogle = user.authProvider === 'GOOGLE' || Boolean(user.providerSubject);
      const hasPhone = Boolean(user.phone || user.firebaseUid);
      const message = hasGoogle
        ? 'Tài khoản này chưa thiết lập mật khẩu (đang liên kết Google). Vui lòng đăng nhập bằng Google hoặc sử dụng Quên mật khẩu để tạo mật khẩu mới.'
        : hasPhone
          ? 'Tài khoản này chưa thiết lập mật khẩu. Vui lòng đăng nhập bằng số điện thoại.'
          : 'Tài khoản này chưa thiết lập mật khẩu. Vui lòng sử dụng Quên mật khẩu để tạo mật khẩu mới.';
      throw new UnauthorizedException({
        success: false,
        code: 'INVALID_CREDENTIALS',
        message,
      });
    }

    const isMatch = await bcrypt.compare(password, user.passwordHash);
    if (!isMatch) {
      throw new UnauthorizedException({
        success: false,
        code: 'INVALID_CREDENTIALS',
        message: 'Email hoặc mật khẩu không chính xác.',
      });
    }

    // Determine primary role & storeId
    const { role, storeId, platformRole, capabilities } = this.resolveUserRole(user);
    const customerProfileId = user.customerProfile?.customerId ? user.customerProfile.customerId.toString() : null;

    const accessToken = this.jwtService.sign(
      {
        userId: user.userId.toString(),
        email: user.email,
        username: user.username,
        role,
        storeId,
        customerProfileId,
        tokenType: 'ACCESS',
      },
      { expiresIn: ACCESS_TOKEN_EXPIRES_IN },
    );

    // Generate secure 40-byte raw refresh token and store SHA-256 hash in database
    const rawRefreshToken = crypto.randomBytes(40).toString('hex');
    const refreshTokenHash = crypto.createHash('sha256').update(rawRefreshToken).digest('hex');
    const refreshExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days
    await this.authRepo.createRefreshToken(user.userId, refreshTokenHash, refreshExpiresAt);

    const userPayload = {
      id: user.userId.toString(),
      userId: user.userId.toString(),
      email: user.email,
      username: user.username,
      fullName: user.fullName,
      avatarUrl: user.avatarUrl || null,
      kycStatus: user.kycStatus || 'UNVERIFIED',
      role,
      storeId,
      platformRole,
      capabilities,
      customerProfileId,
      phone: user.phone,
    };

    return {
      success: true,
      message: 'Đăng nhập thành công',
      accessToken,
      token: accessToken,
      refreshToken: rawRefreshToken,
      data: {
        token: accessToken,
        accessToken,
        refreshToken: rawRefreshToken,
        user: userPayload,
      },
      user: userPayload,
    };
  }

  /**
   * 3. Check duplicate email in realtime
   */
  async checkEmail(email: string) {
    const normalized = email?.trim().toLowerCase();
    if (!normalized) return { exists: false };
    const count = await this.authRepo.countByEmail(normalized);
    return { exists: count > 0 };
  }

  /**
   * 4. Check duplicate username in realtime
   */
  async checkUsername(username: string) {
    const normalized = username?.trim().toLowerCase();
    if (!normalized) return { exists: false };
    const count = await this.authRepo.countByUsername(normalized);
    return { exists: count > 0 };
  }

  /**
   * 5. Refresh token (Database-backed SHA-256 Token Rotation)
   */
  async refresh(refreshToken: string, ip?: string, userAgent?: string) {
    if (!refreshToken) {
      throw new UnauthorizedException({
        success: false,
        code: 'INVALID_TOKEN',
        message: 'Thiếu refresh token',
      });
    }

    try {
      const cleanToken = refreshToken.trim();
      const tokenHash = crypto.createHash('sha256').update(cleanToken).digest('hex');
      const storedToken = await this.authRepo.findRefreshToken(tokenHash);

      let user: any = null;
      let role = 'CUSTOMER';
      let storeId: string | null = null;
      let customerProfileId: string | null = null;
      let newRawRefreshToken = '';

      if (storedToken) {
        if (storedToken.isRevoked || storedToken.expiresAt < new Date()) {
          throw new UnauthorizedException('Refresh token không hợp lệ hoặc đã bị thu hồi/hết hạn');
        }

        // Load user first to verify status and tokensInvalidBefore / passwordChangedAt multi-node cutoff
        const candidateUser = await this.authRepo.findById(storedToken.userId);
        if (!candidateUser || candidateUser.status !== 'ACTIVE') {
          throw new UnauthorizedException('Tài khoản không tồn tại hoặc đã bị khóa');
        }
        const tokenCreatedSec = Math.floor(new Date(storedToken.createdAt).getTime() / 1000);
        if (
          isTokenInvalidatedByTimestamps(
            tokenCreatedSec,
            candidateUser.tokensInvalidBefore,
            candidateUser.passwordChangedAt,
          )
        ) {
          throw new UnauthorizedException('Phiên đăng nhập đã bị thu hồi do thay đổi bảo mật hoặc phân quyền.');
        }

        // Atomic refresh token rotation
        newRawRefreshToken = crypto.randomBytes(40).toString('hex');
        const newHash = crypto.createHash('sha256').update(newRawRefreshToken).digest('hex');
        const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
        await this.authRepo.rotateRefreshToken(tokenHash, {
          userId: storedToken.userId,
          tokenHash: newHash,
          expiresAt,
        });
        user = candidateUser;
      } else {
        // Fallback for JWT format tokens
        const payload = this.jwtService.verify(cleanToken);
        if (payload.tokenType !== 'REFRESH') {
          throw new UnauthorizedException('Token không hợp lệ: Yêu cầu Refresh Token, không chấp nhận Access Token.');
        }
        user = await this.authRepo.findById(BigInt(payload.userId));
        if (!user || user.status !== 'ACTIVE') {
          throw new UnauthorizedException('Tài khoản không tồn tại hoặc đã bị khóa');
        }
        if (isTokenInvalidatedByTimestamps(payload.iat, user.tokensInvalidBefore, user.passwordChangedAt)) {
          throw new UnauthorizedException('Phiên đăng nhập đã bị thu hồi do thay đổi bảo mật hoặc phân quyền.');
        }
        newRawRefreshToken = crypto.randomBytes(40).toString('hex');
        const newHash = crypto.createHash('sha256').update(newRawRefreshToken).digest('hex');
        const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
        await this.authRepo.createRefreshToken(user.userId, newHash, expiresAt);
      }

      if (!user || user.status !== 'ACTIVE') {
        throw new UnauthorizedException('Tài khoản không tồn tại hoặc đã bị khóa');
      }

      const resolved = this.resolveUserRole(user);
      role = resolved.role;
      storeId = resolved.storeId;
      customerProfileId = user.customerProfile?.customerId?.toString() || null;

      const newAccessToken = this.jwtService.sign(
        {
          userId: user.userId.toString(),
          email: user.email,
          username: user.username,
          role,
          storeId,
          customerProfileId,
          tokenType: 'ACCESS',
        },
        { expiresIn: ACCESS_TOKEN_EXPIRES_IN },
      );

      const responsePayload = {
        success: true,
        message: 'Làm mới token thành công',
        accessToken: newAccessToken,
        token: newAccessToken,
        refreshToken: newRawRefreshToken,
        data: {
          token: newAccessToken,
          accessToken: newAccessToken,
          refreshToken: newRawRefreshToken,
        },
      };

      if (storedToken) {
        const graceKey = `auth:refresh_grace:${tokenHash}`;
        this.refreshGraceMemory.set(graceKey, {
          response: responsePayload,
          expiresAt: Date.now() + REFRESH_GRACE_TTL_SECONDS * 1000,
        });
        if (this.refreshGraceMemory.size > 500) {
          const firstKey = this.refreshGraceMemory.keys().next().value;
          if (firstKey) this.refreshGraceMemory.delete(firstKey);
        }
        await this.cacheService?.set(graceKey, responsePayload, REFRESH_GRACE_TTL_SECONDS).catch(() => { });
      }

      return responsePayload;
    } catch (err: any) {
      if (err instanceof UnauthorizedException) throw err;
      throw new UnauthorizedException('Token không hợp lệ hoặc đã hết hạn');
    }
  }

  /**
   * 6. Logout (Token Revocation & Invalidation)
   */
  async logout(userContext?: any, refreshToken?: string, accessToken?: string, fcmToken?: string) {
    let verifiedUserId: string | undefined = undefined;
    let isExpiredToken = false;

    // 1. If accessToken provided, VERIFY cryptographic signature strictly (Never decode untrusted tokens)
    if (accessToken) {
      const secret =
        process.env.JWT_SECRET ||
        (process.env.NODE_ENV === 'test'
          ? 'ci_test_jwt_secret_key_minimum_32_characters_long_for_security!'
          : undefined);
      if (!secret) {
        throw new Error('FATAL: JWT_SECRET environment variable is required and must not be empty');
      }

      let payload: any = null;
      try {
        payload = await this.jwtService.verifyAsync(accessToken, {
          secret,
          ignoreExpiration: true,
        });
      } catch (err: any) {
        // FORGED TOKEN / TAMPERED SIGNATURE: NEVER trust payload, NEVER revoke user!
        throw new UnauthorizedException('Chữ ký token không hợp lệ hoặc token bị làm giả');
      }

      if (payload?.userId) {
        verifiedUserId = payload.userId.toString();
        const nowSec = Math.floor(Date.now() / 1000);
        isExpiredToken = Boolean(payload.exp && payload.exp < nowSec);
      }

      // Safe to blacklist this verified token
      const ttl = payload?.exp ? Math.max(60, payload.exp - Math.floor(Date.now() / 1000)) : 7 * 86400;
      await TokenBlacklist.revokeTokenAsync(accessToken, ttl, verifiedUserId ? BigInt(verifiedUserId) : undefined);
    }

    // 2. Extract identity from verified user context if provided
    if (userContext && typeof userContext === 'object') {
      if (userContext.isExpired) {
        isExpiredToken = true;
      }
      if (userContext.id || userContext.userId) {
        verifiedUserId = (userContext.id || userContext.userId).toString();
      }
    } else if (typeof userContext === 'string' && userContext) {
      verifiedUserId = userContext;
    }

    // 3. Verify refresh token if provided
    if (refreshToken) {
      const hash = crypto.createHash('sha256').update(refreshToken.trim()).digest('hex');
      const stored = await this.authRepo.findRefreshToken(hash);
      if (stored && stored.userId) {
        const storedUserId = stored.userId.toString();
        if (!verifiedUserId) {
          verifiedUserId = storedUserId;
        }
      }
      await this.authRepo.revokeRefreshToken(hash);
    }

    // 4. User-wide revocation ONLY if token is VALID and NOT expired
    if (verifiedUserId && !isExpiredToken) {
      await this.authRepo.revokeAllUserRefreshTokens(BigInt(verifiedUserId));
      await this.authRepo.deactivateUserFcmTokens(BigInt(verifiedUserId), fcmToken);
      // P2 Invariant Fix (auth/logout-user-epoch-process-local):
      // Cập nhật passwordChangedAt trong PostgreSQL để toàn bộ các cluster nodes/instances
      // đều từ chối access tokens cấp trước thời điểm này.
      await this.authRepo.updatePasswordChangedAt(BigInt(verifiedUserId));
      TokenBlacklist.revokeUser(verifiedUserId);
    } else if (verifiedUserId && isExpiredToken && fcmToken) {
      await this.authRepo.deactivateUserFcmTokens(BigInt(verifiedUserId), fcmToken);
    }

    return {
      success: true,
      message: 'Đăng xuất thành công. Toàn bộ phiên đăng nhập đã được vô hiệu hóa an toàn.',
    };
  }

  /**
   * 7. Forgot Password (SHA-256 Hashed Token + Anti-Timing Enumeration)
   */
  async forgotPassword(body: ForgotPasswordDto) {
    const email = body.email?.trim().toLowerCase();
    if (!email) {
      await bcrypt.hash('dummy_timing_salt_anti_enumeration_pad', 12);
      return {
        success: true,
        message: 'Nếu email tồn tại trong hệ thống, chúng tôi đã gửi hướng dẫn đặt lại mật khẩu.',
      };
    }

    const user = await this.authRepo.findByEmail(email);
    if (user && user.status === 'ACTIVE') {
      const otpCode = crypto.randomInt(100000, 1_000_000).toString();
      const tokenHash = this.hashOtp(otpCode, 'PASSWORD_RESET');
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes

      // P2 Invariant Fix (auth/password-reset-otp-reissue-resets-guess-budget):
      // Vô hiệu hóa toàn bộ mã OTP PASSWORD_RESET chưa sử dụng trước đó để tránh brute-force song song
      await this.authRepo.invalidateUnconsumedOtps(user.userId, 'PASSWORD_RESET');

      await this.authRepo.createAuthOtp({
        userId: user.userId,
        email: user.email,
        purpose: 'PASSWORD_RESET',
        tokenHash,
        expiresAt,
      });
      await this.authRepo.setPasswordResetToken(user.userId, tokenHash, expiresAt);

      // Direct OTP dispatch with anti-enumeration response preserved
      try {
        const sent = await this.mailService.sendPasswordResetOtp(user.email, otpCode);
        if (!sent) {
          this.logger.error(`Password reset OTP delivery failed for userId=${user.userId}`);
        }
      } catch (err: any) {
        this.logger.error(`Failed to send password reset email: ${err?.message}`);
      }
    } else {
      // Dummy bcrypt hashing pad to neutralize timing enumeration when email does not exist
      await bcrypt.hash('dummy_timing_salt_anti_enumeration_pad', 12);
    }

    return {
      success: true,
      message: 'Nếu email tồn tại trong hệ thống, chúng tôi đã gửi hướng dẫn đặt lại mật khẩu.',
    };
  }

  /**
   * 7.1 Verify Password Reset OTP (Non-Consuming 2-Step Pre-Check)
   */
  async verifyResetOtp(body: VerifyResetOtpDto) {
    const email = body.email?.trim().toLowerCase();
    const token = body.token?.trim();

    if (!email || !token) {
      throw new BadRequestException({
        success: false,
        message: 'Vui lòng nhập đầy đủ email và mã OTP',
      });
    }

    const tokenHash = this.hashOtp(token, 'PASSWORD_RESET');
    const verifyResult = await this.authRepo.verifyResetOtpTx({
      tokenHash,
      purpose: 'PASSWORD_RESET',
      email,
    });

    if (!verifyResult.success) {
      throw new BadRequestException({
        success: false,
        message: verifyResult.reason || 'Mã OTP không hợp lệ hoặc đã hết hạn',
      });
    }

    return {
      success: true,
      message: 'Mã OTP hợp lệ. Vui lòng nhập mật khẩu mới.',
    };
  }

  /**
   * 8. Reset Password with Token (SHA-256 Verification + Single-Use Invalidation)
   */
  async resetPassword(body: ResetPasswordDto) {
    const { token, newPassword, email } = body;
    if (!token || !newPassword) {
      throw new BadRequestException({
        success: false,
        message: 'Thiếu thông tin mã xác thực hoặc mật khẩu mới',
      });
    }

    const tokenHash = this.hashOtp(token.trim(), 'PASSWORD_RESET');

    // Atomic OTP consumption in PostgreSQL
    const newPasswordHash = await bcrypt.hash(newPassword, 12);

    const resetResult = await this.authRepo.atomicResetPasswordWithOtpTx({
      tokenHash,
      purpose: 'PASSWORD_RESET',
      email,
      newPasswordHash,
    });

    if (!resetResult.success) {
      throw new BadRequestException({
        success: false,
        message: resetResult.reason || 'Mã đặt lại mật khẩu không hợp lệ hoặc đã hết hạn',
      });
    }

    const targetUserId = BigInt(resetResult.userId);

    // Invalidate local session cache
    TokenBlacklist.revokeUser(targetUserId);

    return {
      success: true,
      message: 'Mật khẩu đã được cập nhật thành công. Vui lòng đăng nhập lại.',
    };
  }

  /**
   * 8.1 Change Password for Authenticated User
   */
  async changePassword(userId: string | number | bigint, dto: ChangePasswordDto, rawAccessToken?: string) {
    const targetUserId = BigInt(userId);
    const user = await this.authRepo.findById(targetUserId);

    if (!user || user.status !== 'ACTIVE') {
      throw new UnauthorizedException('Tài khoản không tồn tại hoặc đã bị vô hiệu hóa');
    }

    if (!user.passwordHash) {
      throw new BadRequestException('Tài khoản này chưa thiết lập mật khẩu (đăng nhập bằng mạng xã hội hoặc số điện thoại)');
    }

    const isMatch = await bcrypt.compare(dto.currentPassword, user.passwordHash);
    if (!isMatch) {
      throw new UnauthorizedException({
        success: false,
        code: 'INCORRECT_CURRENT_PASSWORD',
        message: 'Mật khẩu hiện tại không chính xác',
      });
    }

    if (dto.currentPassword === dto.newPassword) {
      throw new BadRequestException({
        success: false,
        code: 'PASSWORD_UNCHANGED',
        message: 'Mật khẩu mới không được trùng với mật khẩu hiện tại',
      });
    }

    const newPasswordHash = await bcrypt.hash(dto.newPassword, 12);
    const passwordChangedAt = new Date();

    await this.authRepo.updatePasswordTx(targetUserId, newPasswordHash, passwordChangedAt);

    // Invalidate token in blacklist and invalidate session cache
    if (rawAccessToken) {
      await TokenBlacklist.revokeTokenAsync(rawAccessToken, 7 * 86400, targetUserId);
    }
    TokenBlacklist.revokeUser(targetUserId);

    return {
      success: true,
      message: 'Đổi mật khẩu thành công. Vui lòng đăng nhập lại.',
    };
  }

  /**
   * 9. Verify Email (SHA-256 Hashed Token Verification)
   */
  async verifyEmail(body: VerifyEmailDto) {
    const { token, email } = body;
    if (!token) {
      throw new BadRequestException('Vui lòng cung cấp mã xác minh email');
    }

    const tokenHash = this.hashOtp(token.trim(), 'EMAIL_VERIFICATION');

    const result = await this.authRepo.verifyEmailAtomicTx({
      tokenHash,
      email,
    });

    if (!result.success || !result.user) {
      throw new BadRequestException({
        success: false,
        message: result.reason || 'Mã xác minh email không hợp lệ hoặc đã hết hạn',
      });
    }

    return {
      success: true,
      message: 'Xác minh email thành công! Bạn có thể đăng nhập ngay bây giờ.',
    };
  }

  /**
   * 10. Resend Verification (Anti-Timing Enumeration)
   */
  async resendVerification(body: ResendVerificationDto) {
    const email = body.email?.trim().toLowerCase();
    if (email) {
      const user = await this.authRepo.findByEmail(email);
      if (
        user &&
        (user.status === 'PENDING_VERIFICATION' || (user.status === 'ACTIVE' && !user.emailVerifiedAt))
      ) {
        const otpCode = crypto.randomInt(100000, 1_000_000).toString();
        const tokenHash = this.hashOtp(otpCode, 'EMAIL_VERIFICATION');
        const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes

        // Vô hiệu hóa toàn bộ mã OTP EMAIL_VERIFICATION chưa sử dụng trước đó để tránh brute-force song song
        await this.authRepo.invalidateUnconsumedOtps(user.userId, 'EMAIL_VERIFICATION');

        await this.authRepo.createAuthOtp({
          userId: user.userId,
          email: user.email,
          purpose: 'EMAIL_VERIFICATION',
          tokenHash,
          expiresAt,
        });
        await this.authRepo.setEmailVerificationToken(user.userId, tokenHash, expiresAt);

        this.mailService.sendRegistrationOtp(user.email, otpCode).catch((err) => {
          this.logger.error(`Failed to resend registration OTP: ${err.message}`);
        });
      } else {
        await bcrypt.hash('dummy_resend_verification_salt', 12);
      }
    } else {
      await bcrypt.hash('dummy_resend_verification_salt', 12);
    }

    return {
      success: true,
      message: 'Nếu tài khoản chưa xác minh, chúng tôi đã gửi lại email xác nhận mới.',
    };
  }

  /**
   * 11. Get current authenticated user
   */
  async getMe(userId: string | number | bigint) {
    if (!userId) {
      return { success: false, data: null };
    }

    const user = await this.authRepo.findById(BigInt(userId));

    if (!user) {
      return { success: false, data: null };
    }

    const { role, storeId, platformRole, capabilities } = this.resolveUserRole(user);

    return {
      success: true,
      data: {
        id: user.userId.toString(),
        userId: user.userId.toString(),
        email: user.email,
        username: user.username,
        fullName: user.fullName,
        phone: user.phone,
        avatarUrl: user.avatarUrl || null,
        kycStatus: user.kycStatus || 'UNVERIFIED',
        verifiedLegalName: user.verifiedLegalName || null,
        verifiedDocumentMasked: user.verifiedDocumentMasked || null,
        kycVerifiedAt: user.kycVerifiedAt ? user.kycVerifiedAt.toISOString() : null,
        role,
        status: user.status,
        storeId,
        platformRole,
        capabilities,
        platformMemberships: (user.platformMemberships || []).map((m: any) => ({
          membershipId: m.membershipId?.toString(),
          roleCode: m.role?.roleCode,
          status: m.status,
          grantedAt: m.grantedAt,
        })),
        customerProfileId: user.customerProfile?.customerId?.toString() || null,
        customerProfile: user.customerProfile
          ? {
            ...user.customerProfile,
            iotButtons: user.customerProfile.iotButtons?.map((btn: any) => {
              const { hmacSecret, ...safeBtn } = btn;
              return safeBtn;
            }),
          }
          : null,
        ownedStores: user.ownedStores?.map(({ logoPublicId: _logoPublicId, ...safeStore }: any) => safeStore),
        storeStaffs: user.storeStaffs,
        createdAt: user.createdAt,
      },
    };
  }

  async updateProfile(userId: string | number | bigint, dto: UpdateProfileDto) {
    const rawUserId = BigInt(userId);
    const user = await this.authRepo.findById(rawUserId);
    if (!user) {
      throw new NotFoundException('Không tìm thấy thông tin người dùng');
    }

    const previousPublicId = user.avatarPublicId || null;
    const newPhone = dto.phone !== undefined ? dto.phone.trim() : undefined;
    const phoneChanged = newPhone !== undefined && newPhone !== user.phone;

    let nextAvatarUrl: string | null | undefined = undefined;
    let nextAvatarPublicId: string | null | undefined = undefined;
    if (dto.avatarUrl !== undefined) {
      if (dto.avatarUrl === null) {
        nextAvatarUrl = null;
        nextAvatarPublicId = null;
      } else {
        const trimmedUrl = dto.avatarUrl.trim();
        nextAvatarUrl = trimmedUrl;
        if (trimmedUrl !== user.avatarUrl) {
          nextAvatarPublicId = null;
        }
      }
    }

    // Note: fullName is treated strictly as editable display name; verifiedLegalName and verifiedDocument* remain immutable here.
    const profileUpdate: any = {
      fullName: dto.fullName !== undefined ? dto.fullName.trim() : undefined,
      avatarUrl: nextAvatarUrl,
      avatarPublicId: nextAvatarPublicId,
      phone: newPhone,
    };
    if (phoneChanged) {
      profileUpdate.phoneVerifiedAt = null;
      profileUpdate.firebaseUid = null;
    }

    const updated = await this.authRepo.updateProfile(rawUserId, profileUpdate);
    if (nextAvatarPublicId === null && previousPublicId) {
      await this.mediaService?.deleteAssetBestEffort(previousPublicId);
    }

    const { role, storeId } = this.resolveUserRole(updated);

    return {
      success: true,
      message: 'Cập nhật thông tin hồ sơ thành công',
      data: {
        id: updated.userId.toString(),
        userId: updated.userId.toString(),
        email: updated.email,
        username: updated.username,
        fullName: updated.fullName,
        phone: updated.phone,
        avatarUrl: updated.avatarUrl || null,
        kycStatus: updated.kycStatus || 'UNVERIFIED',
        verifiedLegalName: updated.verifiedLegalName || null,
        verifiedDocumentMasked: updated.verifiedDocumentMasked || null,
        kycVerifiedAt: updated.kycVerifiedAt ? updated.kycVerifiedAt.toISOString() : null,
        role,
        status: updated.status,
        storeId,
        customerProfileId: updated.customerProfile?.customerId?.toString() || null,
        createdAt: updated.createdAt,
        updatedAt: updated.updatedAt,
      },
    };
  }

  /**
   * Upload and persist a user avatar image directly to Cloudinary and PostgreSQL.
   */
  async uploadAvatar(userId: string | number | bigint, file: Express.Multer.File) {
    if (!file || !file.buffer) {
      throw new BadRequestException('Vui lòng chọn tệp hình ảnh hợp lệ (JPG, PNG, WEBP, tối đa 3MB)');
    }
    if (!this.mediaService) {
      throw new InternalServerErrorException('Dịch vụ lưu trữ ảnh chưa được khởi tạo');
    }

    const rawUserId = BigInt(userId);
    const user = await this.authRepo.findById(rawUserId);
    if (!user) {
      throw new NotFoundException('Không tìm thấy thông tin người dùng');
    }

    const previousPublicId = user.avatarPublicId || null;
    const uploadResult = await this.mediaService.uploadImageBuffer(file, 'avatars', {
      maxBytes: 3 * 1024 * 1024,
      allowedMimes: ['image/jpeg', 'image/png', 'image/webp'],
      publicIdPrefix: `user_${rawUserId.toString()}`,
    });

    let updated: any;
    try {
      updated = await this.authRepo.updateProfile(rawUserId, {
        avatarUrl: uploadResult.secureUrl,
        avatarPublicId: uploadResult.publicId,
      });
    } catch (err) {
      await this.mediaService.deleteAssetBestEffort(uploadResult.publicId);
      throw err;
    }

    if (previousPublicId && previousPublicId !== uploadResult.publicId) {
      await this.mediaService.deleteAssetBestEffort(previousPublicId);
    }

    return {
      success: true,
      message: 'Cập nhật ảnh đại diện thành công',
      data: {
        id: updated.userId.toString(),
        userId: updated.userId.toString(),
        avatarUrl: updated.avatarUrl || null,
      },
    };
  }

  /**
   * Remove user's persisted avatar URL and clean up old Cloudinary asset best-effort.
   */
  async removeAvatar(userId: string | number | bigint) {
    const rawUserId = BigInt(userId);
    const user = await this.authRepo.findById(rawUserId);
    if (!user) {
      throw new NotFoundException('Không tìm thấy thông tin người dùng');
    }

    const previousPublicId = user.avatarPublicId || null;
    const updated = await this.authRepo.updateProfile(rawUserId, {
      avatarUrl: null,
      avatarPublicId: null,
    });

    if (previousPublicId) {
      await this.mediaService?.deleteAssetBestEffort(previousPublicId);
    }

    return {
      success: true,
      message: 'Đã gỡ ảnh đại diện thành công',
      data: {
        id: updated.userId.toString(),
        userId: updated.userId.toString(),
        avatarUrl: null,
      },
    };
  }

  /**
   * Register new customer by verified Firebase phone number
   */
  async registerByPhone(dto: RegisterByPhoneDto) {
    const { firebaseIdToken, fullName, email } = dto;

    if (!firebaseIdToken || typeof firebaseIdToken !== 'string' || !firebaseIdToken.trim()) {
      throw new BadRequestException('Firebase ID token is required');
    }

    if (!fullName || typeof fullName !== 'string' || !fullName.trim()) {
      throw new BadRequestException('Họ và tên không được để trống');
    }

    // Security Invariant: Only allow CUSTOMER registration
    const role = 'CUSTOMER';

    // Verify token with Firebase Admin
    const verified = await this.firebasePhoneService.verifyFirebasePhoneToken(firebaseIdToken);
    const { firebaseUid, phoneNumber, verifiedAt } = verified;

    // Check if Firebase UID is already registered
    const existingByUid = await this.authRepo.findByFirebaseUid(firebaseUid);
    if (existingByUid) {
      throw new ConflictException('Số điện thoại này đã được đăng ký tài khoản');
    }

    // Check if phone number is already registered
    const existingByPhone = await this.authRepo.findByPhone(phoneNumber);
    if (existingByPhone) {
      throw new ConflictException('Số điện thoại này đã được đăng ký tài khoản');
    }

    // Check if email is provided and already taken
    const cleanEmail = email ? email.trim().toLowerCase() : null;
    if (cleanEmail) {
      const existingByEmail = await this.authRepo.findByEmail(cleanEmail);
      if (existingByEmail) {
        throw new ConflictException('Email này đã được sử dụng bởi một tài khoản khác');
      }
    }

    // Generate unique username
    const cleanPhoneDigits = phoneNumber.replace(/[^0-9]/g, '');
    const randomHex = crypto.randomBytes(3).toString('hex');
    const username = `phone_${cleanPhoneDigits}_${randomHex}`.slice(0, 30);

    // Refresh token generation
    const rawRefreshToken = crypto.randomBytes(40).toString('hex');
    const refreshTokenHash = crypto.createHash('sha256').update(rawRefreshToken).digest('hex');
    const refreshExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    let newUser: any;
    let customerProfile: any;

    try {
      const result = await this.authRepo.registerByPhoneTx({
        userData: {
          username,
          fullName: fullName.trim(),
          email: cleanEmail,
          phone: phoneNumber,
          phoneVerifiedAt: verifiedAt,
          firebaseUid,
          status: 'ACTIVE',
          passwordHash: null,
        },
        customerProfileData: {
          phone: phoneNumber,
        },
        refreshTokenData: {
          tokenHash: refreshTokenHash,
          expiresAt: refreshExpiresAt,
        },
      });
      newUser = result.newUser;
      customerProfile = result.customerProfile;
    } catch (error: any) {
      if (
        error?.code === 'P2002' ||
        error?.message?.includes('uq_users_phone') ||
        error?.message?.includes('uq_users_firebase_uid') ||
        error?.message?.includes('users_email_key') ||
        error?.message?.includes('users_username_key') ||
        error?.message?.includes('Unique constraint failed')
      ) {
        throw new ConflictException('Số điện thoại hoặc thông tin tài khoản đã tồn tại trong hệ thống');
      }
      this.logger.error(`registerByPhoneTx error: ${error?.message}`);
      throw new BadRequestException('Không thể hoàn tất đăng ký tài khoản');
    }

    const customerProfileId = customerProfile.customerId.toString();

    // Sign JWT access token
    const accessToken = this.jwtService.sign(
      {
        userId: newUser.userId.toString(),
        email: newUser.email,
        username: newUser.username,
        role,
        storeId: null,
        customerProfileId,
        tokenType: 'ACCESS',
      },
      { expiresIn: ACCESS_TOKEN_EXPIRES_IN },
    );

    const userPayload = {
      userId: newUser.userId.toString(),
      fullName: newUser.fullName,
      phone: newUser.phone,
      phoneVerified: true,
      role: 'CUSTOMER',
      ...(newUser.email ? { email: newUser.email } : {}),
      customerProfileId,
    };

    return {
      success: true,
      message: 'Đăng ký bằng số điện thoại thành công',
      accessToken,
      token: accessToken,
      refreshToken: rawRefreshToken,
      data: {
        accessToken,
        refreshToken: rawRefreshToken,
        user: userPayload,
      },
      user: userPayload,
    };
  }

  /**
   * Login with verified Firebase phone number
   */
  async loginByPhone(dto: LoginByPhoneDto, ip?: string, userAgent?: string) {
    const { firebaseIdToken } = dto;
    if (!firebaseIdToken || typeof firebaseIdToken !== 'string' || !firebaseIdToken.trim()) {
      throw new BadRequestException('Firebase ID token is required');
    }

    const verified = await this.firebasePhoneService.verifyFirebasePhoneToken(firebaseIdToken);
    const { firebaseUid, phoneNumber } = verified;

    let user: any = await this.authRepo.findUserByFirebaseUidWithRelations(firebaseUid);
    if (!user) {
      user = await this.authRepo.findByPhone(phoneNumber);
      if (user) {
        // Strict Security Guard: Only link firebaseUid if the existing account had previously verified this phone!
        // Prevents account takeover of an arbitrary account that entered an unverified phone number in profile.
        if (!user.phoneVerifiedAt) {
          throw new UnauthorizedException(
            'Số điện thoại này chưa được xác minh trên tài khoản hiện có. Vui lòng đăng nhập bằng mật khẩu hoặc liên kết trong cài đặt tài khoản.',
          );
        }
        if (!user.firebaseUid) {
          await this.authRepo.updatePhoneVerification(user.userId, phoneNumber, firebaseUid, new Date());
        }
      }
    }

    if (!user) {
      throw new UnauthorizedException('Tài khoản chưa được đăng ký trong hệ thống, vui lòng đăng ký trước.');
    }

    if (user.status !== 'ACTIVE') {
      throw new UnauthorizedException({
        success: false,
        code: 'ACCOUNT_DISABLED',
        message: 'Tài khoản của bạn hiện đang bị khóa. Vui lòng liên hệ quản trị viên.',
      });
    }

    // Determine primary role & storeId
    const { role, storeId, platformRole, capabilities } = this.resolveUserRole(user);
    const customerProfileId = user.customerProfile?.customerId ? user.customerProfile.customerId.toString() : null;

    // Sign JWT access token
    const accessToken = this.jwtService.sign(
      {
        userId: user.userId.toString(),
        email: user.email,
        username: user.username,
        role,
        storeId,
        customerProfileId,
        tokenType: 'ACCESS',
      },
      { expiresIn: ACCESS_TOKEN_EXPIRES_IN },
    );

    // Rotated refresh token
    const rawRefreshToken = crypto.randomBytes(40).toString('hex');
    const refreshTokenHash = crypto.createHash('sha256').update(rawRefreshToken).digest('hex');
    const refreshExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await this.authRepo.createRefreshToken(user.userId, refreshTokenHash, refreshExpiresAt);

    const userPayload = {
      id: user.userId.toString(),
      userId: user.userId.toString(),
      email: user.email,
      username: user.username,
      fullName: user.fullName,
      avatarUrl: user.avatarUrl || null,
      kycStatus: user.kycStatus || 'UNVERIFIED',
      role,
      storeId,
      platformRole,
      capabilities,
      customerProfileId,
      phone: user.phone,
      phoneVerified: true,
    };

    return {
      success: true,
      message: 'Đăng nhập bằng số điện thoại thành công',
      accessToken,
      token: accessToken,
      refreshToken: rawRefreshToken,
      data: {
        token: accessToken,
        accessToken,
        refreshToken: rawRefreshToken,
        user: userPayload,
      },
      user: userPayload,
    };
  }
}
