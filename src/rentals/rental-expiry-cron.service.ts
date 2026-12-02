import { Injectable, Logger, Inject, Optional } from '@nestjs/common';
import { DashboardCacheService } from '../common/cache/dashboard-cache.service';
import { invalidateRentalMutationCaches } from './rental-cache-invalidation';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EventsGateway } from '../websocket/events.gateway';

@Injectable()
export class RentalExpiryCronService {
  private readonly logger = new Logger(RentalExpiryCronService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Optional() @Inject(DashboardCacheService) private readonly cacheService?: DashboardCacheService,
    @Optional() @Inject(NotificationsService) private readonly notificationsService?: NotificationsService,
    @Optional() @Inject(EventsGateway) private readonly eventsGateway?: EventsGateway,
  ) {}

  @Cron('*/10 * * * *')
  async handleCron() {
    this.logger.log('Starting automated rental and store subscription expiration check...');
    const rentalResult = await this.processExpiredRentals(50);
    const expiringSoonResult = await this.processExpiringSoonRentals(50);
    const overdueResult = await this.processOverdueRentals(50);
    const subResult = await this.processExpiredStoreSubscriptions(50);
    this.logger.log(
      `Completed expiration check: ${rentalResult.processedCount} rentals expired, ${expiringSoonResult.notifiedCount} expiring soon, ${overdueResult.notifiedCount} overdue, ${subResult.processedCount} store subscriptions expired.`,
    );
  }

  async processExpiredRentals(batchSize: number = 50) {
    const now = new Date();
    const limit = Math.max(1, Math.min(200, batchSize));

    const result = await this.prisma.$transaction(async (tx) => {
      // 1. Lock expired ACTIVE rentals with SKIP LOCKED to avoid concurrency collisions across workers
      const expiredRentals = await tx.$queryRawUnsafe<Array<{
        rental_id: bigint;
        rental_code: string;
        customer_id: bigint;
        effective_expires_at: Date;
        status: string;
      }>>(
        `SELECT rental_id, rental_code, customer_id, effective_expires_at, status
         FROM button_rentals
         WHERE status = 'ACTIVE'
           AND effective_expires_at <= $1
         ORDER BY effective_expires_at ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED`,
        now,
        limit,
      );

      if (!expiredRentals || expiredRentals.length === 0) {
        return { processedCount: 0, expiredRentalIds: [] };
      }

      const expiredRentalIds: string[] = [];

      for (const r of expiredRentals) {
        // Update rental to EXPIRED
        await tx.$executeRawUnsafe(
          `UPDATE button_rentals
           SET status = 'EXPIRED', updated_at = NOW()
           WHERE rental_id = $1 AND status = 'ACTIVE'`,
          r.rental_id,
        );

        // Lock and disable all buttons assigned to this rental
        await tx.$executeRawUnsafe(
          `UPDATE iot_button
           SET can_order = false, updated_at = NOW()
           WHERE rental_id = $1`,
          r.rental_id,
        );

        // Write Audit Log
        if ((tx as any).rentalAuditLog) {
          await (tx as any).rentalAuditLog.create({
            data: {
              actorType: 'SYSTEM',
              actorUserId: null,
              action: 'RENTAL_EXPIRED',
              targetType: 'RENTAL',
              targetId: r.rental_id,
              beforeState: 'ACTIVE',
              afterState: 'EXPIRED',
              correlationId: r.rental_code,
              reason: 'Automatic expiration upon reaching effective_expires_at',
              metadata: {
                effectiveExpiresAt: r.effective_expires_at,
                expiredAt: now,
              },
            },
          });
        }

        // Publish Outbox event for Customer Notification
        await tx.outboxEvent.create({
          data: {
            eventType: 'RENTAL_EXPIRED',
            payload: {
              rentalId: r.rental_id.toString(),
              rentalCode: r.rental_code,
              customerId: r.customer_id.toString(),
              effectiveExpiresAt: r.effective_expires_at,
            },
            status: 'PENDING',
          },
        });

        expiredRentalIds.push(r.rental_id.toString());
      }

      return {
        processedCount: expiredRentalIds.length,
        expiredRentalIds,
      };
    });
    for (const id of result.expiredRentalIds) {
      try {
        const rental = await this.prisma.buttonRental.findUnique({
          where: { rentalId: BigInt(id) },
          include: { customer: true },
        });
        if (rental?.customerId) {
          this.eventsGateway?.emitToCustomer(rental.customerId.toString(), 'RENTAL_EXPIRED', {
            rentalId: rental.rentalId.toString(),
            rentalCode: rental.rentalCode,
            status: 'EXPIRED',
            effectiveExpiresAt: rental.effectiveExpiresAt?.toISOString?.() ?? null,
          });
        }
        if (this.cacheService) {
          await invalidateRentalMutationCaches(this.cacheService, rental?.customer?.userId, [rental?.fulfillmentStoreId]);
        }
      } catch { /* Expiry was committed; the next read/WS emit must not fail cron. */ }
    }
    return result;
  }

  async processExpiringSoonRentals(batchSize: number = 50) {
    const now = new Date();
    const threeDaysFromNow = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
    const periodRef = now.toISOString().slice(0, 10);

    const rentals = await this.prisma.buttonRental.findMany({
      where: {
        status: 'ACTIVE',
        effectiveExpiresAt: {
          gt: now,
          lte: threeDaysFromNow,
        },
      },
      include: { customer: true },
      take: batchSize,
    });

    let notifiedCount = 0;
    for (const rental of rentals) {
      if (!rental.customerId || !rental.effectiveExpiresAt) continue;
      const daysLeft = Math.max(
        1,
        Math.ceil((rental.effectiveExpiresAt.getTime() - now.getTime()) / (24 * 60 * 60 * 1000)),
      );
      if (rental.customer?.userId && this.notificationsService) {
        await this.notificationsService
          .dispatchRentalEventNotification({
            eventType: 'RENTAL_EXPIRING_SOON',
            userId: rental.customer.userId,
            rentalCode: rental.rentalCode,
            expiresAt: rental.effectiveExpiresAt,
            periodRef,
            channel: 'IN_APP',
          })
          .catch(() => {});
      }
      this.eventsGateway?.emitToCustomer(rental.customerId.toString(), 'RENTAL_EXPIRING_SOON', {
        rentalId: rental.rentalId.toString(),
        rentalCode: rental.rentalCode,
        status: rental.status,
        daysLeft,
        effectiveExpiresAt: rental.effectiveExpiresAt.toISOString(),
      });
      notifiedCount += 1;
    }

    return { notifiedCount };
  }

  async processOverdueRentals(batchSize: number = 50) {
    const now = new Date();
    const oneDayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const periodRef = now.toISOString().slice(0, 10);

    const rentals = await this.prisma.buttonRental.findMany({
      where: {
        status: 'EXPIRED',
        effectiveExpiresAt: {
          lte: oneDayAgo,
        },
      },
      include: { customer: true },
      take: batchSize,
    });

    let notifiedCount = 0;
    for (const rental of rentals) {
      if (!rental.customerId || !rental.effectiveExpiresAt) continue;
      const overdueDays = Math.max(
        1,
        Math.floor((now.getTime() - rental.effectiveExpiresAt.getTime()) / (24 * 60 * 60 * 1000)),
      );
      if (rental.customer?.userId && this.notificationsService) {
        await this.notificationsService
          .dispatchRentalEventNotification({
            eventType: 'RENTAL_OVERDUE',
            userId: rental.customer.userId,
            rentalCode: rental.rentalCode,
            overdueDays,
            periodRef,
            channel: 'IN_APP',
          })
          .catch(() => {});
      }
      this.eventsGateway?.emitToCustomer(rental.customerId.toString(), 'RENTAL_OVERDUE', {
        rentalId: rental.rentalId.toString(),
        rentalCode: rental.rentalCode,
        status: rental.status,
        overdueDays,
        effectiveExpiresAt: rental.effectiveExpiresAt.toISOString(),
      });
      notifiedCount += 1;
    }

    return { notifiedCount };
  }

  async processExpiredStoreSubscriptions(batchSize: number = 50) {
    const now = new Date();
    const limit = Math.max(1, Math.min(200, batchSize));

    return this.prisma.$transaction(async (tx) => {
      const expiredSubs = await tx.$queryRawUnsafe<Array<{
        subscription_id: bigint;
        store_id: bigint;
        end_date: Date;
        status: string;
      }>>(
        `SELECT subscription_id, store_id, end_date, status
         FROM store_subscriptions
         WHERE status = 'ACTIVE'
           AND end_date <= $1
         ORDER BY end_date ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED`,
        now,
        limit,
      );

      if (!expiredSubs || expiredSubs.length === 0) {
        return { processedCount: 0, expiredSubscriptionIds: [] };
      }

      const expiredSubscriptionIds: string[] = [];

      for (const sub of expiredSubs) {
        await tx.$executeRawUnsafe(
          `UPDATE store_subscriptions
           SET status = 'EXPIRED', updated_at = NOW()
           WHERE subscription_id = $1 AND status = 'ACTIVE'`,
          sub.subscription_id,
        );

        await tx.outboxEvent.create({
          data: {
            eventType: 'STORE_SUBSCRIPTION_EXPIRED',
            payload: {
              subscriptionId: sub.subscription_id.toString(),
              storeId: sub.store_id.toString(),
              endDate: sub.end_date,
            },
            status: 'PENDING',
          },
        });

        expiredSubscriptionIds.push(sub.subscription_id.toString());
      }

      return {
        processedCount: expiredSubscriptionIds.length,
        expiredSubscriptionIds,
      };
    });
  }
}
