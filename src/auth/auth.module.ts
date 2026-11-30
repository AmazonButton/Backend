import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { JwtStrategy } from './jwt.strategy';
import { AuthRateLimitGuard } from './guards/auth-rate-limit.guard';
import { AuthRepository } from './auth.repository';
import { MailModule } from '../mail/mail.module';
import { FirebaseModule } from './firebase.module';
import { FirebasePhoneService } from './firebase-phone.service';
import { MediaModule } from '../media/media.module';

@Module({
  imports: [
    PassportModule,
    JwtModule.register({
      secret: process.env.JWT_SECRET,
      signOptions: { expiresIn: process.env.JWT_ACCESS_EXPIRES_IN || '2h' },
    }),
    MailModule,
    FirebaseModule,
    MediaModule,
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    AuthRepository,
    JwtStrategy,
    AuthRateLimitGuard,
    FirebasePhoneService,
  ],
  exports: [
    AuthService,
    AuthRepository,
    AuthRateLimitGuard,
    FirebasePhoneService,
  ],
})
export class AuthModule {}
