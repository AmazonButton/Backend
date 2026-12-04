import {
  Controller,
  Post,
  Get,
  Patch,
  Put,
  Delete,
  Body,
  Query,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  Request,
  Inject,
  HttpCode,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { LogoutJwtGuard } from './guards/logout-jwt.guard';
import { AuthRateLimitGuard } from './guards/auth-rate-limit.guard';
import {
  RegisterDto,
  LoginDto,
  ForgotPasswordDto,
  VerifyResetOtpDto,
  ResetPasswordDto,
  VerifyEmailDto,
  ResendVerificationDto,
  RefreshTokenDto,
  GoogleLoginDto,
  UpdateProfileDto,
} from './dto/auth.dto';
import { ChangePasswordDto } from './dto/change-password.dto';

@Controller('auth')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly authService: AuthService,
  ) {}

  @UseGuards(AuthRateLimitGuard)
  @Post('register')
  register(@Body() body: RegisterDto) {
    return this.authService.register(body);
  }

  @UseGuards(AuthRateLimitGuard)
  @HttpCode(200)
  @Post('google-login')
  googleLogin(@Body() body: GoogleLoginDto, @Request() req: any) {
    const ip = req.ip || req.socket?.remoteAddress;
    const userAgent = req.headers['user-agent']?.toString();
    return this.authService.googleLogin(body, ip, userAgent);
  }

  @UseGuards(AuthRateLimitGuard)
  @HttpCode(200)
  @Post('google')
  google(@Body() body: GoogleLoginDto, @Request() req: any) {
    const ip = req.ip || req.socket?.remoteAddress;
    const userAgent = req.headers['user-agent']?.toString();
    return this.authService.googleLogin(body, ip, userAgent);
  }

  @UseGuards(AuthRateLimitGuard)
  @HttpCode(200)
  @Post('login')
  login(@Body() body: LoginDto, @Request() req: any) {
    const ip = req.ip || req.socket?.remoteAddress;
    const userAgent = req.headers['user-agent']?.toString();
    return this.authService.login(body, ip, userAgent);
  }

  @HttpCode(200)
  @Post('refresh')
  refresh(@Body() body: RefreshTokenDto, @Request() req: any) {
    const ip = req.ip || req.socket?.remoteAddress;
    const userAgent = req.headers['user-agent']?.toString();
    const idempotencyKey = (req.headers['x-idempotency-key'] || req.headers['idempotency-key'])?.toString().trim();
    return this.authService.refresh(body.refreshToken, ip, userAgent, idempotencyKey);
  }

  @UseGuards(AuthRateLimitGuard, LogoutJwtGuard)
  @HttpCode(200)
  @Post('logout')
  async logout(@Request() req: any, @Body() body: { refreshToken?: string; fcmToken?: string }) {
    const authHeader = req.headers['authorization']?.toString();
    const accessToken = authHeader?.startsWith('Bearer ') ? authHeader.substring(7).trim() : undefined;
    return this.authService.logout(req.user, body?.refreshToken, accessToken, body?.fcmToken);
  }

  @UseGuards(JwtAuthGuard)
  @Get('me')
  getMe(@Request() req: any) {
    return this.authService.getMe(req.user.id || req.user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('me')
  updateMe(@Request() req: any, @Body() body: UpdateProfileDto) {
    const rawUserId = req.user?.id || req.user?.userId;
    return this.authService.updateProfile(rawUserId, body);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('profile')
  updateProfile(@Request() req: any, @Body() body: UpdateProfileDto) {
    const rawUserId = req.user?.id || req.user?.userId;
    return this.authService.updateProfile(rawUserId, body);
  }

  @UseGuards(JwtAuthGuard)
  @Put('profile')
  updateProfilePut(@Request() req: any, @Body() body: UpdateProfileDto) {
    const rawUserId = req.user?.id || req.user?.userId;
    return this.authService.updateProfile(rawUserId, body);
  }

  @UseGuards(JwtAuthGuard)
  @HttpCode(200)
  @Post('avatar')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 3 * 1024 * 1024 },
    }),
  )
  uploadAvatar(@UploadedFile() file: Express.Multer.File, @Request() req: any) {
    if (!file) {
      throw new BadRequestException('Vui lòng chọn tệp hình ảnh hợp lệ (JPG, PNG, WEBP, tối đa 3MB)');
    }
    const rawUserId = req.user?.id || req.user?.userId;
    return this.authService.uploadAvatar(rawUserId, file);
  }

  @UseGuards(JwtAuthGuard)
  @HttpCode(200)
  @Delete('avatar')
  removeAvatar(@Request() req: any) {
    const rawUserId = req.user?.id || req.user?.userId;
    return this.authService.removeAvatar(rawUserId);
  }

  @UseGuards(JwtAuthGuard, AuthRateLimitGuard)
  @HttpCode(200)
  @Post('change-password')
  changePassword(@Request() req: any, @Body() body: ChangePasswordDto) {
    const rawUserId = req.user?.id || req.user?.userId;
    const authHeader = req.headers['authorization']?.toString();
    const accessToken = authHeader?.startsWith('Bearer ') ? authHeader.substring(7).trim() : undefined;
    return this.authService.changePassword(rawUserId, body, accessToken);
  }

  @UseGuards(AuthRateLimitGuard)
  @Get('check-email')
  checkEmail(@Query('email') email: string) {
    return this.authService.checkEmail(email || '');
  }

  @UseGuards(AuthRateLimitGuard)
  @Get('check-username')
  checkUsername(@Query('username') username: string) {
    return this.authService.checkUsername(username || '');
  }

  @UseGuards(AuthRateLimitGuard)
  @HttpCode(200)
  @Post('forgot-password')
  forgotPassword(@Body() body: ForgotPasswordDto) {
    return this.authService.forgotPassword(body);
  }

  @UseGuards(AuthRateLimitGuard)
  @HttpCode(200)
  @Post('verify-reset-otp')
  verifyResetOtp(@Body() body: VerifyResetOtpDto) {
    return this.authService.verifyResetOtp(body);
  }

  @UseGuards(AuthRateLimitGuard)
  @HttpCode(200)
  @Post('reset-password')
  resetPassword(@Body() body: ResetPasswordDto) {
    return this.authService.resetPassword(body);
  }

  @UseGuards(AuthRateLimitGuard)
  @HttpCode(200)
  @Post('verify-email')
  verifyEmail(@Body() body: VerifyEmailDto) {
    return this.authService.verifyEmail(body);
  }

  @UseGuards(AuthRateLimitGuard)
  @HttpCode(200)
  @Post('resend-verification')
  resendVerification(@Body() body: ResendVerificationDto) {
    return this.authService.resendVerification(body);
  }
}


