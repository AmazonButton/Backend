# SmartOrderButton — IoT Hardware Sync & WebSocket Event Contract

Tài liệu chuẩn hóa hợp đồng API & WebSocket phía Backend (`src/iot`, `src/common/guards/hmac-auth.guard.ts`, `src/websocket/events.gateway.ts`) để đồng bộ ổn định với **Firmware ESP32-S3 (`TanTai.ino` / `sketch_sep3a.ino`)**, **Web FE (`Frontend`)** và **Mobile App (`Mobile-2`)**.

---

## 1. Xác thực HMAC-SHA256 (`HmacAuthGuard`)

- **Headers bắt buộc**: `x-device-id`, `x-timestamp` (ms hoặc giây, lệch tối đa `300s`), `x-nonce` (chống replay qua bảng nonce TTL), `x-signature`.
- **Chuỗi ký (`bodyString`)**:
  - Đối với `GET` / `HEAD` (như `GET /api/v1/iot/config`): ưu tiên xác thực với chuỗi rỗng `""`, đồng thời fallback kiểm tra `"{}"` để tương thích ngược với firmware cũ.
  - Đối với `POST` / `PATCH` có body JSON (`POST /api/v1/iot/events`, `PATCH /api/v1/iot/config`, `POST /api/v1/iot/telemetry`): ký bằng `JSON.stringify(req.body)` (hoặc `"{}"` / `""` nếu body rỗng).

---

## 2. Endpoints Đồng Bộ Thiết Bị (`/api/v1/iot/*` & `/api/v1/devices/*`)

| Method & Path | Guard | Mục đích & Payload |
|---|---|---|
| `POST /api/v1/iot/bootstrap` | Public (Provisioning token/secret) | Alias của `/api/v1/devices/bootstrap` đăng ký / xác thực Kit khi kết nối Wi-Fi. |
| `GET /api/v1/iot/config` | `HmacAuthGuard` | Trả về `activeStoreId`, `cancelWindowSeconds` (`120`), `radiusMeters` (`5000`), tối đa **9 cửa hàng** trong bán kính 5 km × tối đa **9 sản phẩm/cửa hàng** (`inStock`, `isAvailable`, `stock`, `stockQuantity`), và `keymap[]` (`key`, `storeId`, `storeName`, `productId`, `qty`, `label`, `enabled`). |
| `PATCH /api/v1/iot/config` | `HmacAuthGuard` | Đồng bộ ngược từ nút lên DB khi người dùng đổi cửa hàng (`activeStoreId`) hoặc đổi món/số lượng (`keyCode`, `storeId`, `productId`, `quantity` hoặc `keymap[]`), invalidate cache `devices:` và bắn socket `device:configured`. |
| `POST /api/v1/iot/events` | `HmacAuthGuard` | Xử lý `KEYPAD_ORDER`, hybrid `SINGLE_PRESS` + `action: "KEY_<k>_QTY_<q>"`, `CANCEL` (cửa sổ `120s`), `FACTORY_RESET`, và `HEARTBEAT` (có thể gửi kèm `activeStoreId` để đồng bộ ngược & bắn `device:configured`). |
| `POST /api/v1/iot/telemetry` | `HmacAuthGuard` | Cập nhật định kỳ `% Pin`, `voltage`, `RSSI`, `ipAddress`, `firmwareVersion` và cảnh báo pin yếu (`< 20%`). |
| `PUT /api/v1/devices/:id/keymap` | `JwtAuthGuard` + `RolesGuard` | Cấu hình tối đa 9 phím đa cửa hàng từ Web/Mobile (`UpdateDeviceKeymapDto`). |

---

## 3. Danh sách cố định WebSocket Events (`EventsGateway`)

> **Quy tắc bất biến**: Không đổi tên các event dưới đây nhằm giữ đồng bộ realtime cho `useDashboardRefresh.ts` (Web FE) và `socket_service.dart` (Mobile).

### A. Devices / IoT Events
- `devices:allocated`
- `device:created`
- `device:deleted`
- `device:product_changed`
- `device:configured`
- `device:status_changed`
- `device:template_updated`
- `DEVICE_PROVISIONED`
- `DEVICE_FACTORY_RESET`
- `DEVICE_HEARTBEAT`
- `DEVICE_TELEMETRY`
- `BUTTON_PRESSING`
- `DEVICE_FAULT_ALERT`

### B. Orders / Keypad / Delivery Events
- `ORDER_CREATED`
- `KEYPAD_ORDER`
- `ORDER_CONFIRMED`
- `ORDER_CLAIMED`
- `ORDER_STATUS_CHANGED`
- `ORDER_READY_FOR_DELIVERY`
- `ORDER_DELIVERED`
- `ORDER_DELIVERY_FAILED`
- `ORDER_CANCELLED`
- `ORDER_CREATION_FAILED`
- `ORDER_PAYMENT_CONFIRMED`
- `ORDER_PAYMENT_METHOD_CHANGED`
- `ORDER_PAYMENT_CHANGED`
- `ORDER_REFUND_REQUIRED`
- `ORDER_REFUND_UPDATED`
- `ORDER_REFUNDED`

### C. Rentals / Warranty / Wallet / Store / Catalog / Drivers / Account Events
- `RENTAL_CREATED`
- `RENTAL_CASH_VISIT_CREATED`
- `RENTAL_CASH_VOUCHER_ISSUED`
- `RENTAL_CASH_COLLECTED`
- `RENTAL_PAID`
- `RENTAL_PAYMENT_CONFIRMED`
- `RENTAL_ACTIVATED`
- `RENTAL_HANDOVER_COMPLETED`
- `RENTAL_EXTENDED`
- `RENTAL_UPDATED`
- `RENTAL_TERMINATED`
- `RENTAL_RETURN_REQUESTED`
- `RENTAL_RETURN_CONFIRMED`
- `RENTAL_CANCELLED`
- `RENTAL_REFUND_UPDATED`
- `RENTAL_REFUNDED`
- `RENTAL_EXPIRED`
- `RENTAL_EXPIRING_SOON`
- `RENTAL_OVERDUE`
- `WARRANTY_TICKET_CREATED`
- `WARRANTY_TICKET_UPDATED`
- `WITHDRAWAL_REQUESTED`
- `WITHDRAWAL_UPDATED`
- `WALLET_UPDATED`
- `BILLING_OVERPAYMENT_RESOLVED`
- `STORE_REGISTERED`
- `STORE_UPDATED`
- `STORE_STATUS_CHANGED`
- `STORE_SUBSCRIPTION_UPDATED`
- `STORE_SUBSCRIPTION_EXPIRED`
- `STORE_BANK_ACCOUNT_UPDATED`
- `STORE_BANK_VERIFICATION_UPDATED`
- `STORE_STAFF_UPDATED`
- `STORE_CUSTOMER_UPDATED`
- `BANK_VERIFICATION_UPDATED`
- `CUSTOMER_BANK_ACCOUNT_UPDATED`
- `CUSTOMER_ADDRESS_UPDATED`
- `PROFILE_UPDATED`
- `USER_STATUS_CHANGED`
- `USER_ROLE_UPDATED`
- `PACKAGE_CATALOG_UPDATED`
- `CATALOG_UPDATED`
- `PRODUCT_CREATED` / `PRODUCT_UPDATED` / `PRODUCT_STOCK_CHANGED` / `PRODUCT_DELETED`
- `CATEGORY_CREATED` / `CATEGORY_UPDATED` / `CATEGORY_DELETED`
- `DISCOUNT_CREATED` / `DISCOUNT_UPDATED` / `DISCOUNT_DELETED`
- `DRIVER_DUTY_UPDATED`
- `DRIVER_SHIFT_UPDATED`
