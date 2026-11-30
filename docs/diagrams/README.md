# Thư mục Mã nguồn Sơ đồ PlantUML (/docs/diagrams) — Toàn bộ 166 Sơ đồ Dự án

Thư mục này lưu trọn vẹn **`166` file mã nguồn PlantUML (`.puml`)** khớp **1-1 với `166` tab** trong [`ERD_Level_3_Editable.drawio`](../../BRD/ERD_Level_3_Editable.drawio), dùng chung theme [`style.iuml`](./style.iuml).

## 1. Thống kê theo Nhóm Sơ đồ

| Nhóm sơ đồ | Số lượng file | Vị trí sử dụng trong Báo cáo |
| :--- | :---: | :--- |
| **ERD (Conceptual, Logical, Physical)** | `3` | R4 mục 2.1–2.2 |
| **System Architecture & Context** | `2` | R1 mục 3 · R3 mục 1 · R4 |
| **UML Component Diagram** | `1` | R4 mục 1.1 |
| **Gantt Chart (Iteration Plan)** | `1` | R2 mục 3 |
| **UML Deployment Diagrams** | `2` | R4 mục 1.2 · R6 |
| **Screen Flow Dialog Maps (Wiegers)** | `5` | R3 mục 5 · R4 mục 3.5 |
| **Algorithm Flowcharts** | `5` | R4 mục 3.3 |
| **Evaluation Design Flowcharts** | `3` | Research Component phần 4 |
| **UML Activity Diagrams (Swimlane)** | `29` | R3 mục 4.1 |
| **UML State Machine Diagrams** | `23` | R3 mục 4.4 · R4 · R5 |
| **UML Use Case Diagrams** | `6` | R3 mục 4.2 |
| **Frontend 12-Cluster Flow Audits** | `12` | R3 mục 5 (FE Audit) |
| **UML Class Diagrams (Core + 1-1 SEQ)** | `37` | R4 mục 3.1 |
| **UML Sequence Diagrams** | `36` | R4 mục 3.2 · R5 |
| **UML Package Diagram (Full Stack & IoT)** | `1` | R4 mục 1.1 / Package |
| **Tổng cộng** | **`166`** | **Khớp 100% file Draw.io** |

## 2. Mục lục Đầy đủ 1-1 (166 Sơ đồ)

| Tab # | Tên Tab Draw.io | File PlantUML | Vị trí Báo cáo |
| :---: | :--- | :--- | :--- |
| `001` | [ERD Level 3] Physical Data Model (74 Tables) | [`erd-03-physical-73-tables.puml`](./erd-03-physical-73-tables.puml) | R4 mục 2.1–2.2 |
| `002` | [ERD Level 2] Logical Data Model | [`erd-02-logical-ldm.puml`](./erd-02-logical-ldm.puml) | R4 mục 2.1–2.2 |
| `003` | [ERD Level 1] Conceptual Data Model (CDM) | [`erd-01-conceptual-cdm.puml`](./erd-01-conceptual-cdm.puml) | R4 mục 2.1–2.2 |
| `004` | [ARCH] System Architecture | [`arch-01-system-architecture.puml`](./arch-01-system-architecture.puml) | R4 mục 1.1 / Kiến trúc |
| `005` | [COMP] System Component Diagram (R4) | [`comp-01-system-components.puml`](./comp-01-system-components.puml) | R4 mục 1.1 |
| `006` | [DEP 01] Production Deployment (UML) | [`dep-01-production.puml`](./dep-01-production.puml) | R4 mục 1.2 · R6 |
| `007` | [DEP 02] Docker Staging Deployment (UML) | [`dep-02-docker-staging.puml`](./dep-02-docker-staging.puml) | R4 mục 1.2 · R6 |
| `008` | [CTX] Context Diagram | [`ctx-01-context-diagram.puml`](./ctx-01-context-diagram.puml) | R1 mục 3 · R3 mục 1 |
| `009` | [GANTT] Iteration Plan & Milestones (R2) | [`gantt-01-iterations.puml`](./gantt-01-iterations.puml) | R2 mục 3 |
| `010` | [SF 00] Master & Auth Dialog Map | [`sf-00-master.puml`](./sf-00-master.puml) | R3 mục 5 · R4 mục 3.5 |
| `011` | [SF 01] Customer Dialog Map | [`sf-01-customer.puml`](./sf-01-customer.puml) | R3 mục 5 · R4 mục 3.5 |
| `012` | [SF 02] Store Owner Dialog Map | [`sf-02-store-owner.puml`](./sf-02-store-owner.puml) | R3 mục 5 · R4 mục 3.5 |
| `013` | [SF 03] System Staff Dialog Map | [`sf-03-system-staff.puml`](./sf-03-system-staff.puml) | R3 mục 5 · R4 mục 3.5 |
| `014` | [SF 04] Admin & Super Admin Dialog Map | [`sf-04-admin.puml`](./sf-04-admin.puml) | R3 mục 5 · R4 mục 3.5 |
| `015` | [ALG 01] IoT HMAC & Button Event | [`alg-01-iot-hmac-event.puml`](./alg-01-iot-hmac-event.puml) | R4 mục 3.3 |
| `016` | [ALG 02] Goong 5km Delivery Eligibility | [`alg-02-delivery-5km-eligibility.puml`](./alg-02-delivery-5km-eligibility.puml) | R4 mục 3.3 |
| `017` | [ALG 03] Edge LB & 3-Way Failover | [`alg-03-edge-weighted-failover.puml`](./alg-03-edge-weighted-failover.puml) | R4 mục 3.3 |
| `018` | [ALG 04] Deadlock-Free Stock Lock | [`alg-04-deadlock-free-stock-lock.puml`](./alg-04-deadlock-free-stock-lock.puml) | R4 mục 3.3 |
| `019` | [ALG 05] Penny 2k Bank Verify & Refund | [`alg-05-bank-penny-verification.puml`](./alg-05-bank-penny-verification.puml) | R4 mục 3.3 |
| `020` | [EVAL 01] RQ-1 Multi-Cloud Edge Routing | [`eval-01-multicloud-edge-routing.puml`](./eval-01-multicloud-edge-routing.puml) | Research Component phần 4 (RC-4) |
| `021` | [EVAL 02] RQ-2 ESP32-S3 Power & Latency | [`eval-02-esp32-power-and-latency.puml`](./eval-02-esp32-power-and-latency.puml) | Research Component phần 4 (RC-4) |
| `022` | [EVAL 03] RQ-3 Concurrency & Idempotency | [`eval-03-concurrency-and-idempotency.puml`](./eval-03-concurrency-and-idempotency.puml) | Research Component phần 4 (RC-4) |
| `023` | [ACT01] Register Verify & Login | [`act-01-auth-register-login.puml`](./act-01-auth-register-login.puml) | R3 mục 4.1 |
| `024` | [ACT02] Store Registration & Approval | [`act-02-store-onboarding-approval.puml`](./act-02-store-onboarding-approval.puml) | R3 mục 4.1 |
| `025` | [ACT15] Store Subscription Purchase & Renewal | [`act-15-store-subscription.puml`](./act-15-store-subscription.puml) | R3 mục 4.1 |
| `026` | [ACT03] Prepare Store for Selling | [`act-03-store-preparation.puml`](./act-03-store-preparation.puml) | R3 mục 4.1 |
| `027` | [ACT04] Warehouse Intake & Button Allocation | [`act-04-warehouse-allocate-buttons.puml`](./act-04-warehouse-allocate-buttons.puml) | R3 mục 4.1 |
| `028` | [ACT05] Rent IoT Button & Handover | [`act-05-rental-and-handover.puml`](./act-05-rental-and-handover.puml) | R3 mục 4.1 |
| `029` | [ACT06] Button Pairing & Configuration | [`act-06-pairing-and-config.puml`](./act-06-pairing-and-config.puml) | R3 mục 4.1 |
| `030` | [ACT07A] Customer Bank Verification | [`act-07a-customer-bank-verify.puml`](./act-07a-customer-bank-verify.puml) | R3 mục 4.1 |
| `031` | [ACT07B] Store Bank Verification | [`act-07b-store-bank-verify.puml`](./act-07b-store-bank-verify.puml) | R3 mục 4.1 |
| `032` | [ACT08A] Website Storefront Order & Checkout | [`act-08a-web-storefront-order.puml`](./act-08a-web-storefront-order.puml) | R3 mục 4.1 |
| `033` | [ACT08B] IoT Button Order Placement | [`act-08b-iot-button-order.puml`](./act-08b-iot-button-order.puml) | R3 mục 4.1 |
| `034` | [ACT09] Order Processing & Delivery POD | [`act-09-order-process-deliver-pod.puml`](./act-09-order-process-deliver-pod.puml) | R3 mục 4.1 |
| `035` | [ACT14] Order Cancellation, Payment Switch & Late Receipt | [`act-14-order-cancel-switch-late-receipt.puml`](./act-14-order-cancel-switch-late-receipt.puml) | R3 mục 4.1 |
| `036` | [ACT10] Store Withdrawal & PayOS Payout | [`act-10-store-withdrawal-payout.puml`](./act-10-store-withdrawal-payout.puml) | R3 mục 4.1 |
| `037` | [ACT11] Rental Contract Extension | [`act-11-rental-extension.puml`](./act-11-rental-extension.puml) | R3 mục 4.1 |
| `038` | [ACT12] Warranty Intake & Handling | [`act-12-warranty-handling.puml`](./act-12-warranty-handling.puml) | R3 mục 4.1 |
| `039` | [ACT13] Button Return & Deposit Refund | [`act-13-return-and-deposit-refund.puml`](./act-13-return-and-deposit-refund.puml) | R3 mục 4.1 |
| `040` | [ACT-SUP1] Didit eKYC Verification | [`act-sup-01-didit-ekyc.puml`](./act-sup-01-didit-ekyc.puml) | R3 mục 4.1 |
| `041` | [ACT-SUP2] Store Cash Voucher Collection | [`act-sup-02-store-cash-collection.puml`](./act-sup-02-store-cash-collection.puml) | R3 mục 4.1 |
| `042` | [ACT-SUP3] Admin RBAC Grant/Revoke & Account Lock | [`act-sup-03-admin-rbac-lock.puml`](./act-sup-03-admin-rbac-lock.puml) | R3 mục 4.1 |
| `043` | [ACT16] Order Payment Refund & Node-3 Sync | [`act-16-order-payment-refund-payout.puml`](./act-16-order-payment-refund-payout.puml) | R3 mục 4.1 |
| `044` | [ACT17] Delivery Shift & COD Handover | [`act-17-driver-shift-cod-handover.puml`](./act-17-driver-shift-cod-handover.puml) | R3 mục 4.1 |
| `045` | [ACT18] Address Geocoding & 5km Quote | [`act-18-address-geocode-5km-quote.puml`](./act-18-address-geocode-5km-quote.puml) | R3 mục 4.1 |
| `046` | [ACT-SUP4] Forgot & Reset Password | [`act-sup-04-forgot-reset-password.puml`](./act-sup-04-forgot-reset-password.puml) | R3 mục 4.1 |
| `047` | [ACT19] BLE Claim & Wi-Fi Provisioning | [`act-19-ble-device-setup.puml`](./act-19-ble-device-setup.puml) | R3 mục 4.1 |
| `048` | [ACT20] Telemetry, Alerts & Notifications | [`act-20-iot-telemetry-notifications.puml`](./act-20-iot-telemetry-notifications.puml) | R3 mục 4.1 |
| `049` | [ACT21] Phone OTP, Google & Rate Limit | [`act-21-phone-google-auth.puml`](./act-21-phone-google-auth.puml) | R3 mục 4.1 |
| `050` | [ACT22] Device Template & Batch Deploy | [`act-22-device-template-deploy.puml`](./act-22-device-template-deploy.puml) | R3 mục 4.1 |
| `051` | [ACT23] Overpayment & Excess Resolution | [`act-23-billing-overpayment-resolution.puml`](./act-23-billing-overpayment-resolution.puml) | R3 mục 4.1 |
| `052` | [ST01] StoreSubscription State | [`st-01-store-subscription.puml`](./st-01-store-subscription.puml) | R3 mục 4.4 · R4 · R5 |
| `053` | [ST02] IoTButton State | [`st-02-iot-button.puml`](./st-02-iot-button.puml) | R3 mục 4.4 · R4 · R5 |
| `054` | [ST03] ButtonRental State | [`st-03-button-rental.puml`](./st-03-button-rental.puml) | R3 mục 4.4 · R4 · R5 |
| `055` | [ST04A] PaymentTransaction State | [`st-04a-payment-transaction.puml`](./st-04a-payment-transaction.puml) | R3 mục 4.4 · R4 · R5 |
| `056` | [ST04B] BillingCharge State | [`st-04b-billing-charge.puml`](./st-04b-billing-charge.puml) | R3 mục 4.4 · R4 · R5 |
| `057` | [ST05] Order Status & Payment | [`st-05-order.puml`](./st-05-order.puml) | R3 mục 4.4 · R4 · R5 |
| `058` | [ST06] Customer Bank Verification | [`st-06-customer-bank-verify.puml`](./st-06-customer-bank-verify.puml) | R3 mục 4.4 · R4 · R5 |
| `059` | [ST07] Store Bank Verification | [`st-07-store-bank-verify.puml`](./st-07-store-bank-verify.puml) | R3 mục 4.4 · R4 · R5 |
| `060` | [ST08] WarrantyTicket State | [`st-08-warranty-ticket.puml`](./st-08-warranty-ticket.puml) | R3 mục 4.4 · R4 · R5 |
| `061` | [ST09] DepositRefund State | [`st-09-deposit-refund.puml`](./st-09-deposit-refund.puml) | R3 mục 4.4 · R4 · R5 |
| `062` | [ST10] StoreWithdrawal State | [`st-10-store-withdrawal.puml`](./st-10-store-withdrawal.puml) | R3 mục 4.4 · R4 · R5 |
| `063` | [ST11] Store Lifecycle State | [`st-11-store-lifecycle.puml`](./st-11-store-lifecycle.puml) | R3 mục 4.4 · R4 · R5 |
| `064` | [ST-SUP1] Didit eKYC Lifecycles | [`st-sup-01-didit-ekyc.puml`](./st-sup-01-didit-ekyc.puml) | R3 mục 4.4 · R4 · R5 |
| `065` | [ST-SUP2A] StoreCashVoucher State | [`st-sup-02a-store-cash-voucher.puml`](./st-sup-02a-store-cash-voucher.puml) | R3 mục 4.4 · R4 · R5 |
| `066` | [ST-SUP2B] RentalReturn State | [`st-sup-02b-rental-return.puml`](./st-sup-02b-rental-return.puml) | R3 mục 4.4 · R4 · R5 |
| `067` | [ST-SUP3] Bank Refund Obligations | [`st-sup-03-bank-refund-obligations.puml`](./st-sup-03-bank-refund-obligations.puml) | R3 mục 4.4 · R4 · R5 |
| `068` | [ST-SUP4] User Account & PlatformMembership Lifecycles | [`st-sup-04-user-platform-membership.puml`](./st-sup-04-user-platform-membership.puml) | R3 mục 4.4 · R4 · R5 |
| `069` | [ST12] DriverShift & DriverDuty State | [`st-12-driver-shift-and-duty.puml`](./st-12-driver-shift-and-duty.puml) | R3 mục 4.4 · R4 · R5 |
| `070` | [ST13] ProvisioningSession & PairingToken State | [`st-13-provisioning-and-pairing-token.puml`](./st-13-provisioning-and-pairing-token.puml) | R3 mục 4.4 · R4 · R5 |
| `071` | [ST14] RefundAttempt & OrderReceipt State | [`st-14-payment-refund-attempt-and-receipt.puml`](./st-14-payment-refund-attempt-and-receipt.puml) | R3 mục 4.4 · R4 · R5 |
| `072` | [ST15] OutboxEvent & DeadLetterJob State | [`st-15-outbox-and-dlq.puml`](./st-15-outbox-and-dlq.puml) | R3 mục 4.4 · R4 · R5 |
| `073` | [ST16] Idempotency Keys State | [`st-16-idempotency-keys.puml`](./st-16-idempotency-keys.puml) | R3 mục 4.4 · R4 · R5 |
| `074` | [ST17] Catalog & StoreCustomer State | [`st-17-catalog-and-store-customer.puml`](./st-17-catalog-and-store-customer.puml) | R3 mục 4.4 · R4 · R5 |
| `075` | [UC] Core System Use Case Diagram | [`uc-00-system-overview.puml`](./uc-00-system-overview.puml) | R3 mục 4.2 |
| `076` | [UC 1] Customer Use Case | [`uc-01-customer.puml`](./uc-01-customer.puml) | R3 mục 4.2 |
| `077` | [UC 2] Store Owner Use Case | [`uc-02-store-owner.puml`](./uc-02-store-owner.puml) | R3 mục 4.2 |
| `078` | [UC 3] System Staff Use Case | [`uc-03-system-staff.puml`](./uc-03-system-staff.puml) | R3 mục 4.2 |
| `079` | [UC 4] System Admin Use Case | [`uc-04-admin.puml`](./uc-04-admin.puml) | R3 mục 4.2 |
| `080` | [UC 5] IoT Device (ESP32-S3) Use Case | [`uc-05-iot-device.puml`](./uc-05-iot-device.puml) | R3 mục 4.2 |
| `081` | [FE 1] Cụm 1 - Tài khoản | [`fe-01-c1-account.puml`](./fe-01-c1-account.puml) | R3 mục 5 (FE Audit) |
| `082` | [FE 2] Cụm 2 - Quản trị Admin | [`fe-02-c2-admin.puml`](./fe-02-c2-admin.puml) | R3 mục 5 (FE Audit) |
| `083` | [FE 3] Cụm 3 - eKYC Didit | [`fe-03-c3-ekyc.puml`](./fe-03-c3-ekyc.puml) | R3 mục 5 (FE Audit) |
| `084` | [FE 4] Cụm 4 - Địa chỉ & 5km | [`fe-04-c4-address.puml`](./fe-04-c4-address.puml) | R3 mục 5 (FE Audit) |
| `085` | [FE 5] Cụm 5 - Nút bấm IoT | [`fe-05-c5-devices.puml`](./fe-05-c5-devices.puml) | R3 mục 5 (FE Audit) |
| `086` | [FE 6] Cụm 6 - Mua hàng & PayOS | [`fe-06-c6-shopping.puml`](./fe-06-c6-shopping.puml) | R3 mục 5 (FE Audit) |
| `087` | [FE 7] Cụm 7 - Đơn hàng & POD | [`fe-07-c7-orders.puml`](./fe-07-c7-orders.puml) | R3 mục 5 (FE Audit) |
| `088` | [FE 8] Cụm 8 - Thuê & Trả nút | [`fe-08-c8-rentals.puml`](./fe-08-c8-rentals.puml) | R3 mục 5 (FE Audit) |
| `089` | [FE 9] Cụm 9 - Bảo hành | [`fe-09-c9-warranty.puml`](./fe-09-c9-warranty.puml) | R3 mục 5 (FE Audit) |
| `090` | [FE 10] Cụm 10 - Quản lý Store | [`fe-10-c10-store.puml`](./fe-10-c10-store.puml) | R3 mục 5 (FE Audit) |
| `091` | [FE 11] Cụm 11 - Ngân hàng & Ví | [`fe-11-c11-banking-wallet.puml`](./fe-11-c11-banking-wallet.puml) | R3 mục 5 (FE Audit) |
| `092` | [FE 12] Cụm 12 - Thông báo & Dashboard | [`fe-12-c12-notif-analytics.puml`](./fe-12-c12-notif-analytics.puml) | R3 mục 5 (FE Audit) |
| `093` | [CLS 00] Core Domain Class Diagram | [`cls-00-core-domain.puml`](./cls-00-core-domain.puml) | R4 mục 3.1 |
| `094` | [CLS 01] Register & Email Verification | [`cls-01-register-verify-email.puml`](./cls-01-register-verify-email.puml) | R4 mục 3.1 |
| `095` | [CLS 02] Login, Refresh & Logout | [`cls-02-login-refresh-logout.puml`](./cls-02-login-refresh-logout.puml) | R4 mục 3.1 |
| `096` | [CLS 03] Forgot & Reset Password | [`cls-03-forgot-reset-password.puml`](./cls-03-forgot-reset-password.puml) | R4 mục 3.1 |
| `097` | [CLS 04] Didit eKYC Verification | [`cls-04-ekyc-didit.puml`](./cls-04-ekyc-didit.puml) | R4 mục 3.1 |
| `098` | [CLS 05] Admin Store Approval & Rejection | [`cls-05-admin-store-approval.puml`](./cls-05-admin-store-approval.puml) | R4 mục 3.1 |
| `099` | [CLS 06] Admin RBAC & Account Lock | [`cls-06-admin-rbac-lock.puml`](./cls-06-admin-rbac-lock.puml) | R4 mục 3.1 |
| `100` | [CLS 07] System Staff Device Allocation | [`cls-07-allocate-devices.puml`](./cls-07-allocate-devices.puml) | R4 mục 3.1 |
| `101` | [CLS 08] Button Pairing & Configuration | [`cls-08-pairing-config.puml`](./cls-08-pairing-config.puml) | R4 mục 3.1 |
| `102` | [CLS 09] IoT Button Order Placement | [`cls-09-iot-order.puml`](./cls-09-iot-order.puml) | R4 mục 3.1 |
| `103` | [CLS 10] Website Storefront Checkout | [`cls-10-storefront-order.puml`](./cls-10-storefront-order.puml) | R4 mục 3.1 |
| `104` | [CLS 11] PayOS Order Payment & Webhook | [`cls-11-payos-order-payment.puml`](./cls-11-payos-order-payment.puml) | R4 mục 3.1 |
| `105` | [CLS 12] Order Cancel & Payment Switch | [`cls-12-cancel-or-change-payment.puml`](./cls-12-cancel-or-change-payment.puml) | R4 mục 3.1 |
| `106` | [CLS 13] Order Fulfillment, Delivery & POD | [`cls-13-owner-process-deliver-pod.puml`](./cls-13-owner-process-deliver-pod.puml) | R4 mục 3.1 |
| `107` | [CLS 14] Button Rental & PayOS Payment | [`cls-14-rental-register-payos.puml`](./cls-14-rental-register-payos.puml) | R4 mục 3.1 |
| `108` | [CLS 15] In-Store Cash Voucher Collection | [`cls-15-store-cash-collection.puml`](./cls-15-store-cash-collection.puml) | R4 mục 3.1 |
| `109` | [CLS 16] Admin Rental Assignment & Handover | [`cls-16-admin-assign-handover.puml`](./cls-16-admin-assign-handover.puml) | R4 mục 3.1 |
| `110` | [CLS 17] Rental Contract Extension | [`cls-17-rental-extension.puml`](./cls-17-rental-extension.puml) | R4 mục 3.1 |
| `111` | [CLS 18] Button Return, Inspection & Deposit Refund | [`cls-18-return-inspect-refund.puml`](./cls-18-return-inspect-refund.puml) | R4 mục 3.1 |
| `112` | [CLS 19] Hardware Warranty Intake & Swap | [`cls-19-warranty-tickets.puml`](./cls-19-warranty-tickets.puml) | R4 mục 3.1 |
| `113` | [CLS 20] Store Subscription Purchase & Renewal | [`cls-20-store-subscription.puml`](./cls-20-store-subscription.puml) | R4 mục 3.1 |
| `114` | [CLS 21] Customer Bank Penny Verification | [`cls-21-customer-bank-penny-verify.puml`](./cls-21-customer-bank-penny-verify.puml) | R4 mục 3.1 |
| `115` | [CLS 22] Store Bank Verification | [`cls-22-store-bank-verify.puml`](./cls-22-store-bank-verify.puml) | R4 mục 3.1 |
| `116` | [CLS 23] Store Wallet Withdrawal Request | [`cls-23-store-request-withdrawal.puml`](./cls-23-store-request-withdrawal.puml) | R4 mục 3.1 |
| `117` | [CLS 24] Admin Store Payout & Reconciliation | [`cls-24-admin-payout-reconcile.puml`](./cls-24-admin-payout-reconcile.puml) | R4 mục 3.1 |
| `118` | [CLS 25] Order Refund Payout & Reconciliation | [`cls-25-order-payment-refund-payout-sync.puml`](./cls-25-order-payment-refund-payout-sync.puml) | R4 mục 3.1 |
| `119` | [CLS 26] Store Delivery Shift & COD Handover | [`cls-26-driver-shift-cod-handover.puml`](./cls-26-driver-shift-cod-handover.puml) | R4 mục 3.1 |
| `120` | [CLS 27] Store Catalog, Discount & Inventory | [`cls-27-store-catalog-discount-inventory.puml`](./cls-27-store-catalog-discount-inventory.puml) | R4 mục 3.1 |
| `121` | [CLS 28] Customer Address & 5km Quote | [`cls-28-customer-address-5km-quote.puml`](./cls-28-customer-address-5km-quote.puml) | R4 mục 3.1 |
| `122` | [CLS 29] Multi-Role Analytics & Redis Cache | [`cls-29-analytics-dashboard-cache.puml`](./cls-29-analytics-dashboard-cache.puml) | R4 mục 3.1 |
| `123` | [CLS 30] Web BLE Claim & Wi-Fi Setup | [`cls-30-ble-claim-wifi-setup.puml`](./cls-30-ble-claim-wifi-setup.puml) | R4 mục 3.1 |
| `124` | [CLS 31] Telemetry, WS & FCM Notifications | [`cls-31-iot-telemetry-notifications.puml`](./cls-31-iot-telemetry-notifications.puml) | R4 mục 3.1 |
| `125` | [CLS 32] Worker Failover & Auth Rate Limit | [`cls-32-worker-failover-ratelimit.puml`](./cls-32-worker-failover-ratelimit.puml) | R4 mục 3.1 |
| `126` | [CLS 33] Phone OTP, Google & Avatar/Logo | [`cls-33-phone-google-auth-media.puml`](./cls-33-phone-google-auth-media.puml) | R4 mục 3.1 |
| `127` | [CLS 34] Quick Reorder & Lifecycle Workers | [`cls-34-quick-reorder-and-workers.puml`](./cls-34-quick-reorder-and-workers.puml) | R4 mục 3.1 |
| `128` | [CLS 35] Device Templates, Transfer & Reset | [`cls-35-device-template-deploy-reset.puml`](./cls-35-device-template-deploy-reset.puml) | R4 mục 3.1 |
| `129` | [CLS 36] Legacy Handover & Overpayment | [`cls-36-legacy-handover-overpayment.puml`](./cls-36-legacy-handover-overpayment.puml) | R4 mục 3.1 |
| `130` | [SEQ 01] Register & Email Verification | [`seq-01-register-verify-email.puml`](./seq-01-register-verify-email.puml) | R4 mục 3.2 · R5 |
| `131` | [SEQ 02] Login, Refresh & Logout | [`seq-02-login-refresh-logout.puml`](./seq-02-login-refresh-logout.puml) | R4 mục 3.2 · R5 |
| `132` | [SEQ 03] Forgot & Reset Password | [`seq-03-forgot-reset-password.puml`](./seq-03-forgot-reset-password.puml) | R4 mục 3.2 · R5 |
| `133` | [SEQ 04] Didit eKYC Verification | [`seq-04-ekyc-didit.puml`](./seq-04-ekyc-didit.puml) | R4 mục 3.2 · R5 |
| `134` | [SEQ 05] Admin Store Approval & Rejection | [`seq-05-admin-store-approval.puml`](./seq-05-admin-store-approval.puml) | R4 mục 3.2 · R5 |
| `135` | [SEQ 06] Admin RBAC & Account Lock | [`seq-06-admin-rbac-lock.puml`](./seq-06-admin-rbac-lock.puml) | R4 mục 3.2 · R5 |
| `136` | [SEQ 07] System Staff Device Allocation | [`seq-07-allocate-devices.puml`](./seq-07-allocate-devices.puml) | R4 mục 3.2 · R5 |
| `137` | [SEQ 08] Button Pairing & Configuration | [`seq-08-pairing-config.puml`](./seq-08-pairing-config.puml) | R4 mục 3.2 · R5 |
| `138` | [SEQ 09] IoT Button Order Placement | [`seq-09-iot-order.puml`](./seq-09-iot-order.puml) | R4 mục 3.2 · R5 |
| `139` | [SEQ 10] Website Storefront Checkout | [`seq-10-storefront-order.puml`](./seq-10-storefront-order.puml) | R4 mục 3.2 · R5 |
| `140` | [SEQ 11] PayOS Order Payment & Webhook | [`seq-11-payos-order-payment.puml`](./seq-11-payos-order-payment.puml) | R4 mục 3.2 · R5 |
| `141` | [SEQ 12] Order Cancel & Payment Switch | [`seq-12-cancel-or-change-payment.puml`](./seq-12-cancel-or-change-payment.puml) | R4 mục 3.2 · R5 |
| `142` | [SEQ 13] Order Fulfillment, Delivery & POD | [`seq-13-owner-process-deliver-pod.puml`](./seq-13-owner-process-deliver-pod.puml) | R4 mục 3.2 · R5 |
| `143` | [SEQ 14] Button Rental & PayOS Payment | [`seq-14-rental-register-payos.puml`](./seq-14-rental-register-payos.puml) | R4 mục 3.2 · R5 |
| `144` | [SEQ 15] In-Store Cash Voucher Collection | [`seq-15-store-cash-collection.puml`](./seq-15-store-cash-collection.puml) | R4 mục 3.2 · R5 |
| `145` | [SEQ 16] Admin Rental Assignment & Handover | [`seq-16-admin-assign-handover.puml`](./seq-16-admin-assign-handover.puml) | R4 mục 3.2 · R5 |
| `146` | [SEQ 17] Rental Contract Extension | [`seq-17-rental-extension.puml`](./seq-17-rental-extension.puml) | R4 mục 3.2 · R5 |
| `147` | [SEQ 18] Button Return, Inspection & Deposit Refund | [`seq-18-return-inspect-refund.puml`](./seq-18-return-inspect-refund.puml) | R4 mục 3.2 · R5 |
| `148` | [SEQ 19] Hardware Warranty Intake & Swap | [`seq-19-warranty-tickets.puml`](./seq-19-warranty-tickets.puml) | R4 mục 3.2 · R5 |
| `149` | [SEQ 20] Store Subscription Purchase & Renewal | [`seq-20-store-subscription.puml`](./seq-20-store-subscription.puml) | R4 mục 3.2 · R5 |
| `150` | [SEQ 21] Customer Bank Penny Verification | [`seq-21-customer-bank-penny-verify.puml`](./seq-21-customer-bank-penny-verify.puml) | R4 mục 3.2 · R5 |
| `151` | [SEQ 22] Store Bank Verification | [`seq-22-store-bank-verify.puml`](./seq-22-store-bank-verify.puml) | R4 mục 3.2 · R5 |
| `152` | [SEQ 23] Store Wallet Withdrawal Request | [`seq-23-store-request-withdrawal.puml`](./seq-23-store-request-withdrawal.puml) | R4 mục 3.2 · R5 |
| `153` | [SEQ 24] Admin Store Payout & Reconciliation | [`seq-24-admin-payout-reconcile.puml`](./seq-24-admin-payout-reconcile.puml) | R4 mục 3.2 · R5 |
| `154` | [SEQ 25] Order Refund Payout & Reconciliation | [`seq-25-order-payment-refund-payout-sync.puml`](./seq-25-order-payment-refund-payout-sync.puml) | R4 mục 3.2 · R5 |
| `155` | [SEQ 26] Store Delivery Shift & COD Handover | [`seq-26-driver-shift-cod-handover.puml`](./seq-26-driver-shift-cod-handover.puml) | R4 mục 3.2 · R5 |
| `156` | [SEQ 27] Store Catalog, Discount & Inventory | [`seq-27-store-catalog-discount-inventory.puml`](./seq-27-store-catalog-discount-inventory.puml) | R4 mục 3.2 · R5 |
| `157` | [SEQ 28] Customer Address & 5km Quote | [`seq-28-customer-address-5km-quote.puml`](./seq-28-customer-address-5km-quote.puml) | R4 mục 3.2 · R5 |
| `158` | [SEQ 29] Multi-Role Analytics & Redis Cache | [`seq-29-analytics-dashboard-cache.puml`](./seq-29-analytics-dashboard-cache.puml) | R4 mục 3.2 · R5 |
| `159` | [SEQ 30] Web BLE Claim & Wi-Fi Setup | [`seq-30-ble-claim-wifi-setup.puml`](./seq-30-ble-claim-wifi-setup.puml) | R4 mục 3.2 · R5 |
| `160` | [SEQ 31] Telemetry, WS & FCM Notifications | [`seq-31-iot-telemetry-notifications.puml`](./seq-31-iot-telemetry-notifications.puml) | R4 mục 3.2 · R5 |
| `161` | [SEQ 32] Worker Failover & Auth Rate Limit | [`seq-32-worker-failover-ratelimit.puml`](./seq-32-worker-failover-ratelimit.puml) | R4 mục 3.2 · R5 |
| `162` | [SEQ 33] Phone OTP, Google & Avatar/Logo | [`seq-33-phone-google-auth-media.puml`](./seq-33-phone-google-auth-media.puml) | R4 mục 3.2 · R5 |
| `163` | [SEQ 34] Quick Reorder & Lifecycle Workers | [`seq-34-quick-reorder-and-workers.puml`](./seq-34-quick-reorder-and-workers.puml) | R4 mục 3.2 · R5 |
| `164` | [SEQ 35] Device Templates, Transfer & Reset | [`seq-35-device-template-deploy-reset.puml`](./seq-35-device-template-deploy-reset.puml) | R4 mục 3.2 · R5 |
| `165` | [SEQ 36] Legacy Handover & Overpayment | [`seq-36-legacy-handover-overpayment.puml`](./seq-36-legacy-handover-overpayment.puml) | R4 mục 3.2 · R5 |
| `166` | [PKG] System Package Diagram (Full Stack & IoT) | [`pkg-01-system-packages.puml`](./pkg-01-system-packages.puml) | R4 mục 1.1 / Kiến trúc |
