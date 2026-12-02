# Backend Performance & Real-time Optimizations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the 4 high-impact, valid backend optimizations requested by Frontend without breaking existing API contracts or security invariants.

**Architecture:** Enable Express `compression()` globally, enrich only the single-item refund obligation detail DTO (`GET /store/payment-refunds/obligations/:id`), add backward-compatible `page`/`pageSize` pagination to `GET /admin/audit-logs`, and emit the 3 missing WebSocket events (`ORDER_REFUND_REQUIRED`, `WALLET_UPDATED`, `BANK_VERIFICATION_UPDATED`) via the global `EventsGateway`.

**Tech Stack:** NestJS, Express (`compression`), Prisma, Socket.IO (`EventsGateway`), Vitest/Jest/tsx unit specs.

---

### Task 1: Enable HTTP Response Compression (`gzip` / `deflate`)
**Files:**
- Modify: `package.json` (`npm install compression @types/compression`)
- Modify: `src/main.ts`

- [ ] Install `compression` and `@types/compression`.
- [ ] Register `app.use(compression())` in `src/main.ts` before route/body middleware.

### Task 2: Embed Full Order Details in `GET /api/v1/store/payment-refunds/obligations/:id`
**Files:**
- Modify: `src/payments/payment-refunds.repository.ts` (`findObligationWithStoreForOwnerCheck`)
- Modify: `src/payments/payment-refunds.service.ts` (`toPaymentRefundObligationDto`, `enrichStoreOwnerObligationDto`, `getStoreOwnerObligationById`)
- Test: `tests/store-owner-order-refund.spec.ts`

- [ ] Update `findObligationWithStoreForOwnerCheck` to also select `order.customer` (`phone`, `user.fullName`) and `order.items`.
- [ ] Update `toPaymentRefundObligationDto(obligation, options?: { includeOrderDetails?: boolean })` so `includeOrderDetails: true` adds `createdAt`, `orderDate`, `totalAmount`, `shippingRecipientName`, `shippingPhone`, `shippingAddress`, `customer: { fullName, phone }`, `store: { storeId, name, code }`, and `items` to `obligation.order`, while list endpoints remain lightweight.
- [ ] Add unit test assertions in `tests/store-owner-order-refund.spec.ts` verifying detail vs list payload shape.

### Task 3: Add Backward-Compatible Pagination to `GET /api/v1/admin/audit-logs`
**Files:**
- Modify: `src/admin/admin.controller.ts` (`listAuditLogs`)
- Modify: `src/admin/admin.service.ts` (`getAuditLogs`, `listAuditLogs`)
- Modify: `src/admin/admin.repository.ts` (`findAuditLogs`)

- [ ] Accept `PaginationQueryDto` (`page` default `1`, `pageSize` default `20`, max `100`) on `GET /api/v1/admin/audit-logs`.
- [ ] Query `skip`/`take` + `count()` for `orderStatusHistory` and `productPriceHistory`.
- [ ] Return `{ success: true, data: { orderLogs, priceLogs }, pagination: { page, pageSize, total, totalPages, totalOrderLogs, totalPriceLogs } }`.

### Task 4: Emit Missing WebSocket Events (`ORDER_REFUND_REQUIRED`, `WALLET_UPDATED`, `BANK_VERIFICATION_UPDATED`)
**Files:**
- Modify: `src/orders/orders.service.ts` (`notifyStoreOwnerRefundRequired` -> `ORDER_REFUND_REQUIRED` to `store`)
- Modify: `src/billing-charges/billing-charges.service.ts` (`settleAndInvalidate` on `STORE_WALLET_TOPUP` -> `WALLET_UPDATED` to `store`)
- Modify: `src/store-wallet/store-wallet.service.ts` (`withdraw` -> `WALLET_UPDATED` to `store`)
- Modify: `src/customers/customer-bank-penny-verification.service.ts` (emit `BANK_VERIFICATION_UPDATED` to `customer` on `VERIFIED` and `REFUNDED`)

- [ ] Inject `@Optional() @Inject(EventsGateway)` where not yet injected (`BillingChargesService`, `CustomerBankPennyVerificationService`).
- [ ] Emit `ORDER_REFUND_REQUIRED`, `WALLET_UPDATED`, and `BANK_VERIFICATION_UPDATED` cleanly without breaking any financial transaction on socket failure.

### Task 5: Verify, Update `SESSION_HANDOFF.md`, Commit & Deploy
- [ ] Run `npx tsc --noEmit --incremental false` and relevant test suites.
- [ ] Update `SESSION_HANDOFF.md` with verified results.
- [ ] Commit, push to `main` (triggering CI/CD + Render), and deploy to AWS EC2 Node-3.
