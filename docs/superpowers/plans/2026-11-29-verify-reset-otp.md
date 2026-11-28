# Two-Step Password Reset OTP Verification (`POST /api/v1/auth/verify-reset-otp`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `POST /api/v1/auth/verify-reset-otp` so Frontend can validate a 6-digit `PASSWORD_RESET` OTP against `auth_otps` (with row-level locking and brute-force attempt tracking) before advancing to the new-password screen, while keeping `consumed_at IS NULL` for 100% backward compatibility with `POST /api/v1/auth/reset-password`.

**Architecture:**
1. Validate incoming `{ email, token }` with `VerifyResetOtpDto` (`@IsEmail`, `@Matches(/^\d{6}$/)`) and guard the route with `@UseGuards(AuthRateLimitGuard)` configured for the 15-minute password-reset window (`30` requests / `15` minutes per IP).
2. In `AuthRepository.verifyResetOtpTx`, lock the latest unconsumed `auth_otps` row for `(LOWER(email), purpose = 'PASSWORD_RESET')` with `FOR UPDATE` first, check lockout (`attempts >= max_attempts`) and expiry (`expires_at <= NOW()`), and then compare `token_hash` in constant time — incrementing `attempts` on mismatch (and reporting lockout immediately when `attempts + 1 >= max_attempts`) without setting `consumed_at`.
3. In `AuthService.verifyResetOtp`, hash the 6-digit OTP via `this.hashOtp(token, 'PASSWORD_RESET')`, invoke `verifyResetOtpTx`, throw `BadRequestException({ success: false, message })` on failure, and return `{ success: true, message: 'Mã OTP hợp lệ. Vui lòng nhập mật khẩu mới.' }` on success.

**Tech Stack:** NestJS 10, Prisma 5, PostgreSQL 16 (`SELECT ... FOR UPDATE`), `class-validator`, Node `crypto` (HMAC-SHA256 + `timingSafeEqual`), `tsx`.

**Spec:** `c:/Users/ttphatt_2403/Downloads/BACKEND_HANDOFF_VERIFY_RESET_OTP_2026-11-28.md`

## Global Constraints
- Follow the mandatory 6-layer architecture (`Controller -> Guard/Validation -> Service -> Repository -> PostgreSQL`).
- Uniform response envelope: `{ success: true, message: 'Mã OTP hợp lệ. Vui lòng nhập mật khẩu mới.' }` (`200 OK`) on success; `BadRequestException({ success: false, message })` (`400 Bad Request`) on invalid, expired, or locked OTP.
- Never consume (`consumed_at = NOW()`) the OTP in `verify-reset-otp`; consumption happens strictly in `POST /api/v1/auth/reset-password` (`atomicResetPasswordWithOtpTx`).
- Never log plaintext OTPs or token hashes.

## Review Focus
- Wrong OTP entered on an active OTP row must increment `attempts` on that row and immediately return `"Mã OTP đã bị vô hiệu hóa do thử sai quá nhiều lần."` once `attempts` reaches `max_attempts` (5), rather than returning `"Mã OTP không hợp lệ hoặc đã được sử dụng."` forever due to filtering by `token_hash` in the `WHERE` clause.
- `AuthRateLimitGuard` must match `path.includes('verify-reset-otp')` alongside `forgot-password` and `reset-password` (`15` minutes window) instead of falling through to the 1-minute default bucket.
- Calling `verify-reset-otp` with a valid OTP must leave `consumed_at === null` so that the subsequent `reset-password` call with the same `(email, token, newPassword)` succeeds and consumes the OTP.
- Expired OTP (`expires_at <= NOW()`) must return `"Mã OTP đã hết hạn. Vui lòng yêu cầu mã mới."` without incrementing `attempts`.
- Email with no unconsumed `PASSWORD_RESET` OTP row must return `"Mã OTP không hợp lệ hoặc đã được sử dụng."` without leaking whether the user account exists.

---

### Task 1: Failing TDD Specification (`tests/verify-reset-otp.spec.ts`)
- **Files:**
  - Create: `tests/verify-reset-otp.spec.ts`
- [x] **Step 1: Write failing test suite covering DTO validation, Controller metadata, `AuthRateLimitGuard` 15-min bucket, `AuthRepository.verifyResetOtpTx`, and 2-step `verifyResetOtp` -> `resetPassword` flow**
- [x] **Step 2: Run `npx tsx tests/verify-reset-otp.spec.ts` and verify RED failure (`VerifyResetOtpDto` / `verifyResetOtp` not defined)**

### Task 2: DTO, Guard, Repository, Service & Controller Implementation
- **Files:**
  - Modify: `src/auth/dto/auth.dto.ts`
  - Modify: `src/auth/guards/auth-rate-limit.guard.ts`
  - Modify: `src/auth/auth.repository.ts`
  - Modify: `src/auth/auth.service.ts`
  - Modify: `src/auth/auth.controller.ts`
- [x] **Step 1: Add `VerifyResetOtpDto` to `src/auth/dto/auth.dto.ts`**
- [x] **Step 2: Add `path.includes('verify-reset-otp')` to the 15-minute window in `src/auth/guards/auth-rate-limit.guard.ts`**
- [x] **Step 3: Implement `verifyResetOtpTx` in `src/auth/auth.repository.ts` with row-level `FOR UPDATE` locking and timing-safe hash check**
- [x] **Step 4: Implement `verifyResetOtp` in `src/auth/auth.service.ts` and `@Post('verify-reset-otp')` in `src/auth/auth.controller.ts`**

### Task 3: GREEN Verification & Session Handoff Update
- **Files:**
  - Modify: `SESSION_HANDOFF.md`
- [x] **Step 1: Run `npx tsx tests/verify-reset-otp.spec.ts` and verify 100% PASS (GREEN)**
- [x] **Step 2: Run `npx tsc --noEmit --incremental false` and `npx tsx tests/http-contract-validation.spec.ts` to verify zero regressions**
- [x] **Step 3: Record verified evidence in `SESSION_HANDOFF.md`**
