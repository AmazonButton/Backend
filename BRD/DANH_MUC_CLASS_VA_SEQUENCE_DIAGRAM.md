# Danh mục Class Diagram & Sequence Diagram (6 Nhóm Nghiệp vụ)

> Bộ sơ đồ hiện có **cả 2 cấp độ** (không xoá/đè bản cũ):
> 1. **6 Class Diagram Tổng quan Nhóm (`[CLS G1]`–`[CLS G6]`)**: Vẽ trắng đen chuẩn UML 3 ngăn (`swimlane` + `stackLayout`), tổng hợp đầy đủ các class/thuộc tính/phương thức/quan hệ từ bộ 26 CLS chi tiết.
> 2. **26 Class Diagram Chi tiết (`[CLS 00]` + `[CLS G1-01]`..`[CLS G6-02]`)** đi cặp 1-1 với **26 Sequence Diagram (`[SEQ G1-01]`..`[SEQ G6-03]`)**.

---

## Tổng quan 6 Class Diagram Theo Nhóm (`CLS G1`–`CLS G6`)
| Mã nhóm | Tab Draw.io | File PlantUML | Dùng chung cho các SEQ |
|---|---|---|---|
| `CLS G1` | `[CLS G1] Group Overview — Auth & Account` | [cls-g1-auth-account.puml](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-g1-auth-account.puml) | `SEQ G1-01`..`G1-05` |
| `CLS G2` | `[CLS G2] Group Overview — Store, Catalog & Address` | [cls-g2-store-catalog-address.puml](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-g2-store-catalog-address.puml) | `SEQ G2-01`..`G2-03` |
| `CLS G3` | `[CLS G3] Group Overview — IoT Devices, BLE & Telemetry` | [cls-g3-iot-devices-telemetry.puml](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-g3-iot-devices-telemetry.puml) | `SEQ G3-01`..`G3-04` |
| `CLS G4` | `[CLS G4] Group Overview — Orders, PayOS & Delivery` | [cls-g4-orders-payment-delivery.puml](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-g4-orders-payment-delivery.puml) | `SEQ G4-01`..`G4-07` |
| `CLS G5` | `[CLS G5] Group Overview — Button Rental & Cash Refund` | [cls-g5-rentals-return-refund.puml](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-g5-rentals-return-refund.puml) | `SEQ G5-01`..`G5-04` |
| `CLS G6` | `[CLS G6] Group Overview — Store Wallet & Payout` | [cls-g6-store-wallet-payout.puml](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-g6-store-wallet-payout.puml) | `SEQ G6-01`..`G6-03` |

---

## Nhóm 0 — Tổng quan (`1 CLS`)
| Mã mới | Mã cũ | Tab Draw.io | File PlantUML | Mô tả |
|---|---|---|---|---|
| `CLS 00` | `CLS 00` | `[CLS 00] Core Domain Model` | [cls-00-core-domain.puml](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-00-core-domain.puml) | Mô hình Domain tổng thể Smart Order Button |

## Nhóm 1 (`G1`) — Xác thực & Tài khoản
| Mã cặp | Mã cũ | Class Diagram chi tiết | Sequence Diagram | Mô tả |
|---|---|---|---|---|
| `G1-01` | `01` | `[CLS G1-01]` ([cls-01](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-01-register-verify-email.puml)) | `[SEQ G1-01]` ([seq-01](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-01-register-verify-email.puml)) | Đăng ký & xác minh Email OTP |
| `G1-02` | `02` | `[CLS G1-02]` ([cls-02](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-02-login-refresh-logout.puml)) | `[SEQ G1-02]` ([seq-02](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-02-login-refresh-logout.puml)) | Đăng nhập, Refresh Rotation & Đăng xuất |
| `G1-03` | `03` | `[CLS G1-03]` ([cls-03](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-03-forgot-reset-password.puml)) | `[SEQ G1-03]` ([seq-03](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-03-forgot-reset-password.puml)) | Quên mật khẩu & Đặt lại mật khẩu |
| `G1-04` | `06` | `[CLS G1-04]` ([cls-06](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-06-admin-rbac-lock.puml)) | `[SEQ G1-04]` ([seq-06](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-06-admin-rbac-lock.puml)) | Admin phân quyền RBAC & khóa tài khoản |
| `G1-05` | `33` | `[CLS G1-05]` ([cls-33](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-33-phone-google-auth-media.puml)) | `[SEQ G1-05]` ([seq-33](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-33-phone-google-auth-media.puml)) | Đăng nhập Google OAuth & Upload Avatar/Logo |

## Nhóm 2 (`G2`) — Cửa hàng, Sản phẩm & Địa chỉ
| Mã cặp | Mã cũ | Class Diagram chi tiết | Sequence Diagram | Mô tả |
|---|---|---|---|---|
| `G2-01` | `20` | `[CLS G2-01]` ([cls-20](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-20-store-subscription.puml)) | `[SEQ G2-01]` ([seq-20](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-20-store-subscription.puml)) | Mua / gia hạn gói dịch vụ cửa hàng |
| `G2-02` | `27` | `[CLS G2-02]` ([cls-27](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-27-store-catalog-discount-inventory.puml)) | `[SEQ G2-02]` ([seq-27](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-27-store-catalog-discount-inventory.puml)) | Danh mục sản phẩm, giảm giá & tồn kho |
| `G2-03` | `28` | `[CLS G2-03]` ([cls-28](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-28-customer-address-5km-quote.puml)) | `[SEQ G2-03]` ([seq-28](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-28-customer-address-5km-quote.puml)) | Địa chỉ giao hàng & tính phí ≤ 5km |

## Nhóm 3 (`G3`) — Thiết bị IoT, BLE & Telemetry
| Mã cặp | Mã cũ | Class Diagram chi tiết | Sequence Diagram | Mô tả |
|---|---|---|---|---|
| `G3-01` | `07` | `[CLS G3-01]` ([cls-07](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-07-allocate-devices.puml)) | `[SEQ G3-01]` ([seq-07](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-07-allocate-devices.puml)) | System Staff cấp phát nút bấm về cửa hàng |
| `G3-02` | `08` | `[CLS G3-02]` ([cls-08](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-08-pairing-config.puml)) | `[SEQ G3-02]` ([seq-08](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-08-pairing-config.puml)) | Ghép nối nút bấm & cấu hình sản phẩm |
| `G3-03` | `30` | `[CLS G3-03]` ([cls-30](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-30-ble-claim-wifi-setup.puml)) | `[SEQ G3-03]` ([seq-30](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-30-ble-claim-wifi-setup.puml)) | Kết nối Web BLE, cấu hình Wi-Fi & gắn sản phẩm |
| `G3-04` | `31` | `[CLS G3-04]` ([cls-31](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-31-iot-telemetry-notifications.puml)) | `[SEQ G3-04]` ([seq-31](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-31-iot-telemetry-notifications.puml)) | Telemetry pin/trạng thái & thông báo cảnh báo |

## Nhóm 4 (`G4`) — Đặt hàng, Thanh toán & Giao hàng
| Mã cặp | Mã cũ | Class Diagram chi tiết | Sequence Diagram | Mô tả |
|---|---|---|---|---|
| `G4-01` | `09` | `[CLS G4-01]` ([cls-09](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-09-iot-order.puml)) | `[SEQ G4-01]` ([seq-09](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-09-iot-order.puml)) | Đặt hàng 1 chạm qua nút bấm IoT |
| `G4-02` | `10` | `[CLS G4-02]` ([cls-10](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-10-storefront-order.puml)) | `[SEQ G4-02]` ([seq-10](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-10-storefront-order.puml)) | Đặt hàng trên Website Storefront |
| `G4-03` | `11` | `[CLS G4-03]` ([cls-11](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-11-payos-order-payment.puml)) | `[SEQ G4-03]` ([seq-11](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-11-payos-order-payment.puml)) | Thanh toán đơn hàng qua PayOS & Webhook |
| `G4-04` | `12` | `[CLS G4-04]` ([cls-12](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-12-cancel-or-change-payment.puml)) | `[SEQ G4-04]` ([seq-12](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-12-cancel-or-change-payment.puml)) | Hủy đơn & đổi phương thức thanh toán |
| `G4-05` | `13` | `[CLS G4-05]` ([cls-13](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-13-owner-process-deliver-pod.puml)) | `[SEQ G4-05]` ([seq-13](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-13-owner-process-deliver-pod.puml)) | Xử lý đơn, giao hàng & ảnh POD |
| `G4-06` | `25` | `[CLS G4-06]` ([cls-25](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-25-order-payment-refund-payout-sync.puml)) | `[SEQ G4-06]` ([seq-25](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-25-order-payment-refund-payout-sync.puml)) | Chi trả & đối soát hoàn tiền đơn hàng |
| `G4-07` | `26` | `[CLS G4-07]` ([cls-26](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-26-driver-shift-cod-handover.puml)) | `[SEQ G4-07]` ([seq-26](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-26-driver-shift-cod-handover.puml)) | Ca giao hàng & bàn giao COD |

## Nhóm 5 (`G5`) — Thuê nút & Hoàn cọc
| Mã cặp | Mã cũ | Class Diagram chi tiết | Sequence Diagram | Mô tả |
|---|---|---|---|---|
| `G5-01` | `14` | `[CLS G5-01]` ([cls-14](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-14-rental-register-payos.puml)) | `[SEQ G5-01]` ([seq-14](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-14-rental-register-payos.puml)) | Thuê nút tại cửa hàng & trừ ví `StoreWallet` *(đã bỏ PayOS)* |
| `G5-02` | `15` | `[CLS G5-02]` ([cls-15](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-15-store-cash-collection.puml)) | `[SEQ G5-02]` ([seq-15](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-15-store-cash-collection.puml)) | Thu tiền mặt tại quầy cấn trừ `StoreWallet` |
| `G5-03` | `16` | `[CLS G5-03]` ([cls-16](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-16-admin-assign-handover.puml)) | `[SEQ G5-03]` ([seq-16](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-16-admin-assign-handover.puml)) | `System Staff` phân công & bàn giao nút thuê |
| `G5-04` | `18` | `[CLS G5-04]` ([cls-18](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-18-return-inspect-refund.puml)) | `[SEQ G5-04]` ([seq-18](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-18-return-inspect-refund.puml)) | Trả nút, kiểm định & hoàn cọc tiền mặt *(đã bỏ PayOS Payout API)* |

## Nhóm 6 (`G6`) — Ví Cửa hàng & Rút tiền
| Mã cặp | Mã cũ | Class Diagram chi tiết | Sequence Diagram | Mô tả |
|---|---|---|---|---|
| `G6-01` | `23` | `[CLS G6-01]` ([cls-23](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-23-store-request-withdrawal.puml)) | `[SEQ G6-01]` ([seq-23](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-23-store-request-withdrawal.puml)) | Cửa hàng tạo yêu cầu rút tiền ví |
| `G6-02` | `24` | `[CLS G6-02]` ([cls-24](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/cls-24-admin-payout-reconcile.puml)) | `[SEQ G6-02]` ([seq-24](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-24-admin-payout-reconcile.puml)) | Admin duyệt chi PayOS Payout & đối soát |
| `G6-03` | `38` | *Xem `CLS G6`* | `[SEQ G6-03]` ([seq-38](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/seq-38-store-wallet-topup-and-cod-commission.puml)) | Nạp tiền ví `StoreWallet` qua PayOS & giới hạn nợ COD `-100k` |
