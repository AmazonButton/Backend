/**
 * Links a freshly claimed/paired unassigned store button (rental_id IS NULL) to the
 * customer's oldest unfulfilled PENDING_HANDOVER rental at the same store and activates
 * that rental once all contracted buttons are attached. Leaves standalone claims
 * (when no matching PENDING_HANDOVER rental exists) untouched.
 */
export async function autoLinkPendingHandoverRentalInTx(
  tx: any,
  params: {
    buttonId: bigint;
    customerId: bigint;
    storeId: bigint | null;
    actorUserId?: bigint | null;
    trigger: 'BLE_CLAIM' | 'QR_PAIRING';
  },
): Promise<{ rentalId: bigint; activated: boolean } | null> {
  if (
    !params.storeId ||
    typeof tx?.$queryRawUnsafe !== 'function' ||
    typeof tx?.$executeRawUnsafe !== 'function'
  ) {
    return null;
  }

  const rentalRows: any[] = await tx.$queryRawUnsafe(
    `SELECT rental_id, rental_code, button_quantity, status
     FROM button_rentals
     WHERE customer_id = $1
       AND fulfillment_store_id = $2
       AND status IN ('PENDING_HANDOVER', 'PAID_PENDING_HANDOVER')
     ORDER BY created_at ASC, rental_id ASC
     FOR UPDATE;`,
    params.customerId,
    params.storeId,
  );

  if (!Array.isArray(rentalRows) || rentalRows.length === 0) {
    return null;
  }

  for (const row of rentalRows) {
    if (row?.rental_id == null) continue;
    const rentalId = BigInt(row.rental_id);
    const boundRows: any[] = await tx.$queryRawUnsafe(
      `SELECT COUNT(*)::int AS bound_count
       FROM iot_button
       WHERE rental_id = $1 AND button_id <> $2;`,
      rentalId,
      params.buttonId,
    );
    const boundCount = Number(boundRows?.[0]?.bound_count || 0);
    const requiredQty = Math.max(1, Number(row.button_quantity || 1));
    if (boundCount >= requiredQty) {
      continue;
    }

    await tx.$executeRawUnsafe(
      `UPDATE iot_button
       SET rental_id = $1,
           updated_at = NOW()
       WHERE button_id = $2;`,
      rentalId,
      params.buttonId,
    );

    const newBoundCount = boundCount + 1;
    const activated = newBoundCount >= requiredQty;
    if (activated) {
      await tx.$executeRawUnsafe(
        `UPDATE button_rentals
         SET status = 'ACTIVE',
             start_date = COALESCE(start_date, NOW()),
             effective_expires_at = NULL,
             paid_through = NULL,
             updated_at = NOW()
         WHERE rental_id = $1
           AND status IN ('PENDING_HANDOVER', 'PAID_PENDING_HANDOVER');`,
        rentalId,
      );

      if (tx.rentalAuditLog?.create) {
        await tx.rentalAuditLog.create({
          data: {
            actorType: 'CUSTOMER',
            actorUserId: params.actorUserId ?? null,
            action: 'HANDOVER_RENTAL',
            targetType: 'RENTAL',
            targetId: rentalId,
            beforeState: String(row.status),
            afterState: 'ACTIVE',
            correlationId: row.rental_code || null,
            metadata: {
              buttonIds: [params.buttonId.toString()],
              trigger: params.trigger,
              autoActivatedByPairing: true,
              boundCount: newBoundCount,
              requiredQty,
            },
          },
        });
      }
    }

    return { rentalId, activated };
  }

  return null;
}
