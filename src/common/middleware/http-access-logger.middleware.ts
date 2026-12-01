import * as crypto from 'crypto';
import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';

const SLOW_REQUEST_THRESHOLD_MS = 2000;
const SENSITIVE_QUERY_KEYS = /([?&](?:token|access_token|refresh_token|password|secret|signature)=)[^&]*/gi;

@Injectable()
export class HttpAccessLoggerMiddleware implements NestMiddleware {
  private readonly logger = new Logger('HttpAccess');

  use(req: Request & { requestId?: string; user?: any }, res: Response, next: NextFunction): void {
    const startNs = process.hrtime.bigint();
    const headerReqId = req.headers['x-request-id'];
    const requestId =
      typeof headerReqId === 'string' && headerReqId.trim().length > 0
        ? headerReqId.trim().slice(0, 64)
        : crypto.randomUUID();

    req.requestId = requestId;
    if (typeof res.setHeader === 'function') {
      res.setHeader('X-Request-Id', requestId);
    }

    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      const status = res.statusCode;

      if (status < 400 && durationMs <= SLOW_REQUEST_THRESHOLD_MS) {
        return;
      }

      const rawUrl = req.originalUrl || req.url || '/';
      const safeUrl = rawUrl.replace(SENSITIVE_QUERY_KEYS, '$1[REDACTED]');
      const userId = req.user?.userId || req.user?.id || 'anon';
      const role = req.user?.role || 'none';
      const line = `reqId=${requestId} ${req.method} ${safeUrl} status=${status} duration=${Math.round(durationMs)}ms user=${userId} role=${role}`;

      if (status >= 500) {
        this.logger.error(line);
      } else {
        this.logger.warn(line);
      }
    });

    next();
  }
}
