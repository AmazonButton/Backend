# Design Spec: Luồng Thuê Nút PayOS Với Hệ Thống (Click & Collect — Không Thêm Bảng ERD Mới)

**Ngày:** 2026-12-26  
**Phạm vi:** Backend (`src/rentals`, `src/stores`, `src/store-cash`, `src/billing-charges`) — **0 bảng ERD mới**  
**Trạng thái:** Chờ người dùng duyệt Spec trước khi lập Implementation Plan

---

## 1. Mục tiêu & Ràng buộc Nghiệp vụ

Khôi phục và hoàn thiện trọn vẹn luồng **Khách hàng đặt thuê nút trực tiếp với Hệ thống qua PayOS rồi ra Cửa hàng lấy nút (Click & Collect)**, tách bạch hoàn toàn dòng tiền với luồng thuê nộp tiền mặt tại quầy (`CASH_STORE`):

1. **Zero Schema Migration (0 bảng ERD mới)**: Tận dụng 100% các bảng & cột hiện có (`rental_packages`, `button_rentals`, `rental_deposits`, `billing_charges`, `billing_charge_lines`, `billing_payment_receipts`, `payment_transactions`, `iot_button`, `rental_returns`, `deposit_refunds`, `device_movements`, `rental_audit_logs`, `outbox_events`).
2. **Tách bạch dòng tiền giữa Hệ thống (`PAYOS`) và Cửa hàng (`CASH_STORE`)**:
   - **Thuê `PAYOS`**: Tiền cọc đi vào tài khoản PayOS Hệ thống. Cửa hàng chỉ giữ hộ kho nút (`ALLOCATED_TO_STORE`) và bàn giao nút hộ — **không trừ và không cộng `StoreWallet`**.
   - **Thuê `CASH_STORE`**: Giữ nguyên luồng hiện tại (Chủ cửa hàng tạo tại quầy, thu tiền mặt, cấn trừ `StoreWallet`).
3. **Hủy trước khi bàn giao (`POST /api/v1/rentals/:id/cancel`)**:
   - **Chưa thanh toán (`PENDING_PAYMENT`)**: Hủy link QR PayOS + hủy hợp đồng (`CANCELLED`), không phát sinh hoàn tiền.
   - **Đã thanh toán PayOS (`PENDING_HANDOVER`)**: Hủy hợp đồng (`CANCELLED`) + tạo `DepositRefund` (`PENDING_APPROVAL`, 100% `heldAmount`) + thông báo Customer / Store / Admin để Admin duyệt chi PayOS Payout về **STK nguồn PayOS** trên chứng từ (`BillingPaymentReceipt`).
4. **Trả nút & Kiểm định (`>= 72h` sau bàn giao — giữ nguyên hành vi hiện tại)**:
   - Sau tối thiểu `72 giờ` kể từ `start_date`, khách gửi yêu cầu trả nút → Store / `SYSTEM_STAFF` kiểm định Mức A/B/C/D qua `confirmReturnReceiptTx`: reset nút về Kho Nút Bấm Trống (`IN_PLATFORM_WAREHOUSE`, `UNASSIGNED`), ghi nhận phiếu trả `RECEIVED`, lưu khấu trừ % và ghi nhận `DepositRefund = REFUNDED` (`CASH_AT_CUSTOMER_...`) như hiện tại (không trừ ví Store, không kích hoạt PayOS Payout lúc trả nút).
5. **Ngoài phạm vi (YAGNI)**: Chưa sửa luồng đổi nút bảo hành 1-1 (`WarrantyModule` giữ nguyên hiện trạng).

---

## 2. Bản đồ Tái sử dụng ERD Hiện Tại

| Thành phần | Bảng / Cột sử dụng | Vai trò trong luồng `PAYOS` Click & Collect |
|---|---|---|
| Hợp đồng thuê | `button_rentals` (`payment_method = 'PAYOS'`, `fulfillment_store_id`, `status`, `start_date`, `deposit_amount`) | Lưu kênh thuê, Store khách chọn ra lấy (`pickupStoreId`), mốc kích hoạt tính 72h. |
| Kho nút bấm | `iot_button` (`inventory_state`, `custody_store_id`, `rental_id`, `customer_id`, `status`) | Nút có sẵn tại Store (`ALLOCATED_TO_STORE`, `rental_id IS NULL`) dùng để bàn giao tại quầy; khi trả reset về `IN_PLATFORM_WAREHOUSE` (`UNASSIGNED`). |
| Hóa đơn & Chứng từ thu | `billing_charges` (`RENTAL_INITIAL`), `billing_payment_receipts`, `payment_transactions` | Tạo QR PayOS, lưu chứng từ `PAID` kèm STK nguồn PayOS (`providerTransactionCode` / `counterAccount*`). |
| Sổ cọc & Hoàn cọc | `rental_deposits`, `deposit_refunds` | Giữ cọc hệ thống (`held_amount`); khi hủy đơn `PAYOS` đã trả tiền trước nhận nút thì tạo `DepositRefund` (`PENDING_APPROVAL` → `PENDING_PAYOUT` → `REFUNDED`). |

---

## 3. Luồng Chi tiết End-to-End & Quy tắc API

### 3.1. Xem danh sách Cửa hàng còn nút khả dụng (`GET /api/v1/stores`)
- `StoresService.listActiveStores` đếm thêm số nút sẵn sàng cho thuê tại mỗi Store (`custodyStoreId = storeId`, `inventoryState = 'ALLOCATED_TO_STORE'`, `rentalId = null`, `customerId = null`, `status != 'DISABLED'`) và trả về field `availableRentalButtonsCount: number` (và giữ cache TTL hợp lý hoặc invalidate khi giao/nhận/cấp phát nút).
- Frontend dựa vào `availableRentalButtonsCount >= buttonQuantity` để chỉ cho khách chọn các Store thực sự còn nút khi đặt thuê PayOS.

### 3.2. Đặt đơn thuê PayOS (`POST /api/v1/rentals/order`)
- Request DTO giữ `CreateRentalOrderDto` (tương thích ngược với toàn bộ unit/integration tests hiện có):
  - Nếu khách truyền `pickupStoreId` / `collectingStoreId`: kiểm tra Store đang `ACTIVE` **và** `countAvailableStoreButtonsForRental(storeId) >= buttonQuantity` (nếu thiếu trả `400 BadRequestException` nêu rõ số nút sẵn có ở cửa hàng đó).
  - Nếu khách chọn thanh toán `PAYOS` từ API người dùng và Store không đủ nút: chặn ngay ở bước tạo đơn để khách chọn Store khác, tránh trả tiền xong không có nút nhận.
  - Không khóa cứng serial `IoTButton` ở trạng thái `PENDING_PAYMENT` (tránh tình trạng mở QR rồi thoát làm đóng băng tồn kho Store).
  - Tạo `ButtonRental` (`status = 'PENDING_PAYMENT'`, `paymentMethod = 'PAYOS'`, `fulfillmentStoreId`) và `BillingCharge` (`purpose = 'RENTAL_INITIAL'`, `paymentMethod = 'PAYOS'`).

### 3.3. Tạo QR & Thanh toán PayOS (`POST /api/v1/rentals/:id/payment-requests` → Webhook)
- `RentalsService.createRentalPaymentRequest`:
  - Kiểm tra quyền sở hữu hợp đồng (`verifyRentalOwnership`).
  - Bắt buộc `rental.status === 'PENDING_PAYMENT'` (chặn `400` nếu đơn đã trả tiền `PENDING_HANDOVER`, `ACTIVE`, hoặc đã `CANCELLED`) và chặn nếu `rental.paymentMethod === 'CASH_STORE'` (đơn tại quầy không tạo QR PayOS).
  - Ủy quyền `BillingChargesService.createPayosPaymentRequestForCharge` tạo link PayOS idempotent (`orderCode` ổn định).
- Khi PayOS Webhook xác nhận `PAID` (`settleChargeAtomicTx`):
  - Cập nhật `BillingCharge = 'PAID'`, `ButtonRental.status = 'PENDING_HANDOVER'`, ghi sổ `RentalDeposit` (`collectedAmount`, `heldAmount`), lưu `BillingPaymentReceipt` kèm STK nguồn PayOS.
  - **Không cộng/trừ `StoreWallet`**.
  - Bắn WebSocket `RENTAL_PAYMENT_CONFIRMED` cho Customer, Store (`fulfillmentStoreId`) và Admin.

### 3.4. Khách hủy hợp đồng trước khi nhận nút (`POST /api/v1/rentals/:id/cancel`)
- **Trạng thái `PENDING_PAYMENT` (chưa thanh toán PayOS)**:
  - `cancelRentalBeforeHandoverTx` cập nhật `ButtonRental = 'CANCELLED'`, hủy các `BillingCharge` / `PaymentTransaction` `PENDING`.
  - Gọi `paymentsService.cancelRemotePayosLinksBestEffort` để đóng link QR trên PayOS.
  - Không tạo `DepositRefund`. Bắn `RENTAL_CANCELLED` cho Customer, Store (nếu có) và Admin.
- **Trạng thái `PENDING_HANDOVER` (đã thanh toán PayOS, chưa ra Store nhận nút)**:
  - `cancelRentalBeforeHandoverTx` cập nhật `ButtonRental = 'CANCELLED'`, nhả mọi nút giữ chỗ (nếu có) về `ALLOCATED_TO_STORE` (`INACTIVE`).
  - Tạo bản ghi `DepositRefund` (`refundCode = DRF-CANCEL-...`, `amount = heldAmount + paidRentAmount`, `status = 'PENDING_APPROVAL'`).
  - Bắn `RENTAL_CANCELLED` + thông báo cho Customer, Store (`fulfillmentStoreId`) và Admin (`emitToAdmin` + in-app notification).
- **Hoàn tiền PayOS Payout bởi Admin (`POST /api/v1/admin/rentals/refunds/:refundId/approve` → Payout Worker / Confirm)**:
  - `approveDepositRefundTx` khóa `rental_deposits` (`held_amount -> refund_reserved_amount`) và gọi `resolveRentalRefundTargetInTx` lấy STK nguồn PayOS từ `billing_payment_receipts` (hoặc STK khách hàng nếu có), đẩy sang `PENDING_PAYOUT` và tạo `OutboxEvent` `DEPOSIT_REFUND_APPROVED` để PayOS Payout Worker tự động chi trả (hoặc đối soát lại qua `/confirm-payout`).
  - Trường hợp chứng từ PayOS thiếu STK nguồn và khách chưa lưu `CustomerBankAccount`, `resolveRentalRefundTargetInTx` trả mã lỗi rõ (`REFUND_RECIPIENT_NOT_FOUND`) — và **chặn Store Owner gọi `POST /stores/:storeId/rentals/:rentalId/refund-deposit` lên đơn `PAYOS`** để Store không chi sai hoặc chạm vào dòng tiền hoàn cọc của Hệ thống.

### 3.5. Ra Store nhận nút & Kích hoạt (`POST /api/v1/stores/:storeId/rentals/:rentalId/handover-activate`)
- Khách đọc mã hợp đồng tại Store đã chọn (`fulfillmentStoreId = storeId`).
- Store xem `GET /stores/:storeId/rentals/:rentalId/handover-preview` (đã mở cho cả `STORE_OWNER` và `SYSTEM_STAFF` chỉ xem).
- Store chọn serial nút `ALLOCATED_TO_STORE` và gọi `handoverAndActivateStoreRental` (chỉ `STORE_OWNER`):
  - Kiểm tra hợp đồng phải đang `PENDING_HANDOVER` và đã có dòng `DEPOSIT` `PAID` trong `billing_charges`.
  - Chuyển nút sang `IN_CUSTOMER_CUSTODY` (`ACTIVE`, `canOrder = true`), cập nhật `ButtonRental.status = 'ACTIVE'`, `startDate = now` (bắt đầu tính mốc 72h). **Không đụng `StoreWallet`**.

### 3.6. Chặn chéo kênh tại Store Cash (`StoreCashRepository`) & Hoàn cọc
- Trong `StoreCashRepository.issueCashVoucher` và `StoreCashRepository.collect`: ngoài chặn `charge.status === 'PAID'` (`CHARGE_ALREADY_PAID_ONLINE`), chặn thêm khi `charge.payment_method === 'PAYOS' && charge.payment_link_id && charge.checkout_url` đã khởi tạo QR PayOS (`CHARGE_HAS_ACTIVE_PAYOS_LINK`), đảm bảo Store không phát hành voucher/thu tiền mặt đè lên phiên thanh toán QR PayOS đang mở.
- Trong `RentalsRepository.refundStoreDepositTx`: giữ nguyên tách nhánh hiện có — `CASH_STORE` hoàn tiền mặt ngay (`REFUNDED`), còn `PAYOS` đi theo luồng trích STK nguồn `resolveRentalRefundTargetInTx` → `PENDING_PAYOUT` không chạm `StoreWallet`.
- Trong `RentalsService.createRentalPaymentRequest`: chặn `400` nếu `rental.paymentMethod === 'CASH_STORE'` hoặc `rental.status !== 'PENDING_PAYMENT'`.

### 3.7. Trả nút sau tối thiểu 72 giờ (`ACTIVE` → `RETURN_IN_TRANSIT` → `RETURNED`)
- Giữ nguyên **100%** cơ chế đã thống nhất:
  - Khóa cứng `>= 72 giờ` trong `createReturnRequestTx` & `createDeviceReturnRequestTx`.
  - Khi nhận trả (`confirmReturnReceiptTx`), nút reset sạch về `IN_PLATFORM_WAREHOUSE` (`UNASSIGNED`), ghi nhận mức hư hỏng (A/B/C/D), lưu `DepositRefund = REFUNDED` (`CASH_AT_CUSTOMER_...`) không trừ `StoreWallet` và không phát lệnh PayOS Payout.

---

## 4. Rủi ro & Biện pháp Phòng ngừa

1. **Hết nút ngay lúc khách vừa trả PayOS xong (race giữa 2 khách cùng đặt 1 Store còn 1 nút)**:
   - Giao dịch Webhook vẫn ghi nhận tiền cọc vào `RentalDeposit` (`PENDING_HANDOVER`) an toàn, không mất tiền của khách.
   - Admin có thể cấp thêm nút cho Store (`POST /devices/allocate`) hoặc gán Store khác (`POST /admin/rentals/:id/assign-fulfillment`), hoặc khách hủy hợp đồng ở `PENDING_HANDOVER` để nhận 100% hoàn cọc PayOS.
2. **Tương thích các bài test & luồng cũ**:
   - Giữ `pickupStoreId` là `@IsOptional()` trên `CreateRentalOrderDto` khi gọi nội bộ/service trong các suite test cũ, nhưng kiểm tra tồn kho Store ngay khi có `pickupStoreId` (và trả lỗi rõ ràng qua API controller hoặc service nếu `PAYOS` chọn Store hết nút).
3. **Tính toàn vẹn cache**:
   - Khi giao nút (`handover`), cấp phát (`allocate`), factory reset, hoặc nhận trả nút (`confirmReturnReceipt`), xóa cache danh sách Store (`stores:active_page1_20` / `stores:`) để `availableRentalButtonsCount` phản ánh đúng tồn kho mới nhất.
