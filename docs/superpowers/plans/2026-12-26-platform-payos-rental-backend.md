# Platform PayOS Click & Collect Rental Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Complete Backend support for customers renting IoT buttons directly from the platform via PayOS and picking them up at a stock-verified store (`Click & Collect`), with clean pre-payment & post-payment pre-handover cancellation, zero new ERD tables, and zero regressions on store counter (`CASH_STORE`) or return inspection (`confirmReturnReceiptTx`) flows.

**Architecture:** Reuses existing `ButtonRental`, `RentalDeposit`, `BillingCharge`, `DepositRefund`, and `IoTButton` models. Enriches store listing/detail responses with live `availableRentalButtonsCount`, checks store button stock at PayOS rental creation, protects active PayOS charges from Store Cash overlap, keeps `confirmReturnReceiptTx` identical to existing cash-at-home/store inspection behavior, and invalidates store catalog caches whenever device custody mutates.

**Tech Stack:** TypeScript, NestJS, Prisma Client, PostgreSQL, Redis/In-memory `DashboardCacheService`, Node built-in `assert` + `tsx`.

**Spec:** [`2026-12-26-platform-payos-rental-design.md`](file:///f:/Learning/SEM9-FPTu/backend/docs/superpowers/specs/2026-12-26-platform-payos-rental-design.md)

## Global Constraints

- Zero new database tables or columns (no Prisma schema/migration changes required).
- Preserve `STORE_OWNER` counter cash flow (`CASH_STORE`) and existing `confirmReturnReceiptTx` behavior.
- Never leak secrets, tokens, or plaintext bank account numbers; preserve existing comments outside changed blocks.
- Keep backward compatibility for existing test suites that call `createRentalContract` without `pickupStoreId` or test `refundStoreDepositTx` with `PAYOS`.

## Review Focus

- Calling `GET /api/v1/stores` when `prisma.ioTButton?.groupBy` is mocked/omitted in unit tests must gracefully default `availableRentalButtonsCount` to `0` rather than crashing.
- Calling `POST /api/v1/rentals/order` with `pickupStoreId` of a store having fewer than `buttonQuantity` `ALLOCATED_TO_STORE` unrented buttons must fail cleanly with `400 BadRequestException` before creating any `ButtonRental` or `BillingCharge`.
- Calling `POST /api/v1/rentals/:id/payment-requests` on a `CASH_STORE` contract or non-`PENDING_PAYMENT` contract must return `400 BadRequestException`.
- Calling `StoreCashRepository.issueCashVoucher` or `StoreCashRepository.collect` when the target `BillingCharge` already has an active PayOS `paymentLinkId` (`payment_method = 'PAYOS'`) must reject with `409 ConflictException` (`CHARGE_HAS_ACTIVE_PAYOS_LINK`).
- Mutating button custody via `handover`, `allocate`, `factoryReset`, or `confirmReturnReceipt` must invalidate `stores:active_page1_20` so `GET /api/v1/stores` serves fresh `availableRentalButtonsCount`.

---

### Task 1: Expose `availableRentalButtonsCount` on Stores & Invalidate Store List Cache

**Files:**
- Modify: `src/stores/stores.service.ts` (`listActiveStores`, `getStoreById`)
- Modify: `src/rentals/rental-cache-invalidation.ts` (`invalidateRentalMutationCaches`)
- Modify: `src/devices/devices.service.ts` (cache invalidation on allocate/factory reset)
- Test: `tests/rental-two-step-return-and-inspection.spec.ts`

- [ ] **Step 1:** Check `getStoreById` in `src/stores/stores.service.ts` and `allocateDevices` / `factoryReset` cache invalidation in `src/devices/devices.service.ts`.
- [ ] **Step 2:** Update `StoresService.listActiveStores` to aggregate `ioTButton.groupBy` (`inventoryState: 'ALLOCATED_TO_STORE', rentalId: null, customerId: null, status: { not: 'DISABLED' }`) and expose `availableRentalButtonsCount` on every store item (plus in `getStoreById`).
- [ ] **Step 3:** Update `invalidateRentalMutationCaches` (and device custody mutations) to invalidate `stores:active_page1_20`.

### Task 2: Store Stock Guard at Rental Order Creation & Payment Request Guard

**Files:**
- Modify: `src/rentals/rentals.repository.ts` (add `countAvailableStoreButtonsForRental`)
- Modify: `src/rentals/rentals.service.ts` (`createRentalContract`, `createRentalPaymentRequest`)
- Test: `tests/rental-two-step-return-and-inspection.spec.ts`

- [ ] **Step 1:** Add `countAvailableStoreButtonsForRental(storeId: bigint)` to `RentalsRepository` counting unassigned `ALLOCATED_TO_STORE` buttons (`status != 'DISABLED'`).
- [ ] **Step 2:** In `RentalsService.createRentalContract`, when `fulfillmentStoreId` is resolved (and `countAvailableStoreButtonsForRental` is available on repo), verify `available >= buttonQuantity` and fail fast with `400 BadRequestException` if insufficient.
- [ ] **Step 3:** In `RentalsService.createRentalPaymentRequest`, guard `rental.paymentMethod === 'CASH_STORE'` (`400 BadRequestException`) alongside `rental.status !== 'PENDING_PAYMENT'`.

### Task 3: Prevent Cash Voucher / Cash Collect Overlap on Active PayOS Checkouts

**Files:**
- Modify: `src/store-cash/store-cash.repository.ts` (`issueCashVoucher`, `collect`)
- Test: `tests/rental-two-step-return-and-inspection.spec.ts`

- [ ] **Step 1:** In `issueCashVoucher` and `collect`, reject with `cashConflict('CHARGE_HAS_ACTIVE_PAYOS_LINK', ...)` when `charge.payment_method === 'PAYOS' && charge.payment_link_id` is non-empty.

### Task 4: Add Unit Tests, Verify All Suites, Push & Deploy Backend

**Files:**
- Modify: `tests/rental-two-step-return-and-inspection.spec.ts`
- Modify: `SESSION_HANDOFF.md`

- [ ] **Step 1:** Add unit tests covering Tasks 1–3 and run `tsc --noEmit`, `npm run build`, and offline suites.
- [ ] **Step 2:** Update `SESSION_HANDOFF.md`, commit spec + plan + Backend code + tests, push to `origin/main`, verify CI (`88/88`) & deploy AWS EC2 + verify `/readyz` across AWS/Render/Worker.
