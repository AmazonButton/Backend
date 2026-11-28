# Screen Flow (Wiegers Dialog Map), Functional Requirements & RBAC Matrix — Report 3 (Mục 5) & Report 4 (Mục 3.5)

Tài liệu đặc tả thống nhất cho bộ **5 sơ đồ Screen Flow chi tiết (`[SF 00]` – `[SF 04]`, 155 node UI/Dialog)** theo ký pháp **Wiegers Dialog Map** trong `BRD/ERD_Level_3_Editable.drawio` (Tab `006`–`010`) và các file PlantUML tại `docs/diagrams/`.

- **Câu hỏi sơ đồ trả lời**: *Đi từ màn hình nào đến màn hình nào (qua những hộp thoại `createPortal`/modal nào và theo điều kiện vai trò nào) để hoàn thành công việc?*
- **Đối tượng sử dụng**: Người dùng theo vai trò (`Guest`, `CUSTOMER`, `STORE_OWNER`, `SYSTEM_STAFF`, `ADMIN / SYSTEM_ADMIN`, `SUPER_ADMIN`), UI/UX Designer (Figma), Frontend/Backend Developer, Tester.
- **Quy ước ký pháp chuẩn Wiegers**:
  - **Điểm vào (`●`)**: Chấm đen đặc (`open application`, `scan button QR`, `link in verification email`, `link in reset email`, `notification deep link [signed in as <Role>]`).
  - **Màn hình (`UI-xx`)**: Hộp chữ nhật bo góc **viền nét liền** — gồm các route trang chính lẫn các sub-tab/sub-view điều hướng trên Sidebar. Mỗi hộp ghi rõ mã `UI-xx`, tên màn hình, route/endpoint chính và mã `[FR-xx]`.
  - **Dialog / Popup / Drawer (`UI-xxa..f`)**: Hộp chữ nhật bo góc **viền nét đứt** (`<<dialog>>` / `#line.dashed`) — phản ánh chi tiết từng modal/drawer `createPortal` bên trong các trang Frontend lớn.
  - **Mũi tên điều hướng**: Nhãn ghi tên hành động của người dùng; điều kiện theo vai trò hoặc guard nghiệp vụ đặt trong ngoặc vuông `[...]`.

---

## 1. Danh mục 5 sơ đồ Screen Flow (`R3 mục 5` & `R4 mục 3.5`)

| Mã Tab Draw.io (Vị trí) | File PlantUML (`/docs/diagrams`) | Số node | Câu hỏi cụ thể sơ đồ trả lời & Cho ai | Chú thích 1 câu dưới hình (Figure Caption) |
|---|---|---|---|---|
| **`[SF 00] Master & Auth Dialog Map`** (`Tab 006`) | `docs/diagrams/sf-00-master.puml` | `21` | Cho **Mọi vai trò**: Từ trang chủ công khai, bài viết hướng dẫn, QR quick-setup, link email và chuông thông báo, người dùng xác thực và đi vào trang chủ từng Role ra sao? | *Screen flow of Smart Order Button (Master, Public & Auth) by UI code: public landing/help/quick-setup, email/phone/OTP auth, profile security tabs, notification bell, and role dispatch.* |
| **`[SF 01] Customer Dialog Map`** (`Tab 007`) | `docs/diagrams/sf-01-customer.puml` | `38` | Cho **CUSTOMER**: Khách hàng đi qua chuỗi màn hình/hộp thoại nào để duyệt `/shop` 5 km, ghép nối BLE/Wi-Fi, đặt/hủy/theo dõi đơn PayOS, thuê/gia hạn/trả nút, xác minh ngân hàng và eKYC? | *Screen flow of Smart Order Button (Customer) by UI code: complete /shop cart-checkout dialogs, all 7 IoT/BLE setup and gesture modals, PayOS/POD/reorder order flows, rentals/cash vouchers, banking, eKYC, and Goong addresses.* |
| **`[SF 02] Store Owner Dialog Map`** (`Tab 008`) | `docs/diagrams/sf-02-store-owner.puml` | `39` | Cho **STORE_OWNER**: Chủ cửa hàng thao tác qua các modal/màn hình nào để nhận/từ chối đơn live, tự giao POD, chốt ca COD, cấu hình hạm đội nút & thu tiền mặt tại quầy, quản lý SKU/CRM, mua gói và rút ví? | *Screen flow of Smart Order Button (Store Owner) by UI code: live order and stock portals, self-delivery POD and COD shift settlement, 6 device fleet/cash/warranty modals, templates, catalog/CRM, plans, bank verify, and wallet analytics.* |
| **`[SF 03] System Staff Dialog Map`** (`Tab 009`) | `docs/diagrams/sf-03-system-staff.puml` | `22` | Cho **SYSTEM_STAFF**: Nhân viên kỹ thuật sàn làm việc trên kho nút chưa cấp phát/đã cấp phát, tạo lô serial, nhập CSV, cấp phát Store, reset xuất xưởng, thẩm định bảo hành (swap/lock/reject), nhận nút trả, quản lý mẫu và bị chặn `403` khỏi tài chính ra sao? | *Screen flow of Smart Order Button (System Staff) by UI code: unassigned vs allocated fleet views, serial batch/CSV/allocate/reset dialogs, 5 warranty adjudication dialogs, return inspection, templates, profile, and strict 403 finance/admin blocks.* |
| **`[SF 04] Admin & Super Admin Dialog Map`** (`Tab 010`) | `docs/diagrams/sf-04-admin.puml` | `35` | Cho **ADMIN / SYSTEM_ADMIN / SUPER_ADMIN**: Quản trị viên điều hành toàn bộ 9 phân hệ của `AdminDashboard`, `/admin/identity`, bàn giao thuê nút, chi trả PayOS đơn/lô, hoàn tiền đơn/hoàn cọc và đối soát tiền thừa ra sao? | *Screen flow of Smart Order Button (Admin & Super Admin) by UI code: all 9 AdminDashboard sections, RBAC platform-role diff & audit drawer, store governance, /admin/identity eKYC, rental fulfillment, PayOS single/batch payouts, order/deposit refunds, overpayments, and SUPER_ADMIN guards.* |

---

## 2. Bảng mã Yêu cầu chức năng chuẩn (`FR-01` – `FR-32`)

| Mã FR | Tên nhóm chức năng | Use Case tương ứng (`[UC]`) | Module Backend tương ứng |
|---|---|---|---|
| `FR-01` | Trang công khai, giới thiệu, hướng dẫn & chính sách | Public Onboarding | Frontend public routes (`/`, `/help/:slug`, `/policies/:slug`) |
| `FR-02` | Đăng nhập Email/Mật khẩu, Google OAuth & SĐT Firebase OTP | `[UC 1]`, `[UC 2]`, `[UC 3]`, `[UC 4]` | `AuthModule` |
| `FR-03` | Đăng ký tài khoản & xác minh OTP Email 6 chữ số | `[UC 1]` | `AuthModule`, `MailModule` |
| `FR-04` | Quên mật khẩu (chống dò email) & đặt lại mật khẩu qua OTP | `[UC 1]` | `AuthModule` |
| `FR-05` | Phân quyền RBAC, cấp/thu hồi `platform_memberships`, thu hồi phiên đa node & Audit Log | `[UC 4]` | `AdminModule`, `Common Guards`, `RedisModule` |
| `FR-06` | Quản lý hồ sơ cá nhân/cửa hàng, xác minh SĐT, upload Avatar/Logo & sổ địa chỉ | `[UC 1]`, `[UC 2]` | `AuthModule`, `CustomerAddressesModule`, `StoresModule`, `MediaModule` |
| `FR-07` | Xác minh danh tính eKYC Didit (CCCD OCR + 3D Liveness) & Admin duyệt/thu hồi | `[UC 1]`, `[UC 4]` | `IdentityVerificationsModule` |
| `FR-08` | Liên kết tài khoản ngân hàng Khách hàng & xác minh chính chủ 2.000đ + hoàn tiền | `[UC 1]` | `CustomersModule`, `PaymentsModule` |
| `FR-09` | Đăng ký mở Cửa hàng (gắn eKYC) & Admin duyệt/từ chối/cập nhật/tạm ngưng Store | `[UC 2]`, `[UC 4]` | `StoresModule`, `AdminModule` |
| `FR-10` | Định vị tọa độ bản đồ Goong Maps & kiểm tra báo giá vùng giao miễn phí ≤ 5 km | `[UC 1]` | `OrdersModule` (`DeliveryEligibilityService`) |
| `FR-11` | Khám phá cửa hàng `/shop`, xem catalog sản phẩm, giá khuyến mãi & giỏ hàng | `[UC 1]` | `StorefrontModule`, `ProductsModule`, `ProductDiscountsModule` |
| `FR-12` | Đặt đơn trên Web `/shop`, đặt nhanh 1 chạm từ nút IoT & đặt lại đơn cũ (Idempotent) | `[UC 1]`, `[UC 5]` | `OrdersModule`, `IotModule` |
| `FR-13` | Cài đặt Wi-Fi BLE (`0000FFF0..FFF4`), claim nút BLE nguyên tử (`/ble-claim`) & ghép nối | `[UC 1]`, `[UC 5]` | `DevicesModule`, `ProvisioningModule` |
| `FR-14` | Cấu hình sản phẩm/địa chỉ giao cho nút IoT, bấm thử, chuyển nhượng & hủy liên kết | `[UC 1]`, `[UC 2]` | `DevicesModule`, `OrdersModule` |
| `FR-15` | Theo dõi trạng thái đơn hàng, hủy nhanh 60s (double-press) & xem ảnh POD có chữ ký | `[UC 1]` | `OrdersModule`, `MediaModule` |
| `FR-16` | Thanh toán đơn PayOS VietQR, hủy/đổi sang COD & nghĩa vụ hoàn tiền khi tiền về muộn | `[UC 1]`, `[UC 4]` | `PaymentsModule`, `AdminModule` |
| `FR-17` | Chọn gói thuê nút IoT, tạo hợp đồng, thanh toán PayOS & gia hạn thời gian thuê | `[UC 1]` | `RentalsModule`, `BillingModule` |
| `FR-18` | Khách tạo mã QR Cash Voucher & Cửa hàng thu tiền mặt tại quầy + giao nút ngay/sau | `[UC 1]`, `[UC 2]` | `StoreCashModule` |
| `FR-19` | Hủy hợp đồng trước giao, yêu cầu trả nút, Staff kiểm tra nhận kho & hoàn cọc | `[UC 1]`, `[UC 3]`, `[UC 4]` | `RentalsModule`, `AdminModule` |
| `FR-20` | Hàng đợi đơn hàng trực tiếp của Store (Polling + Socket.IO), duyệt/đóng gói/từ chối | `[UC 2]` | `OrdersModule`, `NotificationsModule` |
| `FR-21` | Chủ cửa hàng tự bật Duty giao hàng, nhận/chiếm đơn, upload ảnh POD & báo giao thất bại | `[UC 2]` | `DriversModule`, `OrdersModule`, `MediaModule` |
| `FR-22` | Quản lý ca giao hàng (mở/đóng ca) & tất toán tiền thu hộ COD shipper cũ | `[UC 2]` | `DriverShiftsModule` |
| `FR-23` | Tạo phiếu bảo hành thiết bị, duyệt đổi nút 1-1 kế thừa hợp đồng, khóa nút & hoàn tất | `[UC 2]`, `[UC 3]`, `[UC 4]` | `WarrantyModule` |
| `FR-24` | Tạo/sửa mẫu cấu hình nút bấm & triển khai hàng loạt (≤ 100 nút) | `[UC 2]`, `[UC 3]` | `DeviceTemplatesModule` |
| `FR-25` | CRUD phân cấp danh mục cửa hàng, sản phẩm, ảnh Cloudinary, giảm giá & giữ tồn kho | `[UC 2]` | `CategoriesModule`, `ProductsModule`, `ProductDiscountsModule` |
| `FR-26` | Quản lý danh sách khách hàng của cửa hàng & chặn/bỏ chặn khách (`ACTIVE`/`BLOCKED`) | `[UC 2]` | `StoreCustomersModule` |
| `FR-27` | Cửa hàng đăng ký/gia hạn gói dịch vụ (0đ / Ví / PayOS) & Admin cấu hình các gói | `[UC 2]`, `[UC 4]` | `StoreSubscriptionsModule`, `AdminModule` |
| `FR-28` | Ví Store, xác minh ngân hàng Store, rút tiền ≥ 50k & Admin chi trả PayOS tự động/lô | `[UC 2]`, `[UC 4]` | `StoreWalletModule`, `AdminModule` |
| `FR-29` | Nhập kho nút bấm hàng loạt bằng CSV & cấp phát nút từ kho sàn về cửa hàng | `[UC 3]`, `[UC 4]` | `DevicesModule` |
| `FR-30` | Admin phân công cửa hàng/nút thuê, kích hoạt bàn giao, bù ngày & xử lý tiền thừa | `[UC 4]` | `RentalsModule` (`AdminRentalsController`), `StoreCashModule`, `PaymentsModule` |
| `FR-31` | Đăng ký token Web Push FCM trình duyệt & trung tâm chuông thông báo theo thời gian thực | `[UC 1..4]` | `NotificationsModule` |
| `FR-32` | Dashboard KPI & phân tích doanh thu/vận hành đa vai trò (Customer, Store, Admin) qua Redis | `[UC 1]`, `[UC 2]`, `[UC 4]` | `CustomersModule`, `AnalyticsModule`, `AdminModule` |

---

## 3. Danh mục đầy đủ Màn hình & Dialog (`UI-00` – `UI-49` + Chi tiết `createPortal`/Modal)

### 3.1. Nhóm Public, Xác thực & Dùng chung (`[SF 00]`)
| Mã UI | Tên Màn hình / Dialog | Loại | Route / Vị trí FE | Component FE thực tế | Mã FR gắn | Trạng thái |
|---|---|---|---|---|---|---|
| `UI-00` | Landing Page | Screen | `/` | `LandingPage` | `FR-01` | Đã có |
| `UI-00a` | Help & Policy Articles | Screen | `/help/:slug`, `/policies/:slug` | `PublicInfoPage` | `FR-01` | Đã có |
| `UI-09` | Quick Hardware Setup | Screen | `/quick-setup` | `QuickSetupPage` | `FR-13` | Đã có (gỡ `/claim` cũ) |
| `UI-01` | Email & Google Login | Screen | `/login` | `LoginPage` | `FR-02` | Đã có (cần đọc `state.from`) |
| `UI-02` | Phone OTP Login | Screen | `/phone-auth` | `PhoneAuthPage` | `FR-02` | Đã có |
| `UI-03` | Register Account | Screen | `/register` | `RegisterPage` | `FR-03` | Đã có |
| `UI-03a` | Resume Pending OTP (dialog) | Dialog | Modal trên `/register` | Đề xuất khôi phục phiên OTP dở | `FR-03` | Thiếu UI |
| `UI-04` | Verify Email OTP | Screen | `/verify-email` | `VerifyEmailPage` | `FR-03` | Đã có |
| `UI-05` | Forgot Password | Screen | `/forgot-password` | `ForgotPasswordPage` | `FR-04` | Đã có |
| `UI-06` | Reset Password | Screen | `/reset-password` | `ResetPasswordPage` | `FR-04` | Đã có |
| `UI-07` | Access Forbidden | Screen | `/403` | `ForbiddenPage` | `FR-05` | Đã có |
| `UI-08` | Account Profile Info | Screen | `/profile?tab=INFO`, `/*/profile` | `ProfilePage` | `FR-06` | Đã có |
| `UI-08s` | Password & Push Settings | Screen | `/profile?tab=SECURITY` | `ProfilePage`, `PushNotificationSettings` | `FR-06, FR-31` | Đã có |
| `UI-08a` | Phone OTP Verify (dialog) | Dialog | Modal trên `UI-08` | `PhoneVerificationModal` | `FR-02, FR-06` | Đã có |
| `UI-08b` | Logout Confirm (dialog) | Dialog | Modal trên `UI-08s` / `Navbar` | `LogoutConfirmModal` | `FR-05` | Đã có |
| `UI-08c` | Notification Bell (dialog) | Dialog | Popover trên `Navbar` | `NotificationBellPopover` | `FR-31` | Đã có (cần deep-link ID) |
| `UI-08d` | Unsaved Profile Guard (dialog) | Dialog | Confirm trên `UI-08` | Đề xuất chặn rời form chưa lưu | `FR-06` | Thiếu UI |

### 3.2. Nhóm Customer Portal (`[SF 01]`)
| Mã UI | Tên Màn hình / Dialog | Loại | Route / Vị trí FE | Component FE thực tế | Mã FR gắn | Trạng thái |
|---|---|---|---|---|---|---|
| `UI-10` | Storefront Shop | Screen | `/shop` | `ShopPage` | `FR-11` | Đã có |
| `UI-10a` | Product Quick-View (dialog) | Dialog | Modal trong `ShopPage` | Product Detail Modal (`L802`) | `FR-11` | Đã có |
| `UI-10b` | Slide-over Cart Drawer (dialog) | Dialog | Drawer trong `ShopPage` | Cart Drawer (`L824`) | `FR-11` | Đã có |
| `UI-10c` | Checkout & 5km Quote (dialog) | Dialog | Modal trong `ShopPage` | Checkout Modal (`L1062`) + `/orders/delivery-quote` | `FR-10, FR-12` | Có Checkout; thiếu pre-quote 5km |
| `UI-10d` | Order Success & Receipt (dialog) | Dialog | Modal sau checkout | `OrderSuccessModal`, `StorefrontReceipt` | `FR-12` | Đã có |
| `UI-11` | My IoT Buttons & KPIs | Screen | `/customer/home` | `CustomerHomePage` | `FR-12, FR-14, FR-32` | Có Fleet; thiếu KPI `/customers/me/dashboard` |
| `UI-11a` | Store Selector (dialog) | Dialog | Modal trong `CustomerHomePage` | `CustomerStoreSelectorModal` | `FR-11, FR-14` | Đã có |
| `UI-11b` | Quick-Press Order Guard (dialog) | Dialog | Confirm trên `UI-11` | Guard xác nhận tạo đơn thật | `FR-12` | Thiếu UI |
| `UI-12` | Pair Device via QR | Screen | `/customer/pair-device` | `DevicePairingPage` | `FR-13` | Đã có |
| `UI-12a` | QR Camera Scanner (dialog) | Dialog | Modal trong `DevicePairingPage` | `QrCameraScanner` | `FR-13` | Đã có |
| `UI-13` | IoT Device Detail | Screen | `/customer/devices/:id` | Route chi tiết nút mới | `FR-14` | Thiếu route riêng |
| `UI-13a` | BLE Wi-Fi & Claim (dialog) | Dialog | Modal BLE AirPods-style | `WhiteDeviceAirPodsModal` | `FR-13` | Đã có (`9d102fa`) |
| `UI-13b` | SKU & Battery Config (dialog) | Dialog | Portal `L1671` `CustomerHomePage` | Config Modal (Pin/SKU/Tên/Địa chỉ) | `FR-14` | Đã có |
| `UI-13c` | Reconfigure 2.4GHz Wi-Fi (dialog) | Dialog | Portal `L1316` `CustomerHomePage` | Wi-Fi Reconfig Modal | `FR-13` | Đã có |
| `UI-13d` | Transfer Button Custody (dialog) | Dialog | Portal `L1587` `CustomerHomePage` | Transfer Modal | `FR-14` | Đã có |
| `UI-13e` | Unclaim Button Confirm (dialog) | Dialog | Portal `L1921` `CustomerHomePage` | Unclaim Confirm Dialog | `FR-14` | Đã có |
| `UI-14` | My Orders | Screen | `/customer/orders` | `CustomerOrdersPage` | `FR-15` | Đã có |
| `UI-14a` | PayOS Order QR (dialog) | Dialog | Modal PayOS | `PayOSOrderQrModal` | `FR-16` | Đã có |
| `UI-14b` | PayOS Recovery / COD Switch (dialog) | Dialog | Modal recovery & refund | `PayOSCancelRecoveryModal` | `FR-16` | Có recovery; thiếu box `REFUND_PENDING` |
| `UI-14c` | Cancel Order 60s Confirm (dialog) | Dialog | Dialog `L1009` `CustomerOrdersPage` | Cancel Order Dialog | `FR-15` | Đã có |
| `UI-14d` | Signed POD Photo Lightbox (dialog) | Dialog | Modal `L1040` `CustomerOrdersPage` | POD Lightbox Modal | `FR-15` | Đã có |
| `UI-14e` | Quick Reorder Price-Diff (dialog) | Dialog | Confirm trên `UI-14` | Modal đối chiếu giá/tồn kho khi đặt lại | `FR-12` | Thiếu UI tại `/customer/orders` |
| `UI-15` | Button Rentals & Leases | Screen | `/customer/rentals` | `CustomerRentalsPage` | `FR-17` | Đã có |
| `UI-15a` | Rental Package Checkout (dialog) | Dialog | Portal `L878` `CustomerRentalsPage` | Checkout Thuê Nút Modal | `FR-17` | Đã có |
| `UI-15b` | Contract PayOS QR (dialog) | Dialog | Portal `L1111` `CustomerRentalsPage` | Thanh Toán Hợp Đồng Modal | `FR-17` | Đã có |
| `UI-15c` | In-Store Cash Voucher QR (dialog) | Dialog | Modal trên `UI-15` | Đề xuất gắn `/rentals/:id/cash-vouchers` | `FR-18` | Thiếu UI (BE đã có) |
| `UI-15d` | Extend Rental Duration (dialog) | Dialog | Modal trên `UI-15` | Đề xuất gắn `/rentals/:id/extensions` | `FR-17` | Thiếu UI (BE đã có) |
| `UI-15e` | Return / Cancel Lease (dialog) | Dialog | Portal `L1192+` `CustomerRentalsPage` | Return Request / Cancel Modal | `FR-19` | Đã có |
| `UI-16` | Customer Bank Accounts | Screen | `/customer/banking` | `CustomerBankingPage` | `FR-08` | Đã có |
| `UI-16a` | Penny 2,000 VND Verify (dialog) | Dialog | Modal trên `UI-16` | VietQR 2k Verify Modal | `FR-08` | Đã có |
| `UI-17` | Didit eKYC Verification | Screen | `/customer/verification` | `CustomerIdentityVerification` | `FR-07` | Đã có (thiếu CTA về Store) |
| `UI-17a` | Camera & CCCD Pre-check (dialog) | Dialog | Pre-check trên `UI-17` | Checklist quyền camera trước Didit | `FR-07` | Thiếu UI |
| `UI-18` | Become Store Owner | Screen | `/customer/become-store-owner` | `BecomeStoreOwnerPage` | `FR-09` | Đã có |
| `UI-08e` | Goong Map Pinning (dialog) | Dialog | Modal địa chỉ trong `UI-08` | `DeliveryAddressMap` | `FR-06, FR-10` | Đã có |
| `UI-08f` | Replace Default Address (dialog) | Dialog | Guard trong `UI-08` | Đề xuất chọn ĐC mặc định thay thế khi xóa | `FR-06` | Thiếu UI |

### 3.3. Nhóm Store Owner Portal (`[SF 02]`)
| Mã UI | Tên Màn hình / Dialog | Loại | Route / Vị trí FE | Component FE thực tế | Mã FR gắn | Trạng thái |
|---|---|---|---|---|---|---|
| `UI-20` | Store Live Orders | Screen | `/store/dashboard` | `StoreDashboard` | `FR-20` | Đã có |
| `UI-20a` | Order Accept & Pack (dialog) | Dialog | Chi tiết xử lý đơn trên `UI-20` | Order Workflow Modal | `FR-20` | Đã có (cần stale guard) |
| `UI-20b` | Reject Order Reason (dialog) | Dialog | Modal từ chối đơn | Reject Reason Modal | `FR-20` | Đã có |
| `UI-20c` | Quick Stock Manager (dialog) | Dialog | Portal `L1574` `StoreDashboard` | Quản Lý Kho Hàng Modal | `FR-25` | Đã có |
| `UI-20d` | Order POD Photo Viewer (dialog) | Dialog | Portal `L1972` `StoreDashboard` | Ảnh Bằng Chứng POD Modal | `FR-15` | Đã có |
| `UI-20e` | Store Suspended Notice (dialog) | Dialog | Alert `L1005` `StoreDashboard` | Tài khoản bị ngừng hoạt động Modal | `FR-09` | Đã có |
| `UI-21` | Self-Delivery Queue | Screen | `/driver/deliveries` | `DriverDeliveryPage` | `FR-21` | Đã có |
| `UI-21a` | Upload POD & Deliver (dialog) | Dialog | Modal giao thành công | `DeliveryResultDialog` (deliver) | `FR-21` | Đã có |
| `UI-21b` | Report Delivery Failed (dialog) | Dialog | Modal báo giao thất bại | `DeliveryResultDialog` (fail) | `FR-21` | Đã có |
| `UI-22` | Delivery Shifts & COD | Screen | `/driver/shifts` | `DriverShiftManagement` | `FR-22` | Đã có |
| `UI-22a` | Open / Close Shift (dialog) | Dialog | Modal ca làm việc | `DriverDialog` (shift open/close) | `FR-22` | Đã có |
| `UI-22b` | Settle Legacy COD (dialog) | Dialog | Modal tất toán COD | `DriverDialog` (`/legacy-handover/settle`) | `FR-22` | Đã có |
| `UI-23` | Store IoT Fleet | Screen | `/store/devices` | `StoreDevicesPage` | `FR-14, FR-23` | Đã có |
| `UI-23a` | PIN/QR Add Button Wizard (dialog) | Dialog | Portal `L1595` `StoreDevicesPage` | Wizard Thêm & Cấu Hình Nút Bấm | `FR-13` | Đã có |
| `UI-23b` | Assign SKU & Gestures (dialog) | Dialog | Portals `L2108`, `L3292` | Đổi Ánh Xạ SKU & Cử Chỉ Nút | `FR-14` | Đã có |
| `UI-23c` | Telemetry & QR Sticker (dialog) | Dialog | Portals `L2242`, `L2330` | Telemetry Audit & Tem QR Ghép Nối | `FR-14` | Đã có |
| `UI-23d` | CSV Import / Edit / Delete (dialog) | Dialog | Portals `L2486`–`L3202` | CSV / Create / Edit / Delete / Simulate | `FR-14` | Đã có |
| `UI-23e` | Counter Cash & Handover (dialog) | Dialog | Wizard trên `UI-23` | Đề xuất gắn `handover-preview` & `confirm-cash-collection` | `FR-18` | Thiếu UI (BE đã có) |
| `UI-23f` | Submit Warranty Ticket (dialog) | Dialog | Panel trên `UI-23` | `WarrantyPanel` (create form) | `FR-23` | Đã có |
| `UI-24` | Store Device Templates | Screen | `/store/device-templates` | `StoreDeviceTemplatesPage` | `FR-24` | Đã có |
| `UI-24a` | Create / Edit Template (dialog) | Dialog | Portal `L454` | Template Modal | `FR-24` | Đã có |
| `UI-24b` | Batch Deploy ≤100 (dialog) | Dialog | Portal `L629` | Triển Khai Mẫu Modal | `FR-24` | Đã có |
| `UI-25` | Store Products & Stock | Screen | `/store/products` | `StoreProductsPage` | `FR-25` | Đã có |
| `UI-25a` | Add / Edit SKU & Media (dialog) | Dialog | Portals `L1210`, `L1457` | Thêm/Sửa Sản Phẩm & Upload Cloudinary | `FR-25` | Đã có |
| `UI-25b` | Toggle SKU Visibility (dialog) | Dialog | Portal `L1698` | Xác nhận Ẩn/Hiện Sản Phẩm | `FR-25` | Đã có |
| `UI-25c` | Category Hierarchy CRUD (dialog) | Dialog | Modal/Drawer trên `UI-25` | Đề xuất gắn `/stores/:storeId/categories` | `FR-25` | Thiếu UI (BE đã có) |
| `UI-25d` | Discount Campaigns (dialog) | Dialog | Panel trên `UI-25` | `ProductDiscountPanel` | `FR-25` | Đã có |
| `UI-26` | Store Customers CRM | Screen | `/store/customers` | Trang CRM Khách của Quán | `FR-26` | Thiếu UI (BE đã có) |
| `UI-26a` | Customer Detail & Block (dialog) | Dialog | Drawer/Confirm trên `UI-26` | Đề xuất gắn `PATCH /stores/:id/customers/:cid/status` | `FR-26` | Thiếu UI (BE đã có) |
| `UI-27` | Subscribe Service Plans | Screen | `/store/service-plans` | `StoreServicePlansPage` | `FR-27` | Đã có |
| `UI-27a` | Plan PayOS / Wallet Pay (dialog) | Dialog | Modal trên `UI-27` | `StorePlanPayosPayment` | `FR-27` | Đã có |
| `UI-28` | Store Plan & Billing History | Screen | `/store/finance#subscription-*` | `StoreFinancePage`, `StoreRegisteredPeriods`, `StoreSubscriptionPayments` | `FR-27` | Đã có |
| `UI-28s` | Store Bank Accounts | Screen | `/store/finance#store-bank-accounts` | `StoreFinancePage`, `StoreBankVerificationHistory` | `FR-28` | Đã có |
| `UI-28a` | Store Bank 2k Verify (dialog) | Dialog | Modal trên `UI-28s` | Store Penny Verify Modal | `FR-28` | Đã có |
| `UI-29` | Store Revenue Analytics | Screen | `/store/analytics` | `StoreRevenuePage`, `StoreAnalyticsPage` | `FR-32` | Đã có |
| `UI-29w` | Store Wallet & Payouts | Screen | `/store/analytics?tab=WALLET` | `StoreWalletPage` | `FR-28` | Đã có |
| `UI-29a` | Request Withdrawal ≥50k (dialog) | Dialog | Modal trên `UI-29w` | Withdrawal Request Modal | `FR-28` | Đã có |

### 3.4. Nhóm System Staff Workspace (`[SF 03]`)
| Mã UI | Tên Màn hình / Dialog | Loại | Route / Vị trí FE | Component FE thực tế | Mã FR gắn | Trạng thái |
|---|---|---|---|---|---|---|
| `UI-30` | Unassigned Warehouse Fleet | Screen | `/system-staff/devices?tab=UNASSIGNED` | `SystemStaffWorkspace`, `PlatformDevicesWorkspace` | `FR-29` | Đã có |
| `UI-30s` | Allocated Store Fleet | Screen | `/system-staff/devices?tab=ALLOCATED` | `PlatformDevicesWorkspace` | `FR-29` | Đã có |
| `UI-30a` | Generate Serial Batch (dialog) | Dialog | Portal `L1221` | Tạo Lô Nút Bấm Mới | `FR-29` | Đã có |
| `UI-30b` | CSV Bulk Import & Fix (dialog) | Dialog | Portal `L1508` | Nhập Lô Nút Bấm Từ CSV | `FR-29` | Đã có |
| `UI-30c` | Allocate Buttons to Store (dialog) | Dialog | Portal `L1306` | Cấp Phát Nút Cho Cửa Hàng | `FR-29` | Đã có |
| `UI-30d` | Factory Reset Device (dialog) | Dialog | Portal `L1439` | Khôi Phục Cài Đặt Gốc | `FR-29` | Đã có |
| `UI-31` | Hardware Warranty Queue | Screen | `/system-staff/warranty` | `SystemStaffWorkspace`, `WarrantyPanel` | `FR-23` | Đã có |
| `UI-31a` | Fault Group & Policy (dialog) | Dialog | Toggle `showPolicy` | Bảng Chính sách A/B/C/D & % cọc | `FR-23` | Đã có |
| `UI-31b` | Create Warranty Ticket (dialog) | Dialog | Toggle `showCreateForm` | Form tiếp nhận phiếu bảo hành | `FR-23` | Đã có |
| `UI-31c` | Approve 1-1 Replacement Swap (dialog) | Dialog | Confirm trên `WarrantyPanel` | `approveSwapTicketAsync` | `FR-23` | Đã có |
| `UI-31d` | Lock Device & Queue Refund (dialog) | Dialog | Confirm trên `WarrantyPanel` | `lockDeviceTicketAsync` | `FR-23, FR-19` | Đã có |
| `UI-31e` | Resolve / Reject Ticket (dialog) | Dialog | Confirm trên `WarrantyPanel` | `resolveTicketAsync`, `rejectTicketAsync` | `FR-23` | Đã có |
| `UI-32` | Returned Button Queue | Screen | `/system-staff/returns` | `SystemStaffWorkspace`, `ReturnInspectionPanel` | `FR-19` | Đã có |
| `UI-32a` | Inspect & Confirm Receipt (dialog) | Dialog | Portal `L407` `ReturnInspectionPanel` | Kiểm tra & Tiếp nhận Nút Trả | `FR-19` | Đã có |
| `UI-33` | Platform Device Templates | Screen | `/system-staff/templates` | `StoreDeviceTemplatesPage` | `FR-24` | Đã có |
| `UI-33a` | Create / Edit Template (dialog) | Dialog | Portal `L454` | Template Form Modal | `FR-24` | Đã có |
| `UI-33b` | Batch Deploy ≤100 Buttons (dialog) | Dialog | Portal `L629` | Batch Deploy Modal | `FR-24` | Đã có |

### 3.5. Nhóm Admin & Super Admin Governance (`[SF 04]`)
| Mã UI | Tên Màn hình / Dialog | Loại | Route / Vị trí FE | Component FE thực tế | Mã FR gắn | Trạng thái |
|---|---|---|---|---|---|---|
| `UI-40` | Admin Overview | Screen | `/admin/dashboard` | `AdminDashboard` (`OVERVIEW`) | `FR-32` | Đã có |
| `UI-48` | Platform Revenue Analytics | Screen | `/admin/dashboard?section=ANALYTICS` | `AdminDashboard` (`ANALYTICS`) | `FR-32` | Đã có |
| `UI-49` | Notification Governance | Screen | `/admin/dashboard?section=NOTIFICATIONS` | `AdminDashboard` (`NOTIFICATIONS`) | `FR-31` | Đã có |
| `UI-41` | Users & Platform RBAC | Screen | `/admin/dashboard?section=RBAC` | `AdminDashboard` (`RBAC`) | `FR-05` | Đã có |
| `UI-41a` | Grant / Revoke Platform Role (dialog) | Dialog | Modal trên `UI-41` | Nâng cấp từ `/role` sang `/platform-role` + Diff | `FR-05` | Đang lệch API cũ `/role` |
| `UI-41b` | Lock / Unlock User Confirm (dialog) | Dialog | Modal trên `UI-41` | `/admin/users/:id/toggle-status` | `FR-05` | Đã có |
| `UI-41c` | Entity Security Audit Drawer (dialog) | Dialog | Drawer trên `UI-41` / `UI-42` | Audit log lọc theo User/Store | `FR-05` | Thiếu UI |
| `UI-42` | Stores Moderation | Screen | `/admin/dashboard?section=STORES` | `AdminDashboard` (`STORES`) | `FR-09` | Đã có |
| `UI-42a` | Approve / Reject Store (dialog) | Dialog | Portal `L2315` `AdminDashboard` | Duyệt / Từ chối Store `PENDING` | `FR-09` | Đã có |
| `UI-42b` | Edit & Suspend Store (dialog) | Dialog | Modal trên `UI-42` | Đề xuất gắn `PATCH /admin/stores/:id` | `FR-09` | Thiếu UI; đang gọi nhầm `/reject` |
| `UI-43` | Admin eKYC Sessions | Screen | `/admin/identity` | `AdminIdentityPage` | `FR-07` | Đã code nhưng bị redirect ở `App.tsx:254` |
| `UI-43a` | Review IN_REVIEW Session (dialog) | Dialog | Modal trên `UI-43` | `AdminWorkflowDialog` (`/review`) | `FR-07` | Đã có trong `AdminIdentityPage` |
| `UI-43b` | Revoke KYC / Delete Session (dialog) | Dialog | Confirm trên `UI-43` | `AdminWorkflowDialog` (`/revoke`, `DELETE`) | `FR-07` | Đã có trong `AdminIdentityPage` |
| `UI-44s` | Store Subscription Plans | Screen | `/admin/dashboard?section=PLANS` | `AdminDashboard` (`PLANS`) | `FR-27` | Đã có |
| `UI-44a` | Create / Edit Store Plan (dialog) | Dialog | Modal trên `UI-44s` | `EditStorePlanModal` + Create Plan | `FR-27` | Đã có |
| `UI-44r` | Button Rental Packages | Screen | `/admin/dashboard?section=RENTALS` | `AdminDashboard` (`RENTALS`) | `FR-27` | Đã có |
| `UI-44b` | Create / Edit Rental Package (dialog) | Dialog | Modal/Form trên `UI-44r` | Create/Edit Rental Package | `FR-27` | Đã có |
| `UI-44d` | Admin Hardware Fleet | Screen | `/admin/dashboard?section=DEVICES` | `PlatformDevicesWorkspace` | `FR-29` | Đã có |
| `UI-44c` | Batch / CSV / Allocate / SKU (dialog) | Dialog | Portals `L1221..1508`, `L2380` | Batch, CSV, Allocate, Master Catalog SKU | `FR-29` | Đã có |
| `UI-44w` | Admin Warranty Queue | Screen | `/admin/dashboard?section=WARRANTY` | `WarrantyPanel` | `FR-23` | Đã có |
| `UI-44e` | Swap / Lock / Reject Ticket (dialog) | Dialog | Actions trên `UI-44w` | `WarrantyPanel` actions | `FR-23` | Đã có |
| `UI-45` | Rental Fulfillment Queue | Screen | `/admin/rental-activation` | `AdminRentalActivationPanel` | `FR-30` | Mới có ô nhập ID; thiếu bảng hàng đợi |
| `UI-45a` | Assign Store & Buttons (dialog) | Dialog | Modal trên `UI-45` | Đề xuất gắn `POST /admin/rentals/:id/assign-fulfillment` | `FR-30` | Thiếu UI (BE đã có) |
| `UI-45b` | Handover / Adjust Duration (dialog) | Dialog | Modal trên `UI-45` | `/handover`, `/activate`, `/adjust-duration` | `FR-30` | Mới có `/activate` + `CANCELLED` |
| `UI-46` | Store Payouts | Screen | `/admin/payouts` | `AdminPayoutsPage` | `FR-28` | Đã có |
| `UI-46a` | Single PayOS Payout & Sync (dialog) | Dialog | Modal trên `UI-46` | `AdminWorkflowDialog` (`/payout`, `/sync-payout`) | `FR-28` | Cần xóa action `'transfer'` cũ |
| `UI-46b` | Batch Payout & Credit Check (dialog) | Dialog | Modal trên `UI-46` | Batch PayOS Payout & Estimate Credit | `FR-28` | Đã có |
| `UI-46c` | Reject Withdrawal Reason (dialog) | Dialog | Modal trên `UI-46` | `AdminWorkflowDialog` (`/reject`) | `FR-28` | Đã có |
| `UI-47` | Refunds & Overpayments | Screen | `/admin/refunds` | `AdminRefundsPage`, `AdminRefundsWorkspace` | `FR-16, FR-19, FR-30` | Mới có `PaymentRefundObligation` |
| `UI-47a` | Order Refund Payout (dialog) | Dialog | Modal trên `UI-47` | Initiate PayOS Refund Payout & Node-3 Sync | `FR-16` | Đã có |
| `UI-47b` | Approve Deposit Refund (dialog) | Dialog | Modal/Tab trên `UI-47` | Đề xuất gắn `POST /rentals/refunds/:id/approve` | `FR-19` | Thiếu UI (BE đã có) |
| `UI-47c` | Confirm Deposit Payout (dialog) | Dialog | Modal/Tab trên `UI-47` | Đề xuất gắn `POST /admin/rentals/refunds/:id/confirm-payout` | `FR-19` | Thiếu UI (BE đã có) |
| `UI-47d` | Billing Overpayment & Excess (dialog) | Dialog | Tab/Modal trên `UI-47` | Đề xuất gắn `/admin/billing-overpayments/:id/resolve` & `/refund-excess` | `FR-30` | Thiếu UI (BE đã có) |

---

## 4. Ma trận Phân quyền Truy cập Màn hình (`R3 mục 4.3` — Khớp `ProtectedRoute` & `@Roles`)

Quy ước: `✓` = Có quyền truy cập · `✓ (R)` = Chỉ xem (Read-only), thao tác ghi bị chặn `403` · `✗ (403)` = Bị chặn, chuyển hướng `/403` hoặc `/login`.

| Nhóm UI | Guest | CUSTOMER | STORE_OWNER | SYSTEM_STAFF | ADMIN / SYSTEM_ADMIN | SUPER_ADMIN |
|---|---|---|---|---|---|---|
| `UI-00`, `UI-00a`, `UI-01` – `UI-06`, `UI-09` (Public & Auth) | ✓ | ✓ (redirect nếu đã login) | ✓ (redirect nếu đã login) | ✓ (redirect nếu đã login) | ✓ (redirect nếu đã login) | ✓ (redirect nếu đã login) |
| `UI-07` (`/403`) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `UI-08` – `UI-08d` (Profile, Security/Push, Logout, Bell) | ✗ (`/login`) | ✓ | ✓ | ✓ | ✓ | ✓ |
| `UI-08e`, `UI-08f`, `UI-10` – `UI-18` (Customer Portal) | ✗ (`/login`) | ✓ | ✗ (`403`) | ✗ (`403`) | ✗ (`403`) | ✗ (`403`) |
| `UI-20` – `UI-20e`, `UI-23` – `UI-29a` (Store Owner Portal) | ✗ (`/login`) | ✗ (`403`) | ✓ | ✗ (`403`) | ✗ (`403`) | ✗ (`403`) |
| `UI-21` – `UI-22b` (`/driver/deliveries`, `/driver/shifts`) | ✗ (`/login`) | ✗ (`403`) | ✓ | ✗ (`403`) | ✓ (`SYSTEM_ADMIN`) | ✓ |
| `UI-30` – `UI-33b` (System Staff Workspace) | ✗ (`/login`) | ✗ (`403`) | ✗ (`403`) | ✓ | ✗ (`403`) | ✗ (`403`) |
| `UI-40`, `UI-44d`, `UI-44w`, `UI-48`, `UI-49` (Admin Analytics, Fleet, Warranty) | ✗ (`/login`) | ✗ (`403`) | ✗ (`403`) | ✗ (`403`) | ✓ (`ADMIN`, `SYSTEM_ADMIN`) | ✓ |
| `UI-41` – `UI-42b` (RBAC, Store Governance) | ✗ (`/login`) | ✗ (`403`) | ✗ (`403`) | ✗ (`403`) | ✗ (`403`) | ✓ (`SUPER_ADMIN` only) |
| `UI-43` – `UI-44b` (`/admin/identity`, Plans, Packages) | ✗ (`/login`) | ✗ (`403`) | ✗ (`403`) | ✗ (`403`) | `✓ (R)` xem; mutation `403` | ✓ |
| `UI-45` – `UI-45b` (`/admin/rental-activation`) | ✗ (`/login`) | ✗ (`403`) | ✗ (`403`) | ✗ (`403`) | ✓ | ✓ |
| `UI-46` – `UI-46c` (`/admin/payouts`) | ✗ (`/login`) | ✗ (`403`) | ✗ (`403`) | ✗ (`403`) | `✓ (R)` xem; `payout`/`batch`/`reject` `403` | ✓ |
| `UI-47`, `UI-47a`, `UI-47c`, `UI-47d` (Payment Refund Payout, Confirm Payout, Overpayment) | ✗ (`/login`) | ✗ (`403`) | ✗ (`403`) | ✗ (`403`) | ✗ (`403`) | ✓ |
| `UI-47b` (Approve Deposit Refund) | ✗ (`/login`) | ✗ (`403`) | ✗ (`403`) | ✗ (`403`) | ✓ | ✓ |

---

## 5. Checklist tự kiểm tra theo tiêu chuẩn Report 3 / Report 4

- [x] **Mỗi hộp màn hình có mã `UI-xx` và gắn ít nhất 1 `FR-xx`**: Toàn bộ `155` node trải rộng `UI-00`–`UI-49` và các dialog `UI-xxa..f` đều gắn tối thiểu 1 mã `FR-01`–`FR-32`.
- [x] **Dialog / Popup phân biệt với màn hình**: Toàn bộ dialog/drawer đều dùng `dashed=1;dashPattern=6 4;` và nhãn `«dialog»` trong `.drawio`; dùng `<<dialog>> #line.dashed` trong PlantUML.
- [x] **Điểm vào (`●`)**: Cả 5 sơ đồ đều bắt đầu từ chấm đen đặc (`open application`, `scan button QR`, `link in verification email`, `link in reset email`, `notification/order/alert deep link`).
- [x] **Khớp ma trận phân quyền & `ProtectedRoute`**: Không có đường mũi tên nào dẫn vai trò không đủ quyền vào màn hình cấm; có mũi tên minh họa dẫn ra `UI-07 (/403)` khi truy cập URL sai quyền hoặc thao tác vượt cấp `SUPER_ADMIN`.
- [x] **Tên & Route khớp code**: Mọi route và tên modal (`CustomerHomePage` 7 portals, `StoreDevicesPage` portals, `PlatformDevicesWorkspace` CSV/Batch/Allocate/Reset, `WarrantyPanel` policy/create/swap/lock/resolve, `AdminDashboard` 9 sections, `/admin/identity`, `/admin/payouts`, `/admin/refunds`, `/admin/rental-activation`) phản ánh đúng 100% cấu trúc `Frontend/src/` và `Backend/src/`.
- [x] **Chú thích 1 câu & câu hỏi trả lời**: Đều được ghi đầy đủ trong từng file PlantUML, tiêu đề/caption cuối mỗi trang Draw.io và Bảng Mục 1 ở trên.
