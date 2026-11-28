# Algorithm Flowcharts & Pseudocode (`[ALG 01]` – `[ALG 05]`) — Report 4 (Mục 3.3)

Tài liệu đặc tả **5 thuật toán cốt lõi nhiều nhánh** (không vẽ cho logic CRUD) khớp 1-1 giữa **Mã nguồn Backend/Edge**, **Pseudocode đánh số dòng**, và **5 sơ đồ Flowchart (UML Activity chuẩn)** trong `BRD/ERD_Level_3_Editable.drawio` (Tab `013`–`017`) và `docs/diagrams/alg-01..05.puml`.

- **Câu hỏi sơ đồ trả lời**: *Thuật toán xử lý theo các bước nào, rẽ nhánh lỗi / đầu vào xấu và vòng lặp ra sao?*
- **Đối tượng sử dụng**: Lập trình viên Backend/Edge, Reviewer kỹ thuật (Report 4 Mục 3.3).

---

## Tổng quan 5 Thuật toán (`ALG-01` – `ALG-05`)

| Tab Draw.io | File PlantUML (`/docs/diagrams`) | Vị trí Class / Component Backend | Độ phức tạp | Chú thích 1 câu dưới hình (Figure Caption) |
|---|---|---|---|---|
| **Tab `013`: `[ALG 01] IoT HMAC & Button Event`** | `docs/diagrams/alg-01-iot-hmac-event.puml` | `HmacAuthGuard` + `IotService.handleEvent` (`src/common/guards/hmac-auth.guard.ts`, `src/iot/iot.service.ts`) | $O(1)$ per click (DB index lookup + row lease) | *Algorithm 1 (VerifyHmacAndHandleButtonEvent): step numbers match R4 section 3.3 pseudocode; invalid signature, replay, debounce, and order rejection branches terminate cleanly.* |
| **Tab `014`: `[ALG 02] Goong 5km Delivery Eligibility`** | `docs/diagrams/alg-02-delivery-5km-eligibility.puml` | `DeliveryEligibilityService.evaluateQuote` (`src/orders/delivery-eligibility.service.ts`) | $O(1)$ cache hit / 1 HTTP call (6s timeout) | *Algorithm 2 (EvaluateDeliveryDistanceEligibility): step numbers match R4 section 3.3 pseudocode; cache-hit bypass, missing coordinates, and unreachable-route branches terminate cleanly.* |
| **Tab `015`: `[ALG 03] Edge LB & 3-Way Failover`** | `docs/diagrams/alg-03-edge-weighted-failover.puml` | `CloudflareWorker.fetch` (`cloudflare-worker/worker.js`) | $O(K)$ với $K \le 3$ node | *Algorithm 3 (DirectorWeightedFailoverDispatch): step numbers match R4 section 3.3 pseudocode; CORS preflight, 30s node cooldown, failover loop, and 503 exhaustion branch are explicit.* |
| **Tab `016`: `[ALG 04] Deadlock-Free Stock Lock`** | `docs/diagrams/alg-04-deadlock-free-stock-lock.puml` | `OrdersRepository.createOrderFallbackTx` (`src/orders/orders.repository.ts`) | $O(m \log m)$ với $m$ là số SKU duy nhất | *Algorithm 4 (DeadlockFreeOrderStockReservation): step numbers match R4 section 3.3 pseudocode; canonical sorted product lock order prevents AB/BA deadlocks under concurrent orders.* |
| **Tab `017`: `[ALG 05] Penny 2k Bank Verify & Refund`** | `docs/diagrams/alg-05-bank-penny-verification.puml` | `CustomerBankPennyVerificationService` (`src/customers/customer-bank-penny-verification.service.ts`) | $O(1)$ per webhook event | *Algorithm 5 (RecordInboundPennyVerificationEvidence): step numbers match R4 section 3.3 pseudocode; missing provider ref, payload conflict, and masked source-account branches never leak unverified activation.* |

---

## Algorithm 1 — `VerifyHmacAndHandleButtonEvent` (`ALG-01`)
- **Component & Code**: `HmacAuthGuard.canActivate()` (`src/common/guards/hmac-auth.guard.ts`) + `IotService.handleEvent()` (`src/iot/iot.service.ts`)
- **Input**: `headers (x-device-id, x-timestamp, x-nonce, x-signature)`, `body (eventType, requestId, battery, rssi)`
- **Output**: JSON ack (`DEVICE_HEARTBEAT_ACK` | `ORDER_CANCELLED` | created `orderId`) hoặc ngoại lệ HTTP `400/401/403/409/500`.

```text
if any required header or requestId is missing OR |now - timestamp| > 300s then
    throw HTTP 400/401 (Invalid headers or clock drift)
1   button <- findByDeviceId(deviceId)
    expectedSig <- HMAC_SHA256(button.hmacSecret, deviceId, timestampStr, nonce, JSON(body))
    if button is null OR button.status != ACTIVE OR !safeCompare(signature, expectedSig) then
        throw HTTP 401/403/404 (INVALID_SIGNATURE / inactive device)
2   consumed <- consumeDeviceNonce(deviceId, nonce)
    if consumed == false then
        throw HTTP 409 REPLAY_DETECTED
3   reqKey <- deviceId + ":" + requestId
    if reqKey in processedRequests OR reqKey in inFlightRequests OR eventType == "HEARTBEAT" then
        return cached orderId or DEVICE_HEARTBEAT_ACK
4   if (now - deviceCooldowns[deviceId]) < 2500 ms then
        return BUTTON_DEBOUNCE_ACTIVE (retryAfterMs)
5   if eventType == "CANCEL" then
        return cancelOrder if pendingOrder.age <= 60s else CANCEL_WINDOW_EXPIRED
6   Acquire lease row in iot_idempotency_keys (status = 'PROCESSING', lease_token, locked_until = NOW() + 30s)
7   orderResult <- ordersService.handleButtonEvent(button, body)
    if order creation throws err then
        if err.code in NO_RESIDUE_ERRORS then delete lease row else mark status = 'FAILED'
        rethrow err
8   Update iot_idempotency_keys SET status = 'COMPLETED', order_id = orderResult.orderId WHERE lease_token matches
    cache reqKey -> orderResult; return orderResult
```

---

## Algorithm 2 — `EvaluateDeliveryDistanceEligibility` (`ALG-02`)
- **Component & Code**: `DeliveryEligibilityService.evaluateQuote()` & `fetchGoongDistanceMeters()` (`src/orders/delivery-eligibility.service.ts`)
- **Input**: `userId`, `customerId`, `deviceId`, `store (lat, lng)`, `addressIdRaw`, `maxDist = 5000 m`, `vehicle = 'bike'`
- **Output**: `DeliveryQuoteResult { eligible, distanceMeters, maxDistanceMeters: 5000, shippingFee: 0, reasonCode }`

```text
1   checkQuoteRateLimit(userId + ":" + deviceId + ":" + addressIdRaw)
    if requests > 30 within 60s window then
        throw HTTP 400 QUOTE_RATE_LIMIT_EXCEEDED
2   Load CustomerAddress(addressIdRaw); validate address.customerId == customerId and finite lat/lng bounds
    if unauthorized OR missing/invalid store or address coordinates then
        throw HTTP 403 DELIVERY_ADDRESS_ACCESS_DENIED or HTTP 400 *_COORDINATES_MISSING
3   cacheKey <- buildCacheKey(storeId, addressId, storeCoords, addrCoords, "bike")
    d <- getCachedDistance(memoryCache, redisCache, cacheKey)
    if d == null (cache miss) then
4       Verify GOONG_API_KEY; GET Goong Distance Matrix V2 (timeout = 6000 ms)
        if HTTP non-2xx OR timeout OR element.status != "OK" OR invalid distance then
            throw HTTP 422 DELIVERY_ROUTE_NOT_FOUND or HTTP 503 DELIVERY_DISTANCE_UNAVAILABLE
5       d <- element.distance.value
        setCachedDistance(cacheKey, d, TTL = 900s)
6   eligible <- (d <= 5000)
    reasonCode <- eligible ? null : "ADDRESS_OUTSIDE_DELIVERY_AREA"
7   return { eligible, distanceMeters: d, maxDistanceMeters: 5000, shippingFee: 0, reasonCode }
```

---

## Algorithm 3 — `DirectorWeightedFailoverDispatch` (`ALG-03`)
- **Component & Code**: `export default { async fetch(request, env, ctx) }` (`cloudflare-worker/worker.js`)
- **Input**: HTTP `request`, Origins `{ N1 Render, N2 Render, N3 AWS }`, in-isolate `unhealthyOriginUntil` map
- **Output**: Proxied upstream `Response` with `X-Cluster-Node`, `X-Cluster-Role`, `X-Cluster-Attempt` headers, or `204` / `503 CLUSTER_UNAVAILABLE`

```text
if request.method == "OPTIONS" then
    return HTTP 204 CORS Preflight (< 10 ms)
1   if path in PAYOUT_STATIC_IP_ROUTES then candidateOrigins <- [N3, N1, N2]
    else if path in THIRD_PARTY_ROUTES then candidateOrigins <- [N1, N3, N2]
    else draw rand in [0,100): <50 -> [N1,N2,N3]; <85 -> [N2,N1,N3]; else [N3,N1,N2]  // 50/35/15%
2   ordered <- prioritizeHealthyOrigins(candidateOrigins, now)
    forward client IP headers & clone bodyBuffer; attempt <- 0
3   while attempt < ordered.length do
4       origin <- ordered[attempt]
        attach cf.cacheTtl = 60 iff GET & !hasAuth & path in EXACT_CACHEABLE_ROUTES
5       res <- fetch(origin + path, { body: bodyBuffer.slice(0), timeout: 12000 ms })
6       if network error/timeout OR status in [502..599] OR cf-mitigated/render-hibernate/non-JSON 429 then
            unhealthyOriginUntil[origin] <- now + 30000 ms
            attempt <- attempt + 1
        else
            clear unhealthyOriginUntil[origin]
7           attach CORS & X-Cluster-Node / X-Cluster-Role / X-Cluster-Attempt headers
            return res
return HTTP 503 CLUSTER_UNAVAILABLE ("All origins failed")
```

---

## Algorithm 4 — `DeadlockFreeOrderStockReservation` (`ALG-04`)
- **Component & Code**: `OrdersRepository.createOrderFallbackTx()` (`src/orders/orders.repository.ts`)
- **Input**: `button (buttonId, storeId, customerId, buttonProducts[])`, `paymentMethod`, `shippingFee`, `iotRequestId`
- **Output**: Committed `orderId` (`BigInt`) với tồn kho đã giữ (`reserved_quantity`) và snapshot giá, hoặc rollback `400/403`

```text
1   BEGIN TRANSACTION
    if existing order with (buttonId, iotRequestId) exists then return existing.orderId
    Lock iot_button FOR UPDATE and button_rentals FOR UPDATE
    if button inactive / !can_order / rental != ACTIVE / rental expired / store !ACTIVE / sub expired / customer BLOCKED then
        ROLLBACK & throw HTTP 400/403 Eligibility / Subscription / Block error
2   For each item in buttonProducts: load active Product + clamped ProductDiscount (% or amount)
    total <- subtotal - totalDiscount + shippingFee
    if any SKU != ACTIVE OR total < 2000 VND then
        ROLLBACK & throw HTTP 400 Inactive SKU or ORDER_TOTAL_BELOW_MINIMUM
3   sortedIds <- sortAscending(unique(buttonProducts.productId)); i <- 0
4   while i < sortedIds.length do
5       pId <- sortedIds[i]
        SELECT product WHERE product_id = pId FOR UPDATE
        inv <- SELECT inventory WHERE product_id = pId FOR UPDATE
6       if inv missing OR (inv.quantity_on_hand - inv.reserved_quantity) < requiredQty[pId] then
            ROLLBACK & throw HTTP 400 Insufficient stock
        UPDATE inventory SET reserved_quantity = reserved_quantity + requiredQty[pId]
        i <- i + 1
7   INSERT orders, order_item price snapshots & ORDER_CREATED status history
8   COMMIT TRANSACTION; return orderId
```

---

## Algorithm 5 — `RecordInboundPennyVerificationEvidence` (`ALG-05`)
- **Component & Code**: `CustomerBankPennyVerificationService.processPayosVerificationWebhook()` & `recordInboundPaymentEvidence()` (`src/customers/customer-bank-penny-verification.service.ts`)
- **Input**: PayOS webhook `body (code, data, signature)`, `rawBody`, `PAYOS_CHECKSUM_KEY`, registered `bankAccount`
- **Output**: Kết quả đối soát & sổ hoàn tiền (`VERIFIED` | `FAILED_MISMATCH` | `PENDING_SOURCE_EVIDENCE` | `UNREF_OBS`)

```text
1   Verify HMAC-SHA256(body.data, signature) using verifyWebhookSignature + timingSafeEqual(rawBody) fallback
    if !isValid OR body.code != "00" OR (data.code present and != "00") OR !isPositiveInt(amount) then
        throw HTTP 400 Invalid signature/amount or ignore non-success status
2   Lookup verification session by orderCode; rawRef <- trim(data.reference)
    if rawRef is empty then
        Store isolated observation UNREF_OBS_* (FLAGGED_MISSING_PROVIDER_REF, zero refund obligation); return
3   existingTx <- findInboundTransaction(PAYOS, PAYOS_WEBHOOK, rawRef)
    if existingTx exists then
        Compare 4 invariants (amount, sourceBankBin, sourceAccountHash, sessionId)
        return Idempotent OK or flag FLAGGED_CONFLICTING_DUPLICATE_PAYLOAD
4   Extract counterAccountBankId & counterAccountNumber; isMasked <- sourceAccountNumber.includes("*")
5   if !normalizeBankBin(sourceBankBin) OR !sourceAccountNumber OR isMasked then
        Set session = PENDING_SOURCE_EVIDENCE & queue PENDING_MANUAL_REFUND; return
6   Compute SHA-256 sourceAccountHash & AES-256-GCM encrypted vault; compare with registered account & amount == 2000
7   if bank match AND amount == 2000 then mark bankAccount & session VERIFIED else mark FAILED_MISMATCH
    Create auto-refund obligation for actual received amount; return result
```
