# Smart Order Button Ecosystem — Đặc Tả Hệ Thống & Danh Mục Toàn Bộ Sơ Đồ (Tab 005 → 176)

> **Mục đích tài liệu**: Cung cấp bản đặc tả **trung thực 100% theo source code thực tế** của toàn hệ thống Smart Order Button (`backend`, `Frontend`, `Mobile-2`, `Hardware`, `cloudflare-worker`) và liệt kê toàn bộ **172 sơ đồ** trong `BRD/ERD_Level_3_Editable.drawio` (từ tab `005` đến `176`, **loại trừ 4 tab đầu tiên**: `001 [ERD Level 3]`, `002 [ERD Level 2]`, `003 [ERD Level 1]`, `004 [ARCH] System Architecture`) để agent reviewer đối chiếu chính xác với code.
> **Cam kết trung thực**: Chỉ ghi nhận những gì đã xác minh trực tiếp trong mã nguồn tại commit `9d782b8` (nhánh `main`). Các sai lệch đã biết giữa tài liệu/sơ đồ và code được nêu thẳng để reviewer kiểm tra.

---

## Phần I. Kiến Trúc & Thực Trạng Source Code Toàn Hệ Thống

### 1. Các Repository & Thành phần Chính
| Thành phần | Thư mục / Công nghệ | Quy mô xác minh từ code |
|---|---|---|
| **Backend API & Workers** | `backend/src` (NestJS 10, TypeScript, Prisma 5.22, PostgreSQL, ioredis) | `33` thư mục trong `src/` (đã gỡ `identity-verifications`), `42` controller files, **`73` Prisma models** (`prisma/schema.prisma`), prefix `/api/v1/*` (`main.ts`). |
| **Edge Traffic Gateway** | `backend/cloudflare-worker/worker.js` | Weighted LB: **70% AWS EC2 Node-3 / 15% Render Node-1 / 15% Render Node-2**; timeout `10s–12s` (`AbortSignal.timeout(12000)`); 3-way cascading failover (`502/503/504/429`); `100%` webhooks & socket qua Node-1; `100%` PayOS Static-IP Payout qua Node-3. |
| **Web Application** | `Frontend/src` (React 18, TypeScript, Vite 6) | `11` thư mục gốc (`components`, `content`, `context`, `data`, `hooks`, `layouts`, `pages`, `services`, `styles`, `types`, `utils`); **`59` `<Route>`** trong `App.tsx`; gọi API qua `/api/v1/*` proxy/Worker, Socket.IO nối trực tiếp Node-1, Web Bluetooth (`GATT 0000FFF0..FFF4`). |
| **Mobile Application** | `Mobile-2/lib` (Flutter 3, Dart) | `137` file Dart (`screens`: 63, `services`: 33, `widgets`: 20, `models`: 13, `providers`: 6, `utils`: 3, `constants`: 1); `applicationId = com.example.smart_order_button`. Dùng Native Google Sign-In (`GOOGLE_SERVER_CLIENT_ID` = Web Client ID) kèm fallback `_webOAuthFallbackToken` nếu thiếu OAuth config, `BlePairingBridge`, và `SocketIoSystemStaffWarrantyEventSource` (hiện mới nối WS cho Warranty của `SYSTEM_STAFF`). |
| **IoT Firmware** | `Hardware/src` (ESP32-S3, C++ / PlatformIO) | `main.cpp`, `core/StateMachine`, `api`, `ble`, `button`, `buzzer`, `display`, `hmi`, `led`, `power`, `security`, `wifi`, `include/config.h`. Gửi sự kiện qua HTTPS kèm HMAC-SHA256 (`x-device-id`, `x-timestamp`, `x-nonce`, `x-signature`). |

---

### 2. Kiến trúc 6 Tầng & Quy Tắc Bất Biến (Backend `backend/src`)
- **Luồng phụ thuộc 1 chiều**: `Router/Controller` → `Middleware (JwtAuthGuard / RolesGuard / HmacAuthGuard / AuthRateLimitGuard / ValidationPipe)` → `Service` → `Repository` (parameterized SQL / Prisma / `SELECT FOR UPDATE`) → `PostgreSQL`.
- **`common` phụ thuộc `prisma`**, không ngược lại (`prisma.service.ts` chỉ import `@nestjs/common` và `@prisma/client`).
- **Response Envelope**: Thành công `{ success, message, data, pagination? }`; Lỗi qua `AllExceptionsFilter` `{ success: false, message, errorCode, errors? }`.
- **Idempotency & Concurrency**:
  - HTTP checkout/mutations dùng `IdempotencyInterceptor` (`X-Idempotency-Key`, 30s lease).
  - IoT button press dùng bảng `iot_idempotency_keys` (`device_id, request_id`) + cooldown chống bấm đúp.
  - Khóa nhiều bản ghi theo thứ tự tăng dần để chống deadlock (ví dụ Warranty swap khóa `iot_button` `FOR UPDATE` trước `warranty_tickets` `FOR UPDATE`).

---

### 3. Danh Mục 44 Controllers Backend (`backend/src`)
- **Auth & Identity**: `auth.controller.ts` (`auth`, 20 routes — *lưu ý: Firebase Phone OTP đã bị gỡ ở commit `8928780`*), `identity-verifications.controller.ts` (`identity-verifications`, 7), `didit-webhook.controller.ts` (`webhooks`, 1).
- **Admin, Staff & Stores**: `admin.controller.ts` (`admin`, 41), `staff.controller.ts` (`staff`, 1), `stores.controller.ts` (`stores`, 7), `store-staff.controller.ts` (10), `store-customers.controller.ts` (`stores`, 3), `customer-stores.controller.ts` (`customers`, 1), `analytics.controller.ts` (`analytics`, 13).
- **Catalog**: `categories.controller.ts` (`stores/:storeId/categories` & `categories`, 5), `products.controller.ts` (`products`, 8), `store-inventory.controller.ts` (`stores`, 2), `product-discounts.controller.ts` (`products/:productId/discounts` & `discounts`, 5).
- **Customers & Addresses**: `customers.controller.ts` (`customers`, 14), `customer-addresses.controller.ts` (`customer-addresses`, 5).
- **IoT, Devices & Provisioning**: `iot.controller.ts` (`iot`, 3), `devices.controller.ts` (`devices`, 36), `device-templates.controller.ts` (`device-templates`, 6), `provisioning.controller.ts` (`devices/:id/change-wifi`, `provisioning/*`, 8).
- **Rentals, Cash & Warranty**: `rentals.controller.ts` (`rentals`, 12), `admin-rentals.controller.ts` (`admin/rentals`, 7), `store-cash.controller.ts` (`rentals`, `stores/:storeId`, `admin/billing-overpayments`, 8), `warranty.controller.ts` (`warranty`, 7).
- **Orders & Drivers**: `orders.controller.ts` (`orders`, 17), `storefront.controller.ts` (`storefront/orders`, 1), `drivers.controller.ts` (`drivers`, 4), `driver-shifts.controller.ts` (`driver-shifts`, 6), `store-driver-shifts.controller.ts` (`stores`, 3).
- **Finance, Payments, Subscriptions & Banking**: `payments.controller.ts` (`payments`, 7), `payout-webhook.controller.ts` (`webhooks`, 1), `store-payment-refunds.controller.ts` (`store/payment-refunds`, 4), `billing-charges.controller.ts` (`billing-charges`, 3), `store-subscriptions.controller.ts` (`store/subscriptions`, 6), `subscription-plans.controller.ts` (`subscription-plans`, 1), `store-wallet.controller.ts` (`store/wallet`, 8), `banks.controller.ts` (`banks`, 1), `store-bank-accounts.controller.ts` (`stores`, 7), `bank-verification-polling.controller.ts` (`bank-account-verifications`, 1), `bank-verification-webhook.controller.ts` (`webhooks`, 1), `customer-bank-webhook.controller.ts` (`webhooks/payos`, 1).
- **System, Media & Notifications**: `app.controller.ts` (`/healthz`, `/readyz`, 2), `media.controller.ts` (`media`, 5), `notifications.controller.ts` (`notifications`, 6).

---

### 4. Các Luồng Nghiệp Vụ Cốt Lõi (Code-Verified Business Flows)
1. **Auth & Session**:
   - `register()` tạo User `ACTIVE` và bắn `sendRegistrationConfirmationEmail` bất đồng bộ (OTP chỉ gửi khi `resendVerification`).
   - `login()` / `googleLogin()` (verify `idToken` hoặc `tokeninfo` `aud === GOOGLE_CLIENT_ID`).
   - `refresh()` xoay vòng Refresh Token; reuse token cũ bị ném `401 UnauthorizedException`.
   - `logout()` ghi nhận vào `revoked_tokens` + memory `TokenBlacklist` + phát Redis Pub/Sub `ws:auth:revoke` để ngắt Socket.IO.
   - `forgotPassword()` -> `verifyResetOtp()` -> `resetPassword()`: tạo OTP 6 số hash (15m), gửi qua HTTPS (Resend/Brevo) hoặc fallback SMTP/BullMQ `mail-queue`, luôn trả `200 { success: true }` chống enumeration.
2. **Store Onboarding, Subscription & Catalog**:
   - Đăng ký Store -> Admin duyệt (`AdminService.approveStore`, không bắt buộc eKYC Didit trước và không tự tạo `StoreWallet`).
   - Store Owner mua/gia hạn `StoreSubscription` (Trial chỉ `1 lần / ownerUserId`). Bỏ giới hạn quota `maxProducts` tại `validateStoreCanListProducts`.
3. **IoT Button Warehouse, Pairing, Rental & Return**:
   - Nhập kho & QC -> Phân bổ về Store (`custodyStoreId`, phát WS `devices:allocated`).
   - Khách thuê nút (`POST /api/v1/rentals/order`): mặc định `LEGACY_CUSTOMER_RENT` gộp tiền thuê kỳ đầu + tiền cọc (`RENTAL_INITIAL`) qua `PAYOS` hoặc `CASH_STORE`, chọn `pickupStoreId`.
   - Hủy trước bàn giao (`PENDING_HANDOVER` -> `POST /api/v1/rentals/:id/cancel`): hoàn **100%** tiền cọc + tiền thuê đã trả, tự động `PENDING_PAYOUT` (fallback `PENDING_APPROVAL` nếu thiếu bank) + phát `RENTAL_CANCELLED`.
   - Thu tiền mặt tại quầy (`StoreCashController`) hoặc Bàn giao (`handoverRental`) -> kích hoạt `ACTIVE`, `canOrder = true`, phát `RENTAL_CASH_COLLECTED` / `RENTAL_HANDOVER_COMPLETED`.
   - Ghép nối & cấu hình nút (`customerUpdateConfig`): kiểm tra đủ 8 invariant (kể cả `resolveCustomerOwnedAddress`) trước khi `remapStore`.
   - Trả nút 2 bước: Staff `confirm-receipt` (`autoPayout: true`) chuyển `DepositRefund` sang `PENDING_PAYOUT` (fallback `PENDING_APPROVAL` nếu thiếu bank) -> Node-3 `OutboxConsumerService` chi hộ PayOS -> `REFUNDED`.
   - Bảo hành (`WarrantyService` / `WarrantyRepository`): khóa `iot_button` trước `warranty_tickets`, hỗ trợ `approve-swap` (1-1 chỉ cho `GROUP_A`), `lock-device` (kèm hoàn cọc), `resolve`, `reject`.
4. **Đặt hàng (Storefront Web vs IoT Button) & Giao nhận**:
   - **Storefront `/shop` (`POST /api/v1/storefront/orders`)**: đã **bỏ chặn bán kính 5 km** và bỏ bắt buộc GPS (vẫn giữ BOLA `addressId` và snapshot khoảng cách best-effort).
   - **IoT Button & Quick Reorder (`POST /api/v1/iot/events`, `POST /api/v1/orders/quick-reorder`)**: giữ nguyên chính sách giao hàng (`DeliveryEligibilityService` 5 km), chống đúp `iot_idempotency_keys`, nhận `deviceId`.
   - **Tồn kho 2 pha**: giữ chỗ (`reserved`) lúc tạo đơn `PENDING`; chỉ trừ kho vật lý và cộng doanh thu vào `StoreWallet` tại `OrdersRepository` khi đơn đạt `DELIVERED` / `COMPLETED`.
5. **Tài chính, Ví Cửa hàng, Hoàn tiền & Workers**:
   - **Bỏ ràng buộc xác minh ngân hàng 2.000đ (`cfc455e`)**: Store rút tiền (`BANK_ACCOUNT_NOT_CONFIGURED`) và Customer nhận hoàn tiền/hoàn cọc chỉ cần đã lưu tài khoản ngân hàng (chọn BIN từ `GET /api/v1/banks`, mã hóa AES-256-GCM + SHA-256 hash + mask `******1234`), không bắt buộc chuyển 2.000đ xác minh trước.
- **Đã gỡ module Didit eKYC (`3280052`)**: Không còn API/UI eKYC (giữ bảng DB lịch sử để an toàn migration).
   - Store nạp ví (`WALLET_TOPUP`) & hạn mức tín dụng COD `-100.000đ` (`COD_COMMISSION_DEBIT`).
   - Store rút tiền (`StoreWithdrawal`) -> Worker + Node-3 PayOS Static-IP Payout; rule `>5m` rỗng tự hoàn nằm ở `StoreWalletService.syncWithdrawalPayoutStatus`.
   - Hoàn tiền đơn hàng (`StorePaymentRefundsController`): phân tách `PLATFORM_ESCROW` (trước settlement) vs `STORE_WALLET` (`ORDER_REFUND_HOLD` / `RELEASE` / `DEBIT`).
   - Background jobs: `RentalExpiryCronService` (`*/10 * * * *`), `StoreBankRefundWorker` & `CustomerBankRefundWorker` (`*/2 * * * *`), `OutboxConsumerService` / `PaymentRefundWorkerService` / `StoreWithdrawalPayoutWorkerService` (`setInterval`), `EventsGateway` watermark sweep (`30s`).

---

## Phần II. Danh Mục Toàn Bộ 172 Sơ Đồ (Tab 005 → 176 trong `BRD/ERD_Level_3_Editable.drawio`)

*(Đã loại trừ 4 tab đầu tiên: `001 ERD_Level_3_Optimized`, `002 page_erd_level_2`, `003 page_conceptual_diagram`, `004 R-9b4pvMf1gg9_v2ZBtu [ARCH] System Architecture`).*

### Nhóm A. Kiến trúc Thành phần, Triển khai, Ngữ cảnh & Kế hoạch (Tab 005 → 009)
| STT | Draw.io Tab ID | Tên Tab | File PUML tương ứng | Nội dung đối chiếu code |
|---|---|---|---|---|
| 005 | `page_comp_01_system_components` | `[COMP] System Component Diagram (R4)` | `comp-01-system-components.puml` | Các component chính của NestJS, Worker, Redis, Postgres, Web, Firmware. |
| 006 | `page_dep_01_production` | `[DEP 01] Production Deployment (UML)` | `dep-01-production.puml` | Multi-cloud: Vercel + CF Worker -> 70% AWS EC2 Node-3 (`t3.small` PM2 x2, PayOS Payout), 15% Render Node-1 (Webhooks, WS, degraded BullMQ), 15% Render Node-2 (Failover), Supabase/Neon, Redis Cloud. |
| 007 | `page_dep_02_docker_staging` | `[DEP 02] Docker Staging Deployment (UML)` | `dep-02-docker-staging.puml` | Môi trường Docker Compose staging local/CI. |
| 008 | `V67ZYyT-mILKLkmjWFpb` | `[CTX] Context Diagram` | `ctx-00-system-context.puml` | Tác nhân ngoài (Customer, Store Owner, System Staff, Admin, ESP32, PayOS, Didit, Goong, Firebase, Mail, R2/Cloudinary). |
| 009 | `page_gantt_01_project_plan` | `[GANTT] Iteration Plan & Milestones (R2)` | *(Draw.io only)* | Biểu đồ tiến độ & milestone dự án (R2). |

### Nhóm B. Screen Flows (`SF 00` → `SF 04`, Tab 010 → 014)
| STT | Draw.io Tab ID | Tên Tab | File PUML | Đối chiếu |
|---|---|---|---|---|
| 010 | `page_sf_00_master_dialog_map` | `[SF 00] Master & Auth Dialog Map` | `sf-00-master.puml` | Điều hướng tổng & Auth/Forgot Password trên FE. |
| 011 | `sf_01_customer_clean` | `[SF 01] Customer Screen Flow` | `sf-01-customer.puml` | Luồng màn hình Customer (Home IoT, Shop, Orders, Rentals, Bank, eKYC). |
| 012 | `sf_02_store_owner_clean` | `[SF 02] Store Owner Screen Flow` | `sf-02-store-owner.puml` | Luồng màn hình Store Owner (Dashboard, Orders/POD, Devices, Catalog, Finance). |
| 013 | `sf_03_system_staff_clean` | `[SF 03] System Staff Screen Flow` | `sf-03-system-staff.puml` | Luồng màn hình System Staff (Kho nút, Batch import, Inspect return, Warranty). |
| 014 | `sf_04_admin_clean` | `[SF 04] Admin & Super Admin Screen Flow` | `sf-04-admin.puml` | Luồng màn hình Admin/Super Admin (RBAC, Store approval, Payouts, Refunds). |

### Nhóm C. Thuật toán & Đánh giá (`ALG 01..05`, `EVAL 01..03`, Tab 015 → 022)
| STT | Draw.io Tab ID | Tên Tab | File PUML | Đối chiếu code |
|---|---|---|---|---|
| 015 | `page_alg_01_iot_hmac_event` | `[ALG 01] IoT HMAC & Button Event` | `alg-01-iot-hmac-event.puml` | `HmacAuthGuard` + `iot_idempotency_keys` + `IotService.handleButtonEvent`. |
| 016 | `page_alg_02_delivery_5km_eligibility` | `[ALG 02] Goong 5km Delivery Eligibility` | `alg-02-delivery-5km-eligibility.puml` | `DeliveryEligibilityService` (lưu ý: đã bỏ chặn 5km trên `/storefront/orders`, giữ cho rental/IoT). |
| 017 | `page_alg_03_edge_weighted_failover` | `[ALG 03] Edge LB & 3-Way Failover` | `alg-03-edge-weighted-failover.puml` | `cloudflare-worker/worker.js` (70/15/15%, 10–12s timeout, 3-way retry). |
| 018 | `page_alg_04_deadlock_free_stock_lock` | `[ALG 04] Deadlock-Free Stock Lock` | `alg-04-deadlock-free-stock-lock.puml` | Khóa hàng theo thứ tự ID tăng dần (`OrdersRepository` / `WarrantyRepository`). |
| 019 | `page_alg_05_bank_penny_verification` | `[ALG 05] Penny 2k Bank Verify & Refund` | `alg-05-bank-penny-verification.puml` | `CustomerBankPennyVerificationService` & auto-refund 2.000đ. |
| 020 | `page_eval_01_multicloud_edge_routing` | `[EVAL 01] RQ-1 Multi-Cloud Edge Routing` | `eval-01-multicloud-edge-routing.puml` | Đánh giá hiệu năng routing multi-cloud. |
| 021 | `page_eval_02_esp32_power_and_latency` | `[EVAL 02] RQ-2 ESP32-S3 Power & Latency` | `eval-02-esp32-power-and-latency.puml` | Đánh giá pin ESP32-S3 (`3.55V`) & độ trễ bấm nút. |
| 022 | `page_eval_03_concurrency_and_idempotency` | `[EVAL 03] RQ-3 Concurrency & Idempotency` | `eval-03-concurrency-and-idempotency.puml` | Đánh giá tranh chấp tồn kho & idempotency. |

### Nhóm D. Activity Diagrams (`ACT01` → `ACT23` & `ACT-SUP1..4`, Tab 023 → 051 — 29 sơ đồ)
| STT | Draw.io Tab ID | Tên Tab | File PUML | Đối chiếu luồng |
|---|---|---|---|---|
| 023 | `page_act01_auth_register_login` | `[ACT01] Register Verify & Login` | `act-01-auth-register-login.puml` | Đăng ký, xác thực email & đăng nhập JWT. |
| 024 | `page_act02_store_onboarding_approval` | `[ACT02] Store Registration & Approval` | `act-02-store-onboarding-approval.puml` | Đăng ký Store & Admin duyệt/từ chối. |
| 025 | `page_act15_store_subscription` | `[ACT15] Store Subscription Purchase & Renewal` | `act-15-store-subscription.puml` | Mua/gia hạn gói dịch vụ Store (Trial 1 lần/owner). |
| 026 | `page_act03_store_preparation` | `[ACT03] Prepare Store for Selling` | `act-03-store-preparation.puml` | Cấu hình Store, Category, Product & Inventory. |
| 027 | `page_act04_warehouse_allocate_buttons` | `[ACT04] Warehouse Intake & Button Allocation` | `act-04-warehouse-allocate-buttons.puml` | Nhập kho, QC & phân bổ nút về Store. |
| 028 | `page_act05_rental_and_handover` | `[ACT05] Rent IoT Button & Handover` | `act-05-rental-and-handover.puml` | Thuê nút (`RENTAL_INITIAL` + `PAYOS`/`CASH_STORE`, `pickupStoreId`, hủy trước bàn giao 100%, bàn giao). |
| 029 | `page_act06_pairing_and_config` | `[ACT06] Button Pairing & Configuration` | `act-06-pairing-and-config.puml` | Ghép nối & cấu hình sản phẩm cho nút (8 invariants). |
| 030 | `page_act07a_customer_bank_verify` | `[ACT07A] Customer Bank Verification` | `act-07a-customer-bank-verify.puml` | Xác minh tài khoản ngân hàng Customer (2.000đ). |
| 031 | `page_act07b_store_bank_verify` | `[ACT07B] Store Bank Verification` | `act-07b-store-bank-verify.puml` | Xác minh tài khoản ngân hàng Store (`OWNERSHIP_VERIFIED`). |
| 032 | `page_act08a_web_storefront_order` | `[ACT08A] Website Storefront Order & Checkout` | `act-08a-web-storefront-order.puml` | Đặt hàng Web (`/storefront/orders`, idempotency, COD/PayOS). *Lưu ý: `/shop` thường đã bỏ chặn 5km ở code.* |
| 033 | `page_act08b_iot_button_order` | `[ACT08B] IoT Button Order Placement` | `act-08b-iot-button-order.puml` | Bấm nút vật lý đặt đơn (`/iot/events`). |
| 034 | `page_act09_order_process_deliver_pod` | `[ACT09] Order Processing & Delivery POD` | `act-09-order-process-deliver-pod.puml` | Store/Driver xác nhận, giao hàng, chụp POD & cộng ví khi `DELIVERED`. |
| 035 | `page_act10_store_withdrawal_payout` | `[ACT10] Store Withdrawal & PayOS Payout` | `act-10-store-withdrawal-payout.puml` | Store yêu cầu rút tiền & Node-3 Static-IP PayOS Payout. |
| 036 | `page_act11_rental_extension` | `[ACT11] Rental Contract Extension` | `act-11-rental-extension.puml` | Gia hạn hợp đồng thuê nút. |
| 037 | `page_act12_warranty_handling` | `[ACT12] Warranty Intake & Handling` | `act-12-warranty-handling.puml` | Tạo ticket bảo hành, đổi 1-1 (`approve-swap`) hoặc `lock-device` + hoàn cọc. |
| 038 | `page_act13_return_and_deposit_refund` | `[ACT13] Button Return & Deposit Refund` | `act-13-return-and-deposit-refund.puml` | Trả nút 2 bước, kiểm định & hoàn cọc tự động. |
| 039 | `page_act14_order_cancel_switch_late_receipt` | `[ACT14] Order Cancellation, Payment Switch & Late Receipt` | `act-14-order-cancel-switch-late-receipt.puml` | Hủy đơn, đổi phương thức thanh toán & webhook trễ. |
| 040 | `page_act_sup1_didit_ekyc` | `[ACT-SUP1] Didit eKYC Verification` | `act-sup-01-didit-ekyc.puml` | Xác minh danh tính Didit eKYC v3. |
| 041 | `page_act_sup2_store_cash_collection` | `[ACT-SUP2] Store Cash Voucher Collection` | `act-sup-02-store-cash-collection.puml` | Thu tiền mặt tại quầy (`CASH_STORE`, voucher, `RENTAL_CASH_COLLECTED`). |
| 042 | `page_act_sup3_admin_rbac_lock` | `[ACT-SUP3] Admin RBAC Grant/Revoke & Account Lock` | `act-sup-03-admin-rbac-lock.puml` | Phân quyền RBAC & khóa tài khoản (`ws:auth:revoke`). |
| 043 | `page_act16_order_payment_refund_payout` | `[ACT16] Order Payment Refund & Node-3 Sync` | `act-16-order-payment-refund-payout.puml` | Hoàn tiền đơn hàng & đồng bộ Node-3. |
| 044 | `page_act17_driver_shift_cod_handover` | `[ACT17] Delivery Shift & COD Handover` | `act-17-driver-shift-cod-handover.puml` | Ca giao hàng shipper & bàn giao tiền COD. |
| 045 | `page_act18_address_geocode_5km_quote` | `[ACT18] Address Geocoding & 5km Quote` | `act-18-address-geocode-5km-quote.puml` | Geocode địa chỉ & báo giá giao hàng Goong. |
| 046 | `page_act_sup4_forgot_reset_password` | `[ACT-SUP4] Forgot & Reset Password` | `act-sup-04-forgot-reset-password.puml` | Quên mật khẩu, OTP 6 số & đặt lại mật khẩu. |
| 047 | `page_act19_ble_device_setup` | `[ACT19] BLE Claim & Wi-Fi Provisioning` | `act-19-ble-device-setup.puml` | Ghép nối BLE GATT & cấp Wi-Fi cho ESP32-S3. |
| 048 | `page_act20_iot_telemetry_notifications` | `[ACT20] Telemetry, Alerts & Notifications` | `act-20-iot-telemetry-notifications.puml` | Nhận telemetry (`/iot/telemetry`), cảnh báo pin yếu/lỗi qua WS & FCM. |
| 049 | `page_act21_phone_google_auth` | `[ACT21] Google Auth & Rate Limit` | `act-21-phone-google-auth.puml` | Đăng nhập Google & Rate Limit (*lưu ý: `act-21` puml/tên file cũ có nhắc Phone OTP đã bị gỡ khỏi `AuthController`*). |
| 050 | `page_act22_device_template_deploy` | `[ACT22] Device Template & Batch Deploy` | `act-22-device-template-deploy.puml` | Tạo template & deploy hàng loạt thiết bị. |
| 051 | `page_act23_billing_overpayment_resolution` | `[ACT23] Overpayment & Excess Resolution` | `act-23-billing-overpayment-resolution.puml` | Xử lý thanh toán thừa (`BillingOverpayment`). |

### Nhóm E. State Machine Diagrams (`ST01` → `ST17` & `ST-SUP1..4`, Tab 052 → 074 — 23 sơ đồ)
| STT | Draw.io Tab ID | Tên Tab | File PUML | Trạng thái chính đối chiếu |
|---|---|---|---|---|
| 052 | `page_st01_store_subscription` | `[ST01] StoreSubscription State` | `st-01-store-subscription.puml` | `PENDING`, `ACTIVE`, `EXPIRED`, `CANCELLED`. |
| 053 | `page_st02_iot_button` | `[ST02] IoTButton State` | `st-02-iot-button.puml` | 3 vùng: `inventoryState`, `status`, `canOrder`. |
| 054 | `page_st03_button_rental` | `[ST03] ButtonRental State` | `st-03-button-rental.puml` | `PENDING_PAYMENT`, `PENDING_HANDOVER`, `ACTIVE`, `EXPIRED`, `RETURNED`, `CANCELLED`, `TERMINATED` (gồm `cancelRentalBeforeHandover()`). |
| 055 | `page_st04a_payment_transaction` | `[ST04A] PaymentTransaction State` | `st-04a-payment-transaction.puml` | `PaymentTransaction` & `PaymentRefundObligation`. |
| 056 | `page_st04b_billing_charge` | `[ST04B] BillingCharge State` | `st-04b-billing-charge.puml` | `BillingCharge` & `BillingOverpaymentObligation`. |
| 057 | `page_st05_order` | `[ST05] Order Status & Payment` | `st-05-order.puml` | `Order.orderStatus` & `Order.paymentStatus`. |
| 058 | `page_st06_customer_bank_verify` | `[ST06] Customer Bank Verification` | `st-06-customer-bank-verify.puml` | `CustomerBankVerificationProof` & `CustomerBankAccount`. |
| 059 | `page_st07_store_bank_verify` | `[ST07] Store Bank Verification` | `st-07-store-bank-verify.puml` | `BankAccountVerificationTx` & `StoreBankAccount`. |
| 060 | `page_st08_warranty_ticket` | `[ST08] WarrantyTicket State` | `st-08-warranty-ticket.puml` | `PENDING`, `SWAPPED` (`[Group A/B \| 1-1]`), `RESOLVED`, `REJECTED`. |
| 061 | `page_st09_deposit_refund` | `[ST09] DepositRefund State` | `st-09-deposit-refund.puml` | `PENDING_APPROVAL`, `PENDING_PAYOUT` (kèm `autoPayout`), `REFUNDED`. |
| 062 | `page_st10_store_withdrawal` | `[ST10] StoreWithdrawal State` | `st-10-store-withdrawal.puml` | Yêu cầu rút tiền & sync payout Node-3. |
| 063 | `page_st11_store_lifecycle` | `[ST11] Store Lifecycle State` | `st-11-store-lifecycle.puml` | `PENDING`, `ACTIVE`, `INACTIVE`, `SUSPENDED`. |
| 064 | `page_st_sup1_didit_ekyc` | `[ST-SUP1] Didit eKYC Lifecycles` | `st-sup-01-didit-ekyc.puml` | `IdentityVerificationSession` & `User.kycStatus`. |
| 065 | `page_st_sup2a_store_cash_voucher` | `[ST-SUP2A] StoreCashVoucher State` | `st-sup-02a-store-cash-voucher.puml` | `ACTIVE`, `CONSUMED`, `EXPIRED`, `REVOKED`. |
| 066 | `page_st_sup2b_rental_return` | `[ST-SUP2B] RentalReturn State` | `st-sup-02b-rental-return.puml` | Quy trình 2 bước trả nút. |
| 067 | `page_st_sup3_bank_refund_obligations` | `[ST-SUP3] Bank Refund Obligations` | `st-sup-03-bank-refund-obligations.puml` | Nghĩa vụ hoàn tiền 2.000đ cho Customer & Store. |
| 068 | `page_st_sup4_user_platform_membership` | `[ST-SUP4] User Account & PlatformMembership Lifecycles` | `st-sup-04-user-platform-membership.puml` | `User.status` & `PlatformMembership.status`. |
| 069 | `page_st12_driver_shift_and_duty` | `[ST12] DriverShift & DriverDuty State` | `st-12-driver-shift-and-duty.puml` | Trạng thái ca trực & nhiệm vụ giao hàng. |
| 070 | `page_st13_provisioning_and_pairing_token` | `[ST13] ProvisioningSession & PairingToken State` | `st-13-provisioning-and-pairing-token.puml` | Phiên cấp Wi-Fi & token ghép nối. |
| 071 | `page_st14_payment_refund_attempt_and_receipt` | `[ST14] RefundAttempt & OrderReceipt State` | `st-14-payment-refund-attempt-and-receipt.puml` | Lượt chi hộ hoàn tiền & biên nhận đơn hàng. |
| 072 | `page_st15_outbox_and_dlq` | `[ST15] OutboxEvent & DeadLetterJob State` | `st-15-outbox-and-dlq.puml` | Hàng đợi Outbox & DeadLetterJob. |
| 073 | `page_st16_idempotency_keys` | `[ST16] Idempotency Keys State` | `st-16-idempotency-keys.puml` | `ApiIdempotencyKey` & `IotIdempotencyKey`. |
| 074 | `page_st17_catalog_and_store_customer` | `[ST17] Catalog & StoreCustomer State` | `st-17-catalog-and-store-customer.puml` | `Product`, `ProductDiscount` & `StoreCustomer`. |

### Nhóm F. Use Case & Feature Cluster Diagrams (`UC 0..5`, `FE 1..12`, Tab 075 → 092 — 18 sơ đồ)
- **Use Cases (Tab 075 → 080)**: `page_uc_system_overview` (`uc-00-system-overview.puml`), `page_uc_customer` (`uc-01-customer.puml`), `page_uc_store_owner` (`uc-02-store-owner.puml`), `page_uc_system_staff` (`uc-03-system-staff.puml`), `page_uc_admin` (`uc-04-admin.puml`), `page_uc_iot_device` (`uc-05-iot-device.puml`).
- **Feature Clusters (Tab 081 → 092)**: `page_fe_c1_account` (`fe-01` — *lưu ý đã xóa Phone OTP*), `page_fe_c2_admin` (`fe-02`), `page_fe_c3_ekyc` (`fe-03`), `page_fe_c4_address` (`fe-04`), `page_fe_c5_devices` (`fe-05`), `page_fe_c6_shopping` (`fe-06`), `page_fe_c7_orders` (`fe-07`), `page_fe_c8_rentals` (`fe-08`), `page_fe_c9_warranty` (`fe-09`), `page_fe_c10_store` (`fe-10`), `page_fe_c11_banking_wallet` (`fe-11`), `page_fe_c12_notif_analytics` (`fe-12`).

### Nhóm G. Class Diagrams (`CLS 00` → `CLS 36`, Tab 093 → 129 — 37 sơ đồ)
Các tab từ `page_cls_00_core_domain` (`093`) đến `page_cls_36_legacy_handover_overpayment` (`129`), ánh xạ 1-1 với `docs/diagrams/cls-00-*.puml` .. `cls-36-*.puml`.
- Trong đó **12 sơ đồ đã được sửa lỗi CRITICAL/HIGH từ source code** (có note `2026-12-03 Code Sync` trong Draw.io):
  - `CLS 00` (`cls-00`): đồng bộ schema thực tế (`prisma/schema.prisma`, hiện 74 models).
  - `CLS 01` (`cls-01`): dùng `AuthOtp` thay `EmailVerificationToken`; `register()` tạo `ACTIVE` + mail bất đồng bộ.
  - `CLS 02` (`cls-02`): `refresh()` ném `401` khi reuse RefreshToken (không revoke toàn bộ family).
  - `CLS 05` (`cls-05`): `approveStore()` không check eKYC tiên quyết và không tự tạo `StoreWallet`.
  - `CLS 11` (`cls-11`): cộng ví doanh thu ở `OrdersRepository` khi `DELIVERED/COMPLETED`, không cộng lúc PayOS `PAID`.
  - `CLS 13` (`cls-13`): tồn kho 2 pha (reserve `PENDING`, trừ kho vật lý `DELIVERED/COMPLETED`).
  - `CLS 18` (`cls-18`): bỏ `conditionGrade/deductionAmount` trên `RentalReturn` & `approveDepositRefund` khỏi `AdminRentalsController`.
  - `CLS 19` (`cls-19`): thứ tự khóa `iot_button` trước `warranty_tickets`.
  - `CLS 20` (`cls-20`): trial 1 lần/`ownerUserId`; bỏ check quota `maxProducts`.
  - `CLS 24` (`cls-24`): bổ sung `AdminService` & `AdminRepository`, rule `>5m` ở `StoreWalletService.syncWithdrawalPayoutStatus`.
  - `CLS 25` (`cls-25`): route qua `StorePaymentRefundsController`, bổ sung `ORDER_REFUND_HOLD/RELEASE/DEBIT`.
  - `CLS 35` (`cls-35`): bỏ bảng `DeviceTemplateItem` không tồn tại; tách web `factoryReset` (`INACTIVE`) vs hardware `FACTORY_RESET` (`ACTIVE`).
- *Lưu ý kiểm tra cho reviewer*: `CLS 33` (`cls-33`) vừa được cập nhật bỏ Phone OTP ở commit `8928780`; các `CLS` khác ngoài 12 bản sửa và `CLS 09`/`12` có thể vẫn dùng naming/method giả định theo chuẩn R4 nên cần đối chiếu kỹ với file `.ts` thực tế.

### Nhóm H. Sequence Diagrams (`SEQ 01` → `SEQ 39`, Tab 130 → 168 — 39 sơ đồ)
Các tab từ `page_seq_01_register_verify_email` (`130`) đến `page_seq_39_store_order_refund_escrow` (`168`), ánh xạ với `docs/diagrams/seq-01-*.puml` .. `seq-39-*.puml`:
- **12 bản sửa CRITICAL/HIGH đã đồng bộ**: `SEQ 01`, `SEQ 08` (8 invariants trước `remapStore`), `SEQ 14` (`PAYOS`/`CASH_STORE`, `pickupStoreId`, `RENTAL_CASH_VISIT_CREATED`, `BILLING_CHARGE_SETTLED`), `SEQ 18` (2 bước `autoPayout`), `SEQ 19` (khóa `iot_button` trước `warranty_tickets`), `SEQ 24`, `SEQ 25` (`StorePaymentRefundsController`), `SEQ 29` (`AdminService/Repository` + Redis Cache-Aside), `SEQ 31` (`IotService` -> `EventsGateway`/`NotificationsService`), `SEQ 32` (`70/15/15%` + `AuthRateLimitGuard`), `SEQ 33` (`StoresController -> StoresService -> MediaService` & bỏ Phone OTP), `SEQ 35` (tách web vs hardware `FACTORY_RESET`).
- **3 sơ đồ bổ sung (`SEQ 37..39`) — LƯU Ý SAI KHÁC TÊN TAB `SEQ 39`**:
  - `166 | page_seq_37_rental_prehandover_cancel_refund` (`seq-37-rental-prehandover-cancel-refund.puml`): Hủy thuê nút trước bàn giao (`PAID_PENDING_HANDOVER`) & hoàn 100% cọc + thuê.
  - `167 | page_seq_38_store_wallet_topup_cod_credit` (`seq-38-store-wallet-topup-and-cod-commission.puml`): Nạp ví Store qua PayOS (`WALLET_TOPUP`) & hạn mức tín dụng COD `-100.000đ`.
  - `168 | page_seq_39_store_order_refund_escrow`: Trong Draw.io là **Store Order Refund Escrow (`PLATFORM_ESCROW` vs `STORE_WALLET` hold/release/debit)**, còn trong `docs/diagrams/` file `seq-39-websocket-auth-and-room-isolation.puml` lại mô tả **WebSocket Auth Handshake, Room Isolation & Redis Pub/Sub `ws:auth:revoke`**. *(Reviewer cần lưu ý sự lệch cặp này giữa Draw.io tab 168 và file `seq-39` `.puml`).*

### Nhóm I. Package Diagram & End-to-End Flow Diagrams (Tab 169 → 176 — 8 sơ đồ)
| STT | Draw.io Tab ID | Tên Tab | File PUML | Đối chiếu |
|---|---|---|---|---|
| 169 | `gKw0wZhZ_R-vBiWEmVyB` | `[PKG] System Package Diagram (Full Stack & IoT)` | `pkg-01-system-packages.puml` | Đã đồng bộ mới nhất (`9d782b8`): Backend (`44` controllers, `74` models, `common -> prisma`, `store-staff`), Frontend (`59` routes), Mobile (`Mobile-2/lib`, `137` files), Hardware (`Hardware/src`), CF Worker (`70/15/15%`, `10–12s`). |
| 170 | `page_flow_01_auth` | `[FLOW 01] Auth, Email OTP & Google OAuth` | *(Draw.io only)* | Luồng tổng Auth, Email OTP & Google OAuth. |
| 171 | `page_flow_02_store_onboarding` | `[FLOW 02] Store Onboarding, eKYC & Bank` | *(Draw.io only)* | Luồng tổng mở Store, eKYC & Bank. |
| 172 | `page_flow_03_iot_devices` | `[FLOW 03] IoT Devices, BLE/QR & Mapping` | *(Draw.io only)* | Luồng tổng thiết bị IoT, BLE/QR & gán sản phẩm. |
| 173 | `page_flow_04_rental` | `[FLOW 04] Button Rental, Handover & Return` | *(Draw.io only)* | Luồng tổng thuê nút, bàn giao & trả nút. |
| 174 | `page_flow_05_orders` | `[FLOW 05] Web Shop vs IoT Button Order` | *(Draw.io only)* | Luồng tổng đặt hàng Web `/shop` (không chặn 5km) vs Nút IoT (giữ 5km). |
| 175 | `page_flow_06_delivery` | `[FLOW 06] Delivery, POD & Wallet Settlement` | *(Draw.io only)* | Luồng tổng giao hàng, POD & cộng ví khi `DELIVERED`. |
| 176 | `page_flow_07_finance` | `[FLOW 07] Order Refunds & Store Withdrawals` | *(Draw.io only)* | Luồng tổng hoàn tiền đơn hàng & rút tiền Store. |
