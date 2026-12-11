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
- `device:deleted`
- `device:product_changed`
- `device:configured`
- `DEVICE_PROVISIONED`
- `DEVICE_FACTORY_RESET`
- `DEVICE_HEARTBEAT`
- `BUTTON_PRESSING`
- `DEVICE_FAULT_ALERT`

### B. Orders / Keypad Events
- `ORDER_CREATED`
- `KEYPAD_ORDER`
- `ORDER_CONFIRMED`
- `ORDER_STATUS_CHANGED`
- `ORDER_DELIVERED`
- `ORDER_DELIVERY_FAILED`
- `ORDER_CANCELLED`
- `ORDER_CREATION_FAILED`
- `ORDER_PAYMENT_CONFIRMED`
- `ORDER_REFUND_REQUIRED`
- `ORDER_REFUNDED`

### C. Rentals / Warranty / Wallet Events
- `RENTAL_CREATED`
- `RENTAL_PAID`
- `RENTAL_ACTIVATED`
- `RENTAL_CANCELLED`
- `RENTAL_REFUNDED`
- `RENTAL_EXPIRED`
- `RENTAL_EXPIRING_SOON`
- `RENTAL_OVERDUE`
- `WARRANTY_TICKET_CREATED`
- `WARRANTY_TICKET_UPDATED`
- `WITHDRAWAL_REQUESTED`
- `WALLET_UPDATED`
