# Đặc tả Sơ đồ Gói Hệ thống (`[PKG] System Package Diagram`) — Mã nguồn Thực tế

Tài liệu này mô tả chi tiết sơ đồ **UML Package Diagram (`[PKG] System Package Diagram (Full Stack & IoT)`)** tại **Tab `#165`** của [`ERD_Level_3_Editable.drawio`](file:///f:/Learning/SEM9-FPTu/backend/BRD/ERD_Level_3_Editable.drawio) và file PlantUML [`docs/diagrams/pkg-01-system-packages.puml`](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/pkg-01-system-packages.puml), khớp **100% cấu trúc thư mục mã nguồn thật** của 4 phân hệ dự án **Smart Order Button**.

---

## 1. Cấu trúc Gói (Packages) theo 4 Phân hệ Mã nguồn Thực tế

| Phân hệ (Root Package) | Thư mục gốc | Gói con phân tầng & Nghiệp vụ | Thành phần / File tiêu biểu trong code |
| :--- | :--- | :--- | :--- |
| **Backend (`NestJS 10 · TypeScript · Prisma 5`)** | [`backend/src/`](file:///f:/Learning/SEM9-FPTu/backend/src) | `config & security`, `controller`, `service & workers`, `repository`, `prisma / domain`, `common`, `dto`, `mapper`, `integrations / client`, `websocket`, và **`Business Modules (34 Modules)`** | `main.ts`, `JwtAuthGuard`, `RolesGuard`, `HmacAuthGuard`, `AuthRateLimitGuard`, `IdempotencyInterceptor`, `DashboardCacheService`, `QueueService`, `OrdersLifecycleWorker`, `RentalExpiryCronService`, `PaymentRefundWorkerService`, `StoreWithdrawalPayoutWorkerService`, `PayOSPayoutService`, `DiditClientService`, `EventsGateway`, `schema.prisma` (`73` models) |
| **Web Application (`React 18 · TypeScript · Vite 6`)** | [`Frontend/src/`](file:///f:/Learning/SEM9-FPTu/Frontend/src) | `main.tsx`, `App.tsx & layouts`, `config / vite-env`, `content & data`, **`pages`** (`auth`, `customer`, `store`, `system-staff`, `admin`, `operations`, `profile`, `public`), **`shared`** (`services`, `components`, `context`, `hooks`, `utils`, `types`, `styles`, `push`) | `App.tsx` (47 routes), `Navbar`, `Sidebar`, `api.ts`, `socket.ts`, `device-connection.ts` (Web BLE), `goong-maps.ts`, `WhiteDeviceAirPodsModal.tsx`, `AuthContext.tsx`, `useOrderSync.ts`, `authority.ts`, `firebase-messaging-worker.ts` |
| **IoT Firmware (`ESP32-S3-WROOM-1 · C++ / PlatformIO`)** | [`Hardware/src/`](file:///f:/Learning/SEM9-FPTu/Hardware/src) | `main.cpp & core`, `button`, `ble`, `wifi`, `security`, `api`, `power`, `hmi`, `led`, `buzzer`, `display`, `include/config.h`, `test_bench` | `StateMachine.cpp`, `ButtonManager.cpp`, `BLEProvisioning.cpp`, `WiFiManager.cpp`, `DeviceAuth.cpp`, `ApiClient.cpp`, `PowerManager.cpp`, `MAX17048.cpp`, `HmiManager.cpp`, `LedManager.cpp`, `BuzzerManager.cpp`, `TftDisplayManager.cpp`, `config.h`, `test_bench/run_test.js` |
| **Edge Traffic Gateway (`Cloudflare Worker`)** | [`backend/cloudflare-worker/`](file:///f:/Learning/SEM9-FPTu/backend/cloudflare-worker/worker.js) | `worker.js (fetch & scheduled)`, `cors & edge_cache`, `weighted_router (ALG-03)`, `failover & keep_alive` | Xử lý OPTIONS preflight, cache công khai 60s, định tuyến `50% Render N1 / 35% Render N2 / 15% AWS EC2 N3`, cố định `Node-3` cho Payout IP tĩnh, cooldown `30s` & failover 3 chiều |

---

## 2. Quy tắc Phụ thuộc Giữa các Gói (`Package Dependencies`)

1. **Phụ thuộc một chiều không vòng lặp (`Backend`)**: `config & security ─«configure»→ controller ─«use»→ service & workers ─«use»→ repository ─«use»→ prisma / domain ─«import»→ common`. Không có controller nào gọi thẳng `PrismaService` hay bỏ qua tầng `service`.
2. **Cách ly tích hợp ngoài (`integrations / client`)**: `service` chỉ gọi thông qua adapter/service tích hợp tới `PayOS`, `Didit eKYC v3`, `Goong Maps`, `Firebase Auth/FCM` và `Cloudinary / S3`.
3. **Phụ thuộc một chiều (`Frontend`)**: `main.tsx ─«import»→ App.tsx & layouts ─«import»→ pages ─«import»→ shared`, mọi giao tiếp mạng đi qua `shared/services` (`«HTTPS»` qua Cloudflare Worker, `«WSS»` trực tiếp tới `EventsGateway` tại Node-1, và `«BLE GATT»` trực tiếp tới ESP32-S3 `0000FFF0..FFF4`).
4. **Phụ thuộc điều khiển phần cứng (`Hardware`)**: `main.cpp & core` điều phối 9 gói driver (`button`, `ble`, `wifi`, `security`, `api`, `power`, `hmi/led/buzzer/display`) trên nền hằng số phần cứng trong `include/config.h`.
