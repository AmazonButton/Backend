import 'reflect-metadata';
import * as crypto from 'crypto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BadRequestException, HttpStatus } from '@nestjs/common';
import { PATH_METADATA, METHOD_METADATA, HTTP_CODE_METADATA, GUARDS_METADATA } from '@nestjs/common/constants';
import * as AuthDtos from '../src/auth/dto/auth.dto';
import { AuthController } from '../src/auth/auth.controller';
import { AuthService } from '../src/auth/auth.service';
import { AuthRepository } from '../src/auth/auth.repository';
import { AuthRateLimitGuard } from '../src/auth/guards/auth-rate-limit.guard';

async function runVerifyResetOtpSuite() {
  console.log('\n================================================================');
  console.log('🔐 RUNNING VERIFY-RESET-OTP 2-STEP PASSWORD RESET TDD SUITE');
  console.log('================================================================\n');

  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, testName: string, detail?: string) {
    if (condition) {
      passed++;
      console.log(`  ✔ \x1b[32m[PASS]\x1b[0m ${testName}`);
    } else {
      failed++;
      console.error(`  ✖ \x1b[31m[FAIL]\x1b[0m ${testName}`);
      if (detail) console.error(`    ↳ Detail: ${detail}`);
    }
  }

  // ---------------------------------------------------------------------------
  // 1. DTO Validation: VerifyResetOtpDto
  // ---------------------------------------------------------------------------
  console.log('--- 1. VerifyResetOtpDto Validation ---');
  const VerifyResetOtpDtoCtor = (AuthDtos as any).VerifyResetOtpDto;
  assert(typeof VerifyResetOtpDtoCtor === 'function', 'VerifyResetOtpDto is exported from src/auth/dto/auth.dto.ts');

  if (typeof VerifyResetOtpDtoCtor === 'function') {
    const validDto = plainToInstance<any, any>(VerifyResetOtpDtoCtor, {
      email: 'user@example.com',
      token: '123456',
    });
    const validErrors = await validate(validDto);
    assert(validErrors.length === 0, 'VerifyResetOtpDto accepts valid email and 6-digit OTP token');

    const badEmailDto = plainToInstance<any, any>(VerifyResetOtpDtoCtor, {
      email: 'not-an-email',
      token: '123456',
    });
    const badEmailErrors = await validate(badEmailDto);
    assert(badEmailErrors.some((e) => e.property === 'email'), 'VerifyResetOtpDto rejects invalid email format');

    const badOtpDto = plainToInstance<any, any>(VerifyResetOtpDtoCtor, {
      email: 'user@example.com',
      token: '12ab56',
    });
    const badOtpErrors = await validate(badOtpDto);
    assert(badOtpErrors.some((e) => e.property === 'token'), 'VerifyResetOtpDto rejects non-6-digit OTP token');
  }

  // ---------------------------------------------------------------------------
  // 2. Controller Route & Guard Metadata: POST /api/v1/auth/verify-reset-otp
  // ---------------------------------------------------------------------------
  console.log('\n--- 2. AuthController.verifyResetOtp Metadata ---');
  const protoMethod = (AuthController.prototype as any).verifyResetOtp;
  assert(typeof protoMethod === 'function', 'AuthController.prototype.verifyResetOtp method exists');

  if (typeof protoMethod === 'function') {
    const pathMeta = Reflect.getMetadata(PATH_METADATA, protoMethod);
    const httpCodeMeta = Reflect.getMetadata(HTTP_CODE_METADATA, protoMethod);
    const guardsMeta: any[] = Reflect.getMetadata(GUARDS_METADATA, protoMethod) || [];
    assert(pathMeta === 'verify-reset-otp', 'Route path is "verify-reset-otp"');
    assert(httpCodeMeta === HttpStatus.OK, '@HttpCode(200) is applied');
    assert(guardsMeta.includes(AuthRateLimitGuard), '@UseGuards(AuthRateLimitGuard) is applied');
  }

  // ---------------------------------------------------------------------------
  // 3. AuthRateLimitGuard 15-Minute Window for verify-reset-otp
  // ---------------------------------------------------------------------------
  console.log('\n--- 3. AuthRateLimitGuard 15-Minute Bucket for verify-reset-otp ---');
  const prevNodeEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'development';
    (AuthRateLimitGuard as any).limits.clear();
    const guard = new AuthRateLimitGuard();
    const fakeReq = {
      ip: '203.0.113.77',
      route: { path: '/api/v1/auth/verify-reset-otp' },
      url: '/api/v1/auth/verify-reset-otp',
      headers: {},
      body: { email: 'user@example.com', token: '123456' },
    };
    const fakeRes = { setHeader: () => {} };
    const fakeCtx: any = {
      switchToHttp: () => ({
        getRequest: () => fakeReq,
        getResponse: () => fakeRes,
      }),
    };
    const allowed = guard.canActivate(fakeCtx);
    const record = (AuthRateLimitGuard as any).limits.get('203.0.113.77:/api/v1/auth/verify-reset-otp');
    const ttlMs = record ? record.resetTime - Date.now() : 0;
    assert(
      allowed === true && ttlMs > 14 * 60 * 1000,
      'AuthRateLimitGuard applies 15-minute window to /api/v1/auth/verify-reset-otp',
      `ttlMs=${ttlMs}`,
    );
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    (AuthRateLimitGuard as any).limits.clear();
  }

  // ---------------------------------------------------------------------------
  // 4. AuthRepository.verifyResetOtpTx & AuthService.verifyResetOtp Behavior
  // ---------------------------------------------------------------------------
  console.log('\n--- 4. AuthRepository.verifyResetOtpTx & AuthService.verifyResetOtp ---');
  process.env.OTP_PEPPER = process.env.OTP_PEPPER || 'test-pepper-verify-reset-otp-32bytes';
  const pepper = process.env.OTP_PEPPER.trim();
  const hashOtp = (code: string) =>
    crypto.createHmac('sha256', pepper).update(`${code.trim()}:PASSWORD_RESET`).digest('hex');

  interface FakeOtpRow {
    id: bigint;
    user_id: bigint;
    email: string;
    purpose: string;
    token_hash: string;
    attempts: number;
    max_attempts: number;
    expires_at: Date;
    consumed_at: Date | null;
  }

  const otpStore: FakeOtpRow[] = [];

  const mockTx: any = {
    $queryRawUnsafe: async (sql: string, ...args: any[]) => {
      if (sql.includes('FROM auth_otps')) {
        // Determine whether query filters by token_hash or by (email, purpose)
        const candidates = otpStore
          .filter((r) => {
            if (r.consumed_at !== null) return false;
            if (sql.includes('token_hash = $1')) {
              const [th, purp, em] = args;
              return r.token_hash === th && r.purpose === purp && (!em || r.email.toLowerCase() === String(em).toLowerCase());
            }
            const [em, purp] = args;
            return r.email.toLowerCase() === String(em).toLowerCase() && r.purpose === purp;
          })
          .sort((a, b) => Number(b.id - a.id));
        return candidates.slice(0, 1).map((r) => ({ ...r }));
      }
      return [];
    },
    $executeRawUnsafe: async (sql: string, ...args: any[]) => {
      if (sql.includes('SET attempts = attempts + 1') && sql.includes('WHERE id = $1')) {
        const target = otpStore.find((r) => r.id === BigInt(args[0]));
        if (target) target.attempts += 1;
        return 1;
      }
      if (sql.includes('SET attempts = attempts + 1')) {
        const [em, purp] = args;
        let count = 0;
        for (const r of otpStore) {
          if (r.email.toLowerCase() === String(em).toLowerCase() && r.purpose === purp && r.consumed_at === null) {
            r.attempts += 1;
            count++;
          }
        }
        return count;
      }
      if (sql.includes('SET consumed_at = NOW()')) {
        const target = otpStore.find((r) => r.id === BigInt(args[0]));
        if (target) target.consumed_at = new Date();
        return 1;
      }
      return 0;
    },
    user: {
      update: async () => ({ userId: 42n }),
    },
    refreshToken: {
      updateMany: async () => ({ count: 1 }),
    },
  };

  const mockPrisma: any = {
    $transaction: async (fn: any) => fn(mockTx),
  };

  const authRepo = new AuthRepository(mockPrisma);
  const authService = new AuthService(
    { sendPasswordResetOtp: async () => {} } as any,
    authRepo,
    { sign: () => 'jwt' } as any,
    {} as any,
  );

  assert(
    typeof (authRepo as any).verifyResetOtpTx === 'function',
    'AuthRepository.prototype.verifyResetOtpTx method exists',
  );
  assert(
    typeof (authService as any).verifyResetOtp === 'function',
    'AuthService.prototype.verifyResetOtp method exists',
  );

  if (typeof (authService as any).verifyResetOtp === 'function') {
    // 4a. Unknown email / no OTP row -> 400 "Mã OTP không hợp lệ hoặc đã được sử dụng."
    let unknownErr = '';
    try {
      await (authService as any).verifyResetOtp({ email: 'nobody@example.com', token: '654321' });
    } catch (e: any) {
      unknownErr = e?.response?.message || e?.message || '';
    }
    assert(
      unknownErr === 'Mã OTP không hợp lệ hoặc đã được sử dụng.',
      'Unknown email returns "Mã OTP không hợp lệ hoặc đã được sử dụng."',
      `got="${unknownErr}"`,
    );

    // 4b. Seed valid active OTP (max_attempts = 5)
    otpStore.length = 0;
    otpStore.push({
      id: 101n,
      user_id: 42n,
      email: 'tris@example.com',
      purpose: 'PASSWORD_RESET',
      token_hash: hashOtp('888999'),
      attempts: 0,
      max_attempts: 5,
      expires_at: new Date(Date.now() + 10 * 60 * 1000),
      consumed_at: null,
    });

    // Wrong OTP attempt #1 -> increments attempts to 1, returns "Mã OTP không hợp lệ hoặc đã được sử dụng."
    let wrongMsg1 = '';
    try {
      await (authService as any).verifyResetOtp({ email: 'Tris@Example.com ', token: '111222' });
    } catch (e: any) {
      wrongMsg1 = e?.response?.message || e?.message || '';
    }
    assert(
      wrongMsg1 === 'Mã OTP không hợp lệ hoặc đã được sử dụng.' && otpStore[0].attempts === 1,
      'Wrong OTP increments attempts (0 -> 1) and returns invalid OTP message',
      `msg="${wrongMsg1}", attempts=${otpStore[0].attempts}`,
    );

    // Valid OTP -> returns 200 and does NOT consume OTP (consumed_at remains null)
    const okRes = await (authService as any).verifyResetOtp({
      email: 'tris@example.com',
      token: '888999',
    });
    assert(
      okRes?.success === true &&
        okRes?.message === 'Mã OTP hợp lệ. Vui lòng nhập mật khẩu mới.' &&
        otpStore[0].consumed_at === null,
      'Valid OTP returns success=true without setting consumed_at',
    );

    // Subsequent POST /api/v1/auth/reset-password consumes the exact same OTP atomically
    const resetRes = await authService.resetPassword({
      email: 'tris@example.com',
      token: '888999',
      newPassword: 'NewPassword@123',
    });
    assert(
      resetRes?.success === true && otpStore[0].consumed_at !== null,
      'Subsequent resetPassword succeeds and sets consumed_at = NOW()',
    );

    // Re-verifying already-consumed OTP fails
    let consumedMsg = '';
    try {
      await (authService as any).verifyResetOtp({ email: 'tris@example.com', token: '888999' });
    } catch (e: any) {
      consumedMsg = e?.response?.message || e?.message || '';
    }
    assert(
      consumedMsg === 'Mã OTP không hợp lệ hoặc đã được sử dụng.',
      'Consumed OTP cannot be verified again',
      `got="${consumedMsg}"`,
    );

    // 4c. Brute-force lockout on 5th failed attempt -> returns "Mã OTP đã bị vô hiệu hóa do thử sai quá nhiều lần."
    otpStore.length = 0;
    otpStore.push({
      id: 102n,
      user_id: 42n,
      email: 'lockout@example.com',
      purpose: 'PASSWORD_RESET',
      token_hash: hashOtp('777666'),
      attempts: 4,
      max_attempts: 5,
      expires_at: new Date(Date.now() + 10 * 60 * 1000),
      consumed_at: null,
    });

    let lockoutOn5thWrongMsg = '';
    try {
      await (authService as any).verifyResetOtp({ email: 'lockout@example.com', token: '000000' });
    } catch (e: any) {
      lockoutOn5thWrongMsg = e?.response?.message || e?.message || '';
    }
    assert(
      lockoutOn5thWrongMsg === 'Mã OTP đã bị vô hiệu hóa do thử sai quá nhiều lần.' && otpStore[0].attempts === 5,
      '5th wrong attempt locks OTP and returns "Mã OTP đã bị vô hiệu hóa do thử sai quá nhiều lần."',
      `got="${lockoutOn5thWrongMsg}", attempts=${otpStore[0].attempts}`,
    );

    // Even entering the correct OTP after lockout still returns locked error
    let lockedCorrectMsg = '';
    try {
      await (authService as any).verifyResetOtp({ email: 'lockout@example.com', token: '777666' });
    } catch (e: any) {
      lockedCorrectMsg = e?.response?.message || e?.message || '';
    }
    assert(
      lockedCorrectMsg === 'Mã OTP đã bị vô hiệu hóa do thử sai quá nhiều lần.',
      'Correct OTP after max_attempts lockout is rejected with locked message',
      `got="${lockedCorrectMsg}"`,
    );

    // 4d. Expired OTP -> returns "Mã OTP đã hết hạn. Vui lòng yêu cầu mã mới."
    otpStore.length = 0;
    otpStore.push({
      id: 103n,
      user_id: 42n,
      email: 'expired@example.com',
      purpose: 'PASSWORD_RESET',
      token_hash: hashOtp('555444'),
      attempts: 0,
      max_attempts: 5,
      expires_at: new Date(Date.now() - 1000),
      consumed_at: null,
    });

    let expiredMsg = '';
    try {
      await (authService as any).verifyResetOtp({ email: 'expired@example.com', token: '555444' });
    } catch (e: any) {
      expiredMsg = e?.response?.message || e?.message || '';
    }
    assert(
      expiredMsg === 'Mã OTP đã hết hạn. Vui lòng yêu cầu mã mới.',
      'Expired OTP returns "Mã OTP đã hết hạn. Vui lòng yêu cầu mã mới."',
      `got="${expiredMsg}"`,
    );
  }

  console.log('\n================================================================');
  console.log(`VERIFY-RESET-OTP TDD SUMMARY: ${passed} passed, ${failed} failed`);
  console.log('================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
  process.exit(0);
}

runVerifyResetOtpSuite().catch((err) => {
  console.error('Fatal error in verify-reset-otp suite:', err);
  process.exit(1);
});
