# Web OTA Soft-Revoke & IoT Telemetry `ipAddress` / `firmwareVersion` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Align `OtaRelease` soft-revoke (`active`, `revokedAt`) and extend `POST /api/v1/iot/telemetry` + `IoTButton` + `DevicesService.formatButton()` with `ipAddress` and `firmwareVersion` so Android/Web clients can prefill `http://<ipAddress>` without relying on `.local` mDNS.

**Architecture:**
1. Extend PostgreSQL via additive migration `20261130020000_ota_soft_revoke_and_button_ip_fw`: add `active` + `revoked_at` to `ota_releases`, and `ip_address` + `firmware_version` to `iot_button`.
2. Update `DevicesRepository` and `DevicesService` so `DELETE /api/v1/devices/ota/releases/:id` performs soft-revoke (`active = false`, `revokedAt = new Date()`), `GET /api/v1/devices/ota/releases` filters `active: true`, and `formatOtaRelease` includes `active`.
3. Extend `IotTelemetryDto` with optional validated `ipAddress` (`<= 64` chars) and `firmwareVersion` (`<= 100` chars), persist them in `IotService.handleTelemetry` on `iot_button`, and expose `ipAddress` / `firmwareVersion` in `DevicesService.formatButton()`.

**Tech Stack:** NestJS 10, Prisma 5, PostgreSQL 16, `class-validator`, `tsx`.

**Spec:** `c:/Users/ttphatt_2403/Downloads/BE_OTA_HANDOFF.md`

## Global Constraints
- Additive-only PostgreSQL migration (`ADD COLUMN IF NOT EXISTS`) safe for zero-downtime multi-instance rollout.
- Maintain strict `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })` compatibility in `IotTelemetryDto`.
- Never expose `hmacSecret` in `formatButton()`.

## Review Focus
- `IotTelemetryDto` must accept `{ battery, voltage, rssi }` alone (backward-compatible) AND `{ battery, voltage, rssi, ipAddress, firmwareVersion }`, while rejecting oversized/non-string `ipAddress` or `firmwareVersion`.
- `IotService.handleTelemetry` must persist `ipAddress` and `firmwareVersion` onto `iot_button` even when `battery` is omitted or normal (`>= 20%`).
- `DELETE /api/v1/devices/ota/releases/:id` must set `active = false` and `revokedAt`, exclude revoked releases from `GET /api/v1/devices/ota/releases`, and return `404` when revoking an already-revoked or missing release.

---

### Task 1: Schema, Migration & Failing TDD Tests (RED)
- **Files:**
  - Modify: `prisma/schema.prisma`
  - Create: `prisma/migrations/20261130020000_ota_soft_revoke_and_button_ip_fw/migration.sql`
  - Modify: `tests/device-ota-releases.spec.ts`
  - Create: `tests/iot-telemetry-ota-fields.spec.ts`
- [ ] **Step 1:** Update `prisma/schema.prisma` and create additive SQL migration, then run `npx prisma generate`.
- [ ] **Step 2:** Update `tests/device-ota-releases.spec.ts` for `active` / soft-revoke and write `tests/iot-telemetry-ota-fields.spec.ts` for `ipAddress` / `firmwareVersion` DTO + `IotService.handleTelemetry` + `DevicesService.formatButton()`.
- [ ] **Step 3:** Run both test files and verify expected RED failures.

### Task 2: Production Implementation (GREEN)
- **Files:**
  - Modify: `src/devices/devices.repository.ts`
  - Modify: `src/devices/devices.service.ts`
  - Modify: `src/iot/dto/iot-telemetry.dto.ts`
  - Modify: `src/iot/iot.service.ts`
- [ ] **Step 1:** Update `DevicesRepository` (`listOtaReleases` where `active: true`, `deleteOtaRelease` soft-revoke `active: false, revokedAt`) and `DevicesService` (`formatOtaRelease` + `formatButton` `ipAddress`/`firmwareVersion`).
- [ ] **Step 2:** Update `IotTelemetryDto` and `IotService.handleTelemetry` to validate and persist `ipAddress` and `firmwareVersion`.

### Task 3: Full Verification, Handoff & 3-Server Deploy
- **Files:**
  - Modify: `SESSION_HANDOFF.md`
- [ ] **Step 1:** Run `tests/device-ota-releases.spec.ts`, `tests/iot-telemetry-ota-fields.spec.ts`, `tests/device-credentials.spec.ts`, `tests/http-contract-validation.spec.ts`, and `npx tsc --noEmit --incremental false`.
- [ ] **Step 2:** Update `SESSION_HANDOFF.md`, commit, push to `origin/main`, deploy to Render Node-1, Render Node-2, and AWS EC2 Node-3 (including `migrate:deploy`), and verify live.
