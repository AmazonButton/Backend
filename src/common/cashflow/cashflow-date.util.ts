import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

export type CashflowGroupBy = 'day' | 'week' | 'month' | 'year';

const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
export const CASHFLOW_TIMEZONE = 'Asia/Ho_Chi_Minh';
export const CASHFLOW_TIMEZONE_OFFSET = '+07:00';
const MAX_DAILY_WINDOW_DAYS = 366;
const DAY_IN_MS = 24 * 60 * 60 * 1000;

export interface CashflowDateRange {
  fromDate?: Date;
  toDateExclusive?: Date;
}

function parseBoundary(value: string, upperBoundary: boolean): Date {
  if (DATE_ONLY_PATTERN.test(value)) {
    const startOfDay = new Date(`${value}T00:00:00.000${CASHFLOW_TIMEZONE_OFFSET}`);
    return upperBoundary ? new Date(startOfDay.getTime() + DAY_IN_MS) : startOfDay;
  }
  return new Date(value);
}

export function buildCashflowDateRange(
  fromDate?: string,
  toDate?: string,
  groupBy: CashflowGroupBy = 'month',
): CashflowDateRange {
  const range: CashflowDateRange = {};

  if (fromDate) range.fromDate = parseBoundary(fromDate, false);
  if (toDate) range.toDateExclusive = parseBoundary(toDate, true);

  if (range.fromDate && Number.isNaN(range.fromDate.getTime())) {
    throw new BadRequestException('fromDate không đúng định dạng ISO 8601');
  }
  if (range.toDateExclusive && Number.isNaN(range.toDateExclusive.getTime())) {
    throw new BadRequestException('toDate không đúng định dạng ISO 8601');
  }

  if (range.fromDate && range.toDateExclusive) {
    if (range.fromDate >= range.toDateExclusive) {
      throw new BadRequestException('fromDate phải nhỏ hơn hoặc bằng toDate');
    }
    const windowMs = range.toDateExclusive.getTime() - range.fromDate.getTime();
    if ((groupBy === 'day' || groupBy === 'week') && windowMs > MAX_DAILY_WINDOW_DAYS * DAY_IN_MS) {
      throw new BadRequestException('Khoảng thống kê day/week không được vượt quá 366 ngày');
    }
  }

  return range;
}

export function buildCashflowPeriodSql(columnExpr: string, groupBy: CashflowGroupBy): Prisma.Sql {
  const col = Prisma.raw(columnExpr);
  switch (groupBy) {
    case 'day':
      return Prisma.sql`to_char(date_trunc('day', ${col} AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'YYYY-MM-DD')`;
    case 'week':
      return Prisma.sql`to_char(date_trunc('week', ${col} AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'IYYY-"W"IW')`;
    case 'year':
      return Prisma.sql`to_char(date_trunc('year', ${col} AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'YYYY')`;
    case 'month':
    default:
      return Prisma.sql`to_char(date_trunc('month', ${col} AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'YYYY-MM')`;
  }
}

export function formatVnPeriodKey(date: Date, groupBy: CashflowGroupBy): string {
  // Shift UTC timestamp to +07:00 wall-clock for deterministic JS period bucketing
  const vn = new Date(date.getTime() + 7 * 60 * 60 * 1000);
  const y = vn.getUTCFullYear();
  const m = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const d = String(vn.getUTCDate()).padStart(2, '0');
  if (groupBy === 'year') return `${y}`;
  if (groupBy === 'month') return `${y}-${m}`;
  if (groupBy === 'day') return `${y}-${m}-${d}`;
  // ISO week in VN wall clock
  const tmp = new Date(Date.UTC(y, vn.getUTCMonth(), vn.getUTCDate()));
  const dayNum = tmp.getUTCDay() || 7;
  tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((tmp.getTime() - yearStart.getTime()) / DAY_IN_MS + 1) / 7);
  return `${tmp.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}
