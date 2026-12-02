import 'dotenv/config';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { AppModule } from './app.module';
import helmet from 'helmet';
import cors from 'cors';
import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import compression from 'compression';
import { AllExceptionsFilter } from './common/filters/http-exception.filter';
import { extractTrustedClientIp } from './common/utils/client-ip.util';
import { AppController } from './app.controller';

async function bootstrap() {
  // Boot-time env validation: crash early if critical secrets are missing
  const requiredEnvVars = [
    'JWT_SECRET',
    'OTP_PEPPER',
    'BANK_ACCOUNT_ENCRYPTION_KEY',
    'BANK_ACCOUNT_HASH_SALT',
    ...(process.env.NODE_ENV === 'production' ? ['GOOGLE_CLIENT_ID'] : []),
  ];
  for (const envVar of requiredEnvVars) {
    if (!process.env[envVar]) {
      console.error(`❌ FATAL: Missing required environment variable: ${envVar}`);
      process.exit(1);
    }
  }

  const app = await NestFactory.create(AppModule, { rawBody: true });

  // Configure trust proxy for secure req.ip resolution behind reverse proxies (configurable via TRUST_PROXY env)
  const trustProxyEnv = process.env.TRUST_PROXY;
  if (trustProxyEnv) {
    if (trustProxyEnv === 'true') {
      console.warn('⚠️ WARNING: TRUST_PROXY=true trusts all proxy hops. Use an explicit hop count (e.g. 1) or trusted CIDRs in production.');
      (app.getHttpAdapter().getInstance() as any).set('trust proxy', true);
    } else {
      const parsed = isNaN(Number(trustProxyEnv)) ? trustProxyEnv : Number(trustProxyEnv);
      (app.getHttpAdapter().getInstance() as any).set('trust proxy', parsed);
    }
  } else {
    // Behind Cloudflare Worker -> Render LB (2 hops) vs AWS direct (1 hop)
    (app.getHttpAdapter().getInstance() as any).set('trust proxy', process.env.RENDER === 'true' ? 2 : 1);
  }

  // Enable shutdown hooks for graceful termination
  app.enableShutdownHooks();

  // Enable HTTP response compression (gzip/deflate) for JSON APIs
  app.use(compression());

  // Express body size limit with rawBody retention for webhooks
  // Webhooks (Didit eKYC dossiers with AML/OCR) can reach ~50kb; standard routes keep strict 10kb limit (RULE-14)
  app.use(
    '/api/v1/webhooks',
    express.json({
      limit: '1mb',
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  app.use(
    express.json({
      limit: '10kb',
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  app.use(express.urlencoded({ limit: '10kb', extended: true }));

  // Global exception filter for uniform error envelopes & security error masking
  app.useGlobalFilters(new AllExceptionsFilter());

  const extractRateLimitClientIp = (req: any): string => {
    return ipKeyGenerator(extractTrustedClientIp(req));
  };

  // Global rate limiter (1000 requests per 15 minutes per IP)
  app.use(
    rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 1000,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: extractRateLimitClientIp,
      message: {
        success: false,
        message: 'Quá nhiều yêu cầu từ địa chỉ IP của bạn. Vui lòng thử lại sau 15 phút.',
        errorCode: 'RATE_LIMIT_EXCEEDED',
      },
    }),
  );

  const isTestEnv = process.env.NODE_ENV === 'test';

  // Tiered Rate Limiters: Defend sensitive authentication & order simulation endpoints against brute-force & spam
  const authLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute window
    max: isTestEnv ? 1000 : 60, // 60 requests / min / IP across auth mutations (prevents 429 during active background polling)
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: extractRateLimitClientIp,
    skip: (req) => req.method === 'GET' ||
      req.path === '/refresh' ||
      req.path === '/auth/refresh' ||
      (typeof req.originalUrl === 'string' && req.originalUrl.split('?')[0].endsWith('/auth/refresh')), // Exempt read-only and token refresh endpoints
    message: {
      success: false,
      message: 'Quá nhiều yêu cầu xác thực từ IP của bạn. Vui lòng thử lại sau 1 phút.',
      errorCode: 'AUTH_RATE_LIMIT_EXCEEDED',
    },
  });

  const orderSimLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute window
    max: isTestEnv ? 1000 : 15, // 15 requests / min / IP
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: extractRateLimitClientIp,
    message: {
      success: false,
      message: 'Quá nhiều yêu cầu mô phỏng bấm nút từ IP của bạn. Vui lòng thử lại sau 1 phút.',
      errorCode: 'ORDER_SIM_RATE_LIMIT_EXCEEDED',
    },
  });

  const deliveryQuoteLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute window
    max: isTestEnv ? 1000 : 90, // 90 requests / min / IP so address/cart edits stay responsive
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: extractRateLimitClientIp,
    message: {
      success: false,
      message: 'Quá nhiều yêu cầu tính phí giao hàng từ IP của bạn. Vui lòng thử lại sau 1 phút.',
      errorCode: 'DELIVERY_QUOTE_RATE_LIMIT_EXCEEDED',
    },
  });

  app.use('/api/v1/auth', authLimiter);
  app.use('/api/v1/orders/simulate-button-press', orderSimLimiter);
  app.use('/api/v1/orders/delivery-quote', deliveryQuoteLimiter);

  // Enable global validation pipeline — activates all class-validator DTOs
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,            // Strip unknown fields (anti Mass Assignment)
      forbidNonWhitelisted: true, // Reject requests with unknown fields
      transform: true,            // Auto-transform payloads to DTO instances
    }),
  );

  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      crossOriginOpenerPolicy: { policy: 'unsafe-none' },
    }),
  );
  const defaultCorsOrigins = [
    'http://localhost:5173',
    'http://localhost:3000',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:3000',
  ];
  const corsOrigins = process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(',').map((o) => o.trim())
    : defaultCorsOrigins;

  app.enableCors({
    origin: corsOrigins,
    credentials: true,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    allowedHeaders:
      'Content-Type, Accept, Authorization, x-device-id, x-timestamp, x-nonce, x-signature, x-idempotency-key, idempotency-key, X-Idempotency-Key, Idempotency-Key, x-request-id',
    exposedHeaders: 'X-Idempotency-Status, X-Request-Id',
  });

  app.setGlobalPrefix('api/v1', {
    exclude: ['health', 'healthz', 'readyz', 'api/v1/health', 'outbound-ip'],
  });

  // Setup Swagger Documentation (wrapped in try/catch to gracefully handle environments without emitDecoratorMetadata like tsx/esbuild)
  try {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('Smart Order Button Platform API')
      .setDescription(
        'Nền tảng Nút Bấm Đặt Hàng Thông Minh Đa Cửa Hàng (Multi-Store IoT Button Platform - BRD V2.1).\n\n' +
        'Bao gồm đầy đủ các module: Auth & IAM, IoT Edge Gate (HMAC-SHA256), Devices & Zero-Touch Provisioning, Products & Inventory, Orders, Admin Management & Analytics.',
      )
      .setVersion('2.1.0')
      .addBearerAuth(
        {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          name: 'JWT',
          description: 'Nhập JWT Token nhận được từ /api/v1/auth/login',
          in: 'header',
        },
        'JWT-auth',
      )
      .addApiKey(
        {
          type: 'apiKey',
          name: 'x-signature',
          in: 'header',
          description: 'Chữ ký HMAC-SHA256 của nút bấm IoT',
        },
        'HMAC-Signature',
      )
      .build();

    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('docs', app, document, {
      customSiteTitle: 'Smart Order Button API Documentation (Swagger)',
      swaggerOptions: {
        persistAuthorization: true,
        filter: true,
        displayRequestDuration: true,
      },
    });
  } catch (err: any) {
    console.warn(`⚠️ [Swagger] Không thể tạo tài liệu Swagger trong môi trường dev tsx do thiếu reflect metadata (${err?.message || err}). Chạy 'npm start' hoặc 'npm run build' để kích hoạt Swagger đầy đủ.`);
  }

  const port = process.env.PORT || 5000;
  await app.listen(port, '0.0.0.0');

  // Explicit OS Signal handlers for Graceful Shutdown and connection draining
  let isShuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    AppController.isDraining = true;
    console.log(`\n📢 Received ${signal}. Starting graceful shutdown and draining connections...`);

    const timeout = setTimeout(() => {
      console.error('⚠️ Could not close connections in time (15s timeout), forcefully shutting down.');
      process.exit(1);
    }, 15000);
    timeout.unref();

    try {
      await app.close();
      console.log('✅ NestJS server, Database, and Queue instances closed cleanly.');
      process.exit(0);
    } catch (err) {
      console.error('❌ Error during graceful shutdown:', err);
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));

  console.log(`=======================================================`);
  console.log(`🚀 SMART ORDER BUTTON — NESTJS CLOUD & REALTIME CORE`);
  console.log(`📡 NestJS Server running on http://localhost:${port}/api/v1`);
  console.log(`📚 Swagger API Docs:  http://localhost:${port}/docs`);
  console.log(`🔒 Security: HMAC-SHA256 Edge Gate & Multi-tenant RBAC`);
  console.log(`⚡ WebSocket: Socket.io Room Gateway Active`);
  console.log(`=======================================================`);
}

bootstrap();
