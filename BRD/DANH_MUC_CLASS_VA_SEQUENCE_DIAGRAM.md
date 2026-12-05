# Danh mục Class Diagram & Sequence Diagram (7 Class Diagram ↔ 26 Sequence Diagram)

> Quy ước tái sử dụng **1 Class Diagram cho cả nhóm (`CLS Gx`)**:
> - **`CLS 00`** mô tả Core Domain Model tổng thể.
> - Mỗi nhóm **`G1`–`G6`** có **1 Class Diagram gọn (6–8 class cốt lõi)** dùng chung cho toàn bộ các **Sequence Diagram (`SEQ Gx-01`, `SEQ Gx-02`, ...)** trong nhóm đó.

---

## Nhóm 0 — Tổng quan
| Mã | Tab Draw.io | File PlantUML | Mô tả |
|---|---|---|---|
| `CLS 00` | `[CLS 00] Core Domain Model` | [cls-00-core-domain.puml](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-00-core-domain.puml) | Mô hình Domain tổng thể Smart Order Button |

## Nhóm 1 (`G1`) — Xác thực & Tài khoản
* **Class Diagram dùng chung**: `[CLS G1] Auth & Account` ([cls-g1-auth-account.puml](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-g1-auth-account.puml))
* **Các Sequence Diagram thuộc nhóm**:
  * `[SEQ G1-01]` ([seq-01](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-01-register-verify-email.puml)): Đăng ký & xác minh Email OTP
  * `[SEQ G1-02]` ([seq-02](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-02-login-refresh-logout.puml)): Đăng nhập, Refresh Rotation & Đăng xuất
  * `[SEQ G1-03]` ([seq-03](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-03-forgot-reset-password.puml)): Quên mật khẩu & Đặt lại mật khẩu
  * `[SEQ G1-04]` ([seq-06](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-06-admin-rbac-lock.puml)): Admin phân quyền RBAC & khóa tài khoản
  * `[SEQ G1-05]` ([seq-33](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-33-phone-google-auth-media.puml)): Đăng nhập Google OAuth & Upload Avatar/Logo

## Nhóm 2 (`G2`) — Cửa hàng, Sản phẩm & Địa chỉ
* **Class Diagram dùng chung**: `[CLS G2] Store, Catalog & Address` ([cls-g2-store-catalog-address.puml](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-g2-store-catalog-address.puml))
* **Các Sequence Diagram thuộc nhóm**:
  * `[SEQ G2-01]` ([seq-20](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-20-store-subscription.puml)): Mua / gia hạn gói dịch vụ cửa hàng
  * `[SEQ G2-02]` ([seq-27](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-27-store-catalog-discount-inventory.puml)): Danh mục sản phẩm, giảm giá & tồn kho
  * `[SEQ G2-03]` ([seq-28](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-28-customer-address-5km-quote.puml)): Địa chỉ giao hàng & tính phí ≤ 5km

## Nhóm 3 (`G3`) — Thiết bị IoT, BLE & Telemetry
* **Class Diagram dùng chung**: `[CLS G3] IoT Devices, BLE & Telemetry` ([cls-g3-iot-devices-telemetry.puml](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-g3-iot-devices-telemetry.puml))
* **Các Sequence Diagram thuộc nhóm**:
  * `[SEQ G3-01]` ([seq-07](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-07-allocate-devices.puml)): System Staff cấp phát nút bấm về cửa hàng
  * `[SEQ G3-02]` ([seq-08](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-08-pairing-config.puml)): Ghép nối nút bấm & cấu hình sản phẩm
  * `[SEQ G3-03]` ([seq-30](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-30-ble-claim-wifi-setup.puml)): Kết nối Web BLE, cấu hình Wi-Fi & gắn sản phẩm
  * `[SEQ G3-04]` ([seq-31](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-31-iot-telemetry-notifications.puml)): Telemetry pin/trạng thái & thông báo cảnh báo

## Nhóm 4 (`G4`) — Đặt hàng, Thanh toán & Giao hàng
* **Class Diagram dùng chung**: `[CLS G4] Orders, PayOS & Delivery` ([cls-g4-orders-payment-delivery.puml](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-g4-orders-payment-delivery.puml))
* **Các Sequence Diagram thuộc nhóm**:
  * `[SEQ G4-01]` ([seq-09](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-09-iot-order.puml)): Đặt hàng 1 chạm qua nút bấm IoT
  * `[SEQ G4-02]` ([seq-10](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-10-storefront-order.puml)): Đặt hàng trên Website Storefront
  * `[SEQ G4-03]` ([seq-11](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-11-payos-order-payment.puml)): Thanh toán đơn hàng qua PayOS & Webhook
  * `[SEQ G4-04]` ([seq-12](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-12-cancel-or-change-payment.puml)): Hủy đơn & đổi phương thức thanh toán
  * `[SEQ G4-05]` ([seq-13](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-13-owner-process-deliver-pod.puml)): Xử lý đơn, giao hàng & ảnh POD
  * `[SEQ G4-06]` ([seq-25](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-25-order-payment-refund-payout-sync.puml)): Chi trả & đối soát hoàn tiền đơn hàng
  * `[SEQ G4-07]` ([seq-26](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-26-driver-shift-cod-handover.puml)): Ca giao hàng & bàn giao COD

## Nhóm 5 (`G5`) — Thuê nút & Hoàn cọc
* **Class Diagram dùng chung**: `[CLS G5] Button Rental & Cash Refund` ([cls-g5-rentals-return-refund.puml](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-g5-rentals-return-refund.puml))
* **Các Sequence Diagram thuộc nhóm**:
  * `[SEQ G5-01]` ([seq-14](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-14-rental-register-payos.puml)): Thuê nút tại cửa hàng & trừ ví `StoreWallet` *(đã bỏ PayOS)*
  * `[SEQ G5-02]` ([seq-15](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-15-store-cash-collection.puml)): Thu tiền mặt tại quầy cấn trừ `StoreWallet`
  * `[SEQ G5-03]` ([seq-16](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-16-admin-assign-handover.puml)): `System Staff` phân công & bàn giao nút thuê
  * `[SEQ G5-04]` ([seq-18](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-18-return-inspect-refund.puml)): Trả nút, kiểm định & hoàn cọc tiền mặt *(đã bỏ PayOS Payout API)*

## Nhóm 6 (`G6`) — Ví Cửa hàng & Rút tiền
* **Class Diagram dùng chung**: `[CLS G6] Store Wallet & Payout` ([cls-g6-store-wallet-payout.puml](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-g6-store-wallet-payout.puml))
* **Các Sequence Diagram thuộc nhóm**:
  * `[SEQ G6-01]` ([seq-23](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-23-store-request-withdrawal.puml)): Cửa hàng tạo yêu cầu rút tiền ví
  * `[SEQ G6-02]` ([seq-24](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-24-admin-payout-reconcile.puml)): Admin duyệt chi PayOS Payout & đối soát
  * `[SEQ G6-03]` ([seq-38](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-38-store-wallet-topup-and-cod-commission.puml)): Nạp tiền ví `StoreWallet` qua PayOS & giới hạn nợ COD `-100k`
