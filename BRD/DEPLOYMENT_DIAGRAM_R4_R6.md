# UML Deployment Diagrams (`[DEP 01]` & `[DEP 02]`) — Report 4 (Mục 1.2) & Report 6 (Mục 2)

Tài liệu đặc tả và đối chiếu chuẩn cho **2 sơ đồ Triển khai (UML 2.5.1 Deployment Diagram)** trong `BRD/ERD_Level_3_Editable.drawio` (Tab `005`–`006`) và các file nguồn PlantUML tại `docs/diagrams/`.

- **Câu hỏi sơ đồ trả lời**: *Thành phần phần mềm/artifact nào chạy trên máy chủ, container, thiết bị phần cứng nào và giao tiếp với nhau qua giao thức/cổng nào?*
- **Đối tượng sử dụng**: Người vận hành hệ thống (System Operators), DevOps, Kỹ sư bảo trì, Hội đồng đánh giá Report 4 (Mục 1.2) & Report 6 (Mục 2).

---

## 1. Danh mục 2 sơ đồ theo môi trường vận hành thực tế

| Tab Draw.io (Vị trí) | File PlantUML (`/docs/diagrams`) | Môi trường | Chú thích 1 câu dưới hình (Figure Caption) |
|---|---|---|---|
| **`[DEP 01] Production Deployment (UML)`** (`Tab 005`) | `docs/diagrams/dep-01-production.puml` | **Production Multi-Cloud** | *Production multi-cloud deployment of Smart Order Button across ESP32-S3 hardware, Vercel CDN, Cloudflare Workers edge, 2 Render nodes + 1 AWS EC2 static-IP node, PostgreSQL 16, and Redis Cloud; every link states protocol and port.* |
| **`[DEP 02] Docker Staging Deployment (UML)`** (`Tab 006`) | `docs/diagrams/dep-02-docker-staging.puml` | **Self-Hosted / Staging (Docker Compose)** | *Self-hosted / staging deployment of Smart Order Button using Docker Compose v3.8 on a Linux host (nginx:alpine, node:20-alpine, postgres:15-alpine); every connection specifies protocol and port.* |

---

## 2. Đối chiếu trực tiếp với Cấu hình Triển khai trong Repo

### 2.1. Môi trường Production Multi-Cloud (`[DEP 01]`)
| Node (`«device»`) | Runtime (`«executionEnvironment»`) | Artifact / Database bên trong | File cấu hình căn cứ trong Repo |
|---|---|---|---|
| `User PC / Smartphone` | `Web Browser (Web Bluetooth)` / `Android / iOS OS` | `dist/index.html, assets/*.js` (React 18, Vite 6), `smart_order_mobile.apk` (Flutter 3) | `Frontend/package.json`, `Frontend/vercel.json`, `Main/DEPLOYMENT.md` |
| `Smart Order Button (ESP32-S3-DevKitC-1)` | `ESP32-S3 Arduino / FreeRTOS` | `firmware.bin` (`min_spiffs.csv`, BLE GATT `0000FFF0..FFF4`, Wi-Fi 2.4 GHz, HMAC-SHA256) | `Hardware/platformio.ini` |
| `Vercel Edge Network (buttontdash.vercel.app)` | `Vercel CDN & Edge Rewrite` | Static SPA + `vercel.json` rewrite `/api/v1/*` ➔ Worker | `Frontend/vercel.json` (lines 62-70) |
| `Cloudflare Edge (fragrant-mode-3a41)` | `Cloudflare V8 Isolate Runtime` | `worker.js` + `wrangler.toml` (`50% N1 / 35% N2 / 15% N3`, 3-way failover, `60s` public cache, Cron `*/5m`) | `backend/cloudflare-worker/worker.js`, `backend/cloudflare-worker/wrangler.toml` |
| `Render Node-1 Primary (backend-fae8.onrender.com)` | `Render Web Service (Node.js 20 · PORT 5000)` | `scripts/start-prod.js -> dist/src/main.js` (NestJS + Socket.IO 4.8 + `@nestjs/schedule` + BullMQ) | `backend/scripts/render_cluster_manager.ts`, `backend/scripts/start-prod.js`, `backend/src/main.ts` |
| `Render Node-2 Secondary (backend-node2-ukib.onrender.com)` | `Render Web Service (Node.js 20 · PORT 5000)` | Stateless `dist/src/main.js` (`35%` Core API + Failover) | `backend/scripts/render_cluster_manager.ts`, `backend/cloudflare-worker/worker.js` |
| `AWS EC2 Node-3 Ubuntu (3.25.136.6 · ap-southeast-2)` | `Nginx Reverse Proxy + PM2 (Node.js 20 · PORT 5000)` | `nginx` (`HTTP 80 -> 127.0.0.1:5000`) + PM2 `backend-node3` (Static whitelisted IP PayOS Payouts & Refund Sync + `15%` Core API) | `backend/scripts/aws_node3.js`, `backend/package.json` (`aws:deploy`), `backend/cloudflare-worker/worker.js` |
| `Managed PostgreSQL Cloud (Neon.tech / Supabase)` | `PostgreSQL 16 + PgBouncer` | `smart_order_db` (73 tables, Prisma 5.22, Outbox & Audit Ledger) | `backend/prisma/schema.prisma`, `Main/DEPLOYMENT.md` |
| `Redis Cloud Server` | `Redis 7 Engine (noeviction)` | `ioredis` cache/rate-limit, BullMQ `mail-queue`, Pub/Sub `ws:auth:revoke` | `backend/package.json`, `backend/src/` |

### 2.2. Môi trường Self-Hosted / Staging Docker Compose (`[DEP 02]`)
Khớp 100% với `Main/docker-compose.yml`, `Main/docker/Dockerfile.frontend`, `Main/docker/Dockerfile.backend`, và `Main/DEPLOYMENT.md` (Phần 3):
- `smart_order_frontend` (`nginx:alpine`): chạy `/usr/share/nginx/html` + `nginx.conf`, mở cổng `80`.
- `smart_order_backend` (`node:20-alpine`): chạy `dist/src/main.js` + Prisma Client, mở cổng `5000`.
- `smart_order_postgres` (`postgres:15-alpine`): database `smart_order_db`, cổng `5432`, volume `pgdata`.
- `Redis`: tùy chọn container `redis:7-alpine` (`6379`) hoặc cơ chế In-Memory fallback của backend.

---

## 3. Bảng tổng hợp Đường truyền Giao tiếp (Giao thức & Cổng)

| Kết nối | Giao thức & Cổng | Vai trò kỹ thuật |
|---|---|---|
| `Client Device -- ESP32-S3` | `BLE 5.0 GATT (2.4 GHz)` | Provision Wi-Fi (`0000FFF0..FFF4`), đọc `%` pin/voltage |
| `Browser -- Vercel Edge` | `HTTPS 443 (TLS 1.3)` | Tải SPA + rewrite `/api/v1/*` cùng origin |
| `Vercel / Mobile / ESP32 -- Cloudflare Worker` | `HTTPS 443` | Định tuyến trọng số `50/35/15`, Failover, Edge CORS |
| `Browser -- Render Node-1 (Socket.IO)` | `WSS 443` | Kết nối WebSocket trực tiếp giữ kết nối real-time |
| `Cloudflare Worker -- Node-1 / Node-2` | `HTTPS 443 -> PORT 5000` | Proxy API & 100% Webhooks/Payments về Node-1 |
| `Cloudflare Worker -- AWS EC2 Node-3` | `HTTP 80 -> 127.0.0.1:5000` | Route các lệnh PayOS Payout cần Static IP whitelist |
| `Backend Nodes -- PostgreSQL` | `TCP 5432 / 6543 (TLS)` | Truy vấn Prisma ORM & PgBouncer Transaction Pool |
| `Backend Nodes -- Redis Cloud` | `TCP 6379 (TLS rediss://)` | Cache-Aside, Rate Limit, BullMQ, Pub/Sub thu hồi token |
| `Backend Nodes -- PayOS / Didit / Firebase / Goong / R2` | `HTTPS 443` | Payment links, static-IP payouts, eKYC, OTP/FCM, Goong 5km, S3 POD |
| `Node-1 Worker -- Mail Server` | `HTTPS 443 / SMTP 587 (STARTTLS)` | Gửi OTP đăng ký/đổi mật khẩu & email thông báo |
