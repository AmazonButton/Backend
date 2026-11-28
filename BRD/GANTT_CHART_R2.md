# Đặc tả Gantt Chart Theo Iteration & Mốc Nộp (`[GANTT]`) — Report 2 Mục 3

Tài liệu này mô tả chi tiết sơ đồ **Gantt chart (`[GANTT] Iteration Plan & Milestones (R2)`)** dùng cho **Report 2 mục 3**, trả lời câu hỏi *"Mỗi iteration giao gì, mốc nộp nào?"* cho **Trưởng nhóm & Giảng viên hướng dẫn (GVHD)**, tuân thủ **ISO/IEC 29110**, **ISO/IEC/IEEE 16326** và lịch chuẩn **14 tuần** học kỳ (`2026-09-07` → `2026-12-13`, Tuần `37..50`).

- **File Draw.io**: [`ERD_Level_3_Editable.drawio`](file:///f:/Learning/SEM9-FPTu/backend/BRD/ERD_Level_3_Editable.drawio) — Tab `#008` (`page_gantt_01_project_plan`, ngay sau `[CTX] Context Diagram`)
- **File PlantUML**: [`docs/diagrams/gantt-01-iterations.puml`](file:///f:/Learning/SEM9-FPTu/backend/docs/diagrams/gantt-01-iterations.puml) (`@startgantt ... @endgantt`)

---

## 1. Bảng Iteration & Mục tiêu Demo (Report 2 mục 3 ↔ Work Packages Report 1 mục 8)

> Không chia theo pha (*Analysis / Design / Coding / Testing*), mọi thanh đều gắn với **chức năng chạy được để demo** và mã workflow lõi `WF-01..WF-04`.

| Iteration | Thời gian | Số tuần | Work Package (R1 mục 8) | Chức năng Demo được (`WF-xx`) & Sơ đồ liên kết |
| :--- | :--- | :---: | :--- | :--- |
| **`It1`** | `2026-09-07` → `2026-09-27` | 3 tuần (`21 ngày`) | `WP-1`: Onboarding, RBAC & Catalog | **Auth, Didit eKYC, Store Onboarding & Catalog (`WF-01`)** — Đăng ký/OTP/Google Auth, định danh Didit CCCD, duyệt mở Store, quản lý SKU/tồn kho & gói Subscription (`[ACT01..03, 15, 21]`, `[SEQ 01..06, 20, 27]`, `[SF 00, 04]`). |
| **`It2`** | `2026-09-28` → `2026-10-18` | 3 tuần (`21 ngày`) | `WP-2`: Checkout, Delivery 5km & PayOS | **Storefront Checkout, Goong 5km Quote, PayOS & POD Delivery (`WF-02`)** — Địa chỉ GPS duy nhất mặc định, lọc khoảng cách ≤ 5km, đặt hàng giỏ/Quick Reorder, webhook PayOS chia hoa hồng và giao hàng chụp ảnh POD (`[ACT08A, 09, 14, 18]`, `[SEQ 10..13, 28, 34]`). |
| **`It3`** | `2026-10-19` → `2026-11-08` | 3 tuần (`21 ngày`) | `WP-3`: ESP32-S3 Hardware, BLE & Rental | **ESP32-S3 BLE Pairing, 1-Click HMAC Order & Button Rental (`WF-03`)** — Cấp phát kho nút, ghép nối BLE GATT `0000FFF0..FFF4` & Wi-Fi 2.4GHz, đặt đơn/hủy 60s 1-Click chuẩn HMAC+Lease và hợp đồng thuê/thu tiền mặt/gia hạn nút (`[ACT04..06, 08B, 11, 19, 20, 22]`, `[SEQ 07..09, 14..17, 30, 31, 35]`). |
| **`It4`** | `2026-11-09` → `2026-11-29` | 3 tuần (`21 ngày`) | `WP-4`: Finance Payout, Warranty & Multi-Cloud | **Bank 2k Verify, Auto-Payout, Warranty & Multi-Cloud Edge (`WF-04`)** — Xác thực tài khoản ngân hàng 2.000đ AES-256-GCM, rút ví/hoàn cọc PayOS Payout tự động, bảo hành đổi 1-1, đối soát thu thừa & Cloudflare Worker 50/35/15% failover (`[ACT07A/B, 10, 12, 13, 16, 17, 23]`, `[SEQ 18, 19, 21..26, 29, 32, 33, 36]`). |
| **`It5`** | `2026-11-30` → `2026-12-13` | 2 tuần (`14 ngày`) | `WP-5`: Hardening & Empirical Eval | **Stabilise, RQ-1..3 Evaluation, Acceptance Test & Release** — Hoàn tất kiểm thử tích hợp/chấp nhận (`R5`), đo đạc thực nghiệm `RQ-1..RQ-3` (`RC-4/RC-5`), đóng gói triển khai Docker/Production (`R6`) & nghiệm thu (`R7`). |

---

## 2. Các Mốc Hình Thoi (`◆ Milestones`: Demo, Nộp Report & Xác nhận Nghiên cứu)

| Nhóm Mốc | Tên Mốc (`Milestone`) | Ngày (`Date`) | Tuần | Ghi chú đối chiếu |
| :--- | :--- | :---: | :---: | :--- |
| **Demos** | `Demo 1: WF-01 store onboarding & catalog` | `2026-09-27` | Tuần `39` | Cuối `It1` (`[I1]'s end`) |
| **Demos** | `Demo 2: WF-02 checkout, PayOS & POD` | `2026-10-18` | Tuần `42` | Cuối `It2` (`[I2]'s end`) |
| **Demos** | `Demo 3: WF-03 ESP32-S3 BLE & 1-click order` | `2026-11-08` | Tuần `45` | Cuối `It3` (`[I3]'s end`) |
| **Demos** | `Demo 4: WF-04 auto-payout, warranty & edge LB` | `2026-11-29` | Tuần `48` | Cuối `It4` (`[I4]'s end`) |
| **Demos** | `Final Acceptance & Release Demo (WF-01..04)` | `2026-12-11` | Tuần `50` | Trong `It5`, tổng nghiệm thu hệ thống |
| **Reports** | `Report 1` (Project Proposal & Context) | `2026-09-18` | Tuần `38` | Chốt Context Diagram & Scope |
| **Reports** | `Report 2` (Project Management Plan) | `2026-09-25` | Tuần `39` | Gốc của Gantt Chart này |
| **Reports** | `Report 3` (Software Requirements Specification) | `2026-10-09` | Tuần `41` | Chốt UC, ACT, ST, Screen Flow |
| **Research** | **`Research parts 1–4 confirmed by supervisor`** | `2026-10-09` | Tuần `41` | **Mốc GVHD xác nhận phần 1–4 Research Component (`RQ-1..3`, thiết kế đánh giá)** |
| **Reports** | `Report 4` (Software Design Document) | `2026-10-16` | Tuần `42` | Chốt ERD, Component, Deployment, Class, Sequence, Algorithm |
| **Reports** | `Report 5` (Test Report & Traceability) | `2026-11-20` | Tuần `47` | Đối chiếu kiểm thử tích hợp/concurrency |
| **Reports** | `Report 6` (Installation & User Guide) | `2026-12-04` | Tuần `49` | Khớp `[DEP 01..02]` |
| **Reports** | `Report 7 & Final Research Report` | `2026-12-11` | Tuần `50` | Đóng gói kết quả `RC-5` & bảo vệ đồ án |

---

## 3. Checklist kiểm tra trước khi nộp (`R2 Mục 3`)

- [x] **Trục thời gian chia theo tuần (`Weeks 37..50`)** kéo dài suốt học kỳ `14 tuần` (`Sep 7 – Dec 13, 2026`).
- [x] **Mỗi iteration nêu rõ chức năng demo được và mã workflow (`WF-01..WF-04`)**, hoàn toàn không đặt tên theo pha (*Analysis / Design / Coding / Testing*).
- [x] **Mỗi mốc Demo, mốc nộp `Report 1–7` và mốc `GVHD xác nhận phần 1–4 Research Component`** đều vẽ bằng **hình thoi không có độ dài (`1 day` marker)** đúng chuẩn.
- [x] **Đường nối phụ thuộc giữa `It1 → It2 → It3 → It4 → It5`** dùng mũi tên vuông góc thẳng (`curved=0;rounded=0;`).
- [x] **Mở đầu bằng câu hỏi & đối tượng đọc (`Trưởng nhóm, GVHD`) và kết thúc bằng 1 câu kết luận** dưới chân biểu đồ.
