# UML Component Diagram (`[COMP]`) — Report 4 (Mục 1.1)

- **Câu hỏi sơ đồ trả lời**: *Hệ thống Smart Order Button gồm những thành phần phần mềm chạy độc lập (runtime components), cơ sở dữ liệu, hàng đợi và hệ thống ngoài nào, mỗi thành phần cung cấp interface gì và giao tiếp với nhau qua giao thức đồng bộ hay bất đồng bộ ra sao?* — dành cho **Người thiết kế kiến trúc (Software Architect) và Lập trình viên**.
- **Vị trí sử dụng**: **Report 4 — Mục 1.1** (vẽ gốc).
- **Nguồn sơ đồ**:
  - Draw.io: [`BRD/ERD_Level_3_Editable.drawio`](file:///f:/Learning/SEM9-FPTu/backend/BRD/ERD_Level_3_Editable.drawio) — **Tab `#005`: `[COMP] System Component Diagram (R4)`** (`id="page_comp_01_system_components"`).
  - PlantUML: [`docs/diagrams/comp-01-system-components.puml`](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/comp-01-system-components.puml) (`!include style.iuml`).
- **Chú thích 1 câu dưới hình (Figure Caption)**:
  > *Các thành phần chạy độc lập của hệ thống Smart Order Button trong ranh giới hệ thống, các interface dạng lollipop mà từng thành phần cung cấp và giao thức đồng bộ/bất đồng bộ kết nối tới PostgreSQL, Redis/BullMQ cùng 6 hệ thống tích hợp ngoài.*

---

## 1. Bảng Đối chiếu Thành phần (Components) với Mã nguồn & Triển khai Thực tế

Mọi thành phần bên trong ranh giới `Smart Order Button` đều là một đơn vị chạy độc lập (runnable unit/store), **không** vẽ thư mục code hay class lẻ:

| Thành phần trên sơ đồ | Loại ký pháp UML 2.5.1 | Công nghệ | Trách nhiệm 1 dòng | Đối chiếu Repo / Cấu hình triển khai |
| :--- | :--- | :--- | :--- | :--- |
| **`Web client`** | `«component»` | `React 18, Vite 6` | Storefront mua sắm, cổng 4 vai trò & cấu hình nút qua Web Bluetooth | [`Frontend/src/App.tsx`](file:///f:/Learning/SEM9-FPTu/Frontend/src/App.tsx), `Frontend/vercel.json`, `Main/docker/Dockerfile.frontend` |
| **`Mobile app`** | `«component»` | `Flutter 3, Dart` | Không gian làm việc di động 4 vai trò, ghép nối BLE & nhận thông báo đẩy | [`Mobile/lib/main.dart`](file:///f:/Learning/SEM9-FPTu/Mobile/lib/main.dart), `Mobile/pubspec.yaml`, `Mobile/releases/SmartOrderButton-release.apk` |
| **`IoT button firmware`** | `«component»` | `ESP32-S3, C++ / FreeRTOS` | Đặt/hủy đơn 1 chạm, phát BLE GATT cấu hình Wi-Fi & ký HMAC-SHA256 | [`Hardware/src/main.cpp`](file:///f:/Learning/SEM9-FPTu/Hardware/src/main.cpp), `Hardware/platformio.ini` |
| **`Edge API gateway`** | `«component»` | `Cloudflare Worker` | Xử lý CORS, cache 60s, chia tải 50/35/15% & failover 3 chiều | [`backend/cloudflare-worker/worker.js`](file:///f:/Learning/SEM9-FPTu/backend/cloudflare-worker/worker.js), `wrangler.toml` |
| **`API & WebSocket service`** | `«component»` | `NestJS 10, Socket.IO 4.8` | Phục vụ REST `/api/v1/*`, kiểm soát RBAC/HMAC/Idempotency & phát sự kiện realtime | [`backend/src/main.ts`](file:///f:/Learning/SEM9-FPTu/backend/src/main.ts), `backend/src/websocket/events.gateway.ts` |
| **`Background & cron workers`** | `«component»` | `NestJS Schedule, BullMQ` | Tự động hết hạn đơn/thuê nút, tiêu thụ Outbox, chi hộ hoàn tiền/rút ví & gửi mail | `OrdersLifecycleWorker`, `RentalExpiryCronService`, `PaymentRefundWorkerService`, `StoreWithdrawalPayoutWorkerService`, `OutboxConsumerService` |
| **`Database`** | Hình trụ (`database`) | `PostgreSQL 16` | Lưu trữ 73 bảng nghiệp vụ, bảng `outbox_events`, `idempotency_keys` & sổ cái kiểm toán | [`backend/prisma/schema.prisma`](file:///f:/Learning/SEM9-FPTu/backend/prisma/schema.prisma), `Main/docker-compose.yml` |
| **`Cache & job queue`** | Hình trụ (`database`) | `Redis 7, BullMQ` | Cache-Aside dashboard (30s TTL), rate-limit, hàng đợi `mail-queue` & Pub/Sub thu hồi phiên | `DashboardCacheService`, `QueueService`, `EventsGateway` (`ws:auth:revoke`) |

---

## 2. Bảng Đặc tả Interface Cung cấp (Lollipop) & Phụ thuộc Giao thức (`Sync` / `Async`)

| Interface (Lollipop) | Thành phần Cung cấp | Thành phần Sử dụng (`..>`) | Nhãn Giao thức & Đồng bộ / Bất đồng bộ |
| :--- | :--- | :--- | :--- |
| **`Web BLE GATT` / `BLE 5.0 GATT`** | `IoT button firmware` | `Web client`<br>`Mobile app` | `Web Bluetooth (sync)`<br>`BLE 5.0 GATT (sync)` |
| **`Edge HTTPS API (/api/v1/*)`** | `Edge API gateway` | `Web client`<br>`IoT button firmware` | `HTTPS, JSON (sync)`<br>`HTTPS, HMAC-SHA256 (sync)` |
| **`REST API (/api/v1/*)`** | `API & WebSocket service` | `Edge API gateway`<br>`Mobile app` | `HTTPS proxy (sync)`<br>`HTTPS, JSON (sync)` |
| **`WebSocket (Socket.IO)`** | `API & WebSocket service` | `Web client` | `WSS, events (async)` |
| **`SQL`** | `Database (PostgreSQL 16)` | `API & WebSocket service`<br>`Background & cron workers` | `Prisma / TCP (sync)`<br>`Prisma, polls outbox & locks (async)` |
| **`Redis / BullMQ`** | `Cache & job queue (Redis 7)` | `API & WebSocket service`<br>`Background & cron workers` | `RESP over TLS, cache & enqueue (sync/async)`<br>`RESP over TLS, consumes mail-queue & pub/sub (async)` |
| **`PayOS API`** | `PayOS & VietQR` *(ngoài)* | `API & WebSocket service`<br>`Background & cron workers` | `HTTPS, payment link & webhook (sync/async)`<br>`HTTPS, static-IP payout (async)` |
| **`Didit v3 API`** | `Didit eKYC` *(ngoài)* | `API & WebSocket service` | `HTTPS, session & webhook (sync/async)` |
| **`OIDC & FCM`** | `Firebase & Google` *(ngoài)* | `API & WebSocket service` | `HTTPS, token verify & FCM push (sync/async)` |
| **`Maps & Matrix API`** | `Goong Maps` *(ngoài)* | `API & WebSocket service` | `HTTPS, geocoding & 5km matrix (sync)` |
| **`Media & S3 API`** | `Cloudinary & R2` *(ngoài)* | `API & WebSocket service` | `HTTPS, presigned upload (sync)` |
| **`HTTPS / SMTP`** | `Email Service` *(ngoài)* | `Background & cron workers` | `HTTPS / SMTP over TLS (async)` |

---

## 3. Kiểm tra Tính Nhất quán Chéo (Cross-Diagram Traceability)

1. **Nhất quán với Context Diagram (`[CTX]`, Report 1 & Report 3)**:
   - Khớp đầy đủ 4 nhóm người dùng (`Customer`, `Store Owner`, `System Staff`, `System Admin`) và các hệ thống ngoài (`PayOS`, `Didit`, `Firebase`, `Cloudinary`, cộng thêm `Goong Maps` & `Email Service` nhất quán với `[ARCH]` và `[DEP 01..02]`).
2. **Nhất quán với UML Deployment Diagrams (`[DEP 01]` & `[DEP 02]`, Report 4 mục 1.2)**:
   - Mỗi `«component»` và `database` trong `[COMP]` ánh xạ 1-1 sang đúng `artifact` / `database` chạy trên các node vật lý/container ở `[DEP 01]` (Vercel CDN, Cloudflare V8 Isolate, Render Node-1/Node-2, AWS EC2 Node-3, Neon/Supabase PostgreSQL 16, Redis Cloud) và `[DEP 02]` (`smart_order_frontend`, `smart_order_backend`, `smart_order_postgres`, `redis`).
3. **Nhất quán với Sequence Diagrams (`[SEQ 01..36]`, Report 4 mục 3.2)**:
   - Các lifeline kiến trúc trong `[SEQ 01..36]` (Web/Mobile UI, ESP32 Firmware, Cloudflare Worker, NestJS Controllers/Services/Workers, PostgreSQL, Redis, PayOS, Didit, Goong, Firebase, Cloudinary, Mail) đều thuộc đúng các component tương ứng trên sơ đồ này.

---

## 4. Checklist Tự Kiểm tra Trước khi Nộp (Đạt 100%)

- [x] **Ký pháp chuẩn UML 2.5.1**: Component có biểu tượng góc đặc trưng + ghi đủ 3 dòng *(Tên, Công nghệ, Trách nhiệm 1 dòng)*; Provided interface vẽ bằng lollipop (hình tròn nối nét liền); Dependency vẽ bằng mũi tên nét đứt ghi rõ giao thức + `(sync)`/`(async)`; CSDL & hàng đợi vẽ bằng hình trụ; ranh giới hệ thống tách bạch nội bộ và `«external system»`.
- [x] **Không vi phạm lỗi cấm**: Không vẽ thư mục code (`controllers/`, `repositories/`) thành component; không nhồi logo công nghệ; không trộn chi tiết máy chủ/cổng vật lý của Deployment diagram.
- [x] **Hình học sạch 100%**: Trắng đen thuần nhất (`#FFFFFF` / `#000000`), đường thẳng vuông góc (`curved=0;rounded=0`), `0` điểm giao cắt đường nối, `0` đè nhãn/hộp.
- [x] **Lưu trữ chuẩn**: Có mặt đồng thời tại `ERD_Level_3_Editable.drawio` (Tab `#005`) và `/docs/diagrams/comp-01-system-components.puml`.
