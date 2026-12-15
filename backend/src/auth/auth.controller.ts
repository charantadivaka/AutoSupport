import {
  Controller,
  Post,
  Get,
  Body,
  Req,
  Res,
  UseGuards,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CookieOptions, Request, Response } from 'express';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiCookieAuth,
} from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { randomBytes } from 'crypto';
import { AuthService } from './auth.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { AuthResponseDto, UserPayloadDto } from './dto/auth-response.dto';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { RolesGuard } from './guards/roles.guard';
import { Roles } from './decorators/roles.decorator';
import { CurrentUser } from './decorators/current-user.decorator';
import { Throttle } from '@nestjs/throttler';

export const ACCESS_COOKIE_NAME = 'jwt_token';
export const REFRESH_COOKIE_NAME = 'refresh_token';
export const CSRF_COOKIE_NAME = 'csrf_token';

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  private isProductionRuntime(): boolean {
    const nodeEnv = this.configService
      ? this.configService.get<string>('NODE_ENV')
      : process.env.NODE_ENV;
    return nodeEnv === 'production';
  }

  private resolveCookieSecurity(): {
    secure: boolean;
    sameSite: 'strict' | 'lax' | 'none';
  } {
    const isProduction = this.isProductionRuntime();

    const configuredSameSite = this.configService
      ? this.configService.get<string>('COOKIE_SAME_SITE')
      : process.env.COOKIE_SAME_SITE;

    const rawSameSite = (
      configuredSameSite ?? (isProduction ? 'strict' : 'lax')
    )
      .trim()
      .toLowerCase();

    const sameSite: 'strict' | 'lax' | 'none' =
      rawSameSite === 'none'
        ? 'none'
        : rawSameSite === 'strict'
        ? 'strict'
        : 'lax';

    return {
      secure: isProduction || sameSite === 'none',
      sameSite,
    };
  }

  private getAccessCookieOptions(includeMaxAge = true): CookieOptions {
    const { secure, sameSite } = this.resolveCookieSecurity();
    return {
      httpOnly: true,
      secure,
      sameSite,
      path: '/',
      ...(includeMaxAge ? { maxAge: this.authService.getAccessMaxAgeMs() } : {}),
    };
  }

  private getRefreshCookieOptions(includeMaxAge = true): CookieOptions {
    const { secure, sameSite } = this.resolveCookieSecurity();
    return {
      httpOnly: true,
      secure,
      sameSite,
      path: '/api/auth',
      ...(includeMaxAge ? { maxAge: this.authService.getRefreshMaxAgeMs() } : {}),
    };
  }

  private getCsrfCookieOptions(includeMaxAge = true): CookieOptions {
    const { secure, sameSite } = this.resolveCookieSecurity();
    return {
      httpOnly: false,
      secure,
      sameSite,
      path: '/',
      ...(includeMaxAge ? { maxAge: this.authService.getRefreshMaxAgeMs() } : {}),
    };
  }

  private setSessionCookies(
    res: Response,
    accessToken: string,
    refreshToken: string,
  ): void {
    res.cookie(ACCESS_COOKIE_NAME, accessToken, this.getAccessCookieOptions(true));
    res.cookie(REFRESH_COOKIE_NAME, refreshToken, this.getRefreshCookieOptions(true));
    res.cookie(
      CSRF_COOKIE_NAME,
      randomBytes(32).toString('hex'),
      this.getCsrfCookieOptions(true),
    );
  }

  private clearSessionCookies(res: Response): void {
    res.clearCookie(ACCESS_COOKIE_NAME, this.getAccessCookieOptions(false));
    res.clearCookie(REFRESH_COOKIE_NAME, this.getRefreshCookieOptions(false));
    res.clearCookie(CSRF_COOKIE_NAME, this.getCsrfCookieOptions(false));
  }

  private extractBearerToken(req: Request): string | undefined {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      return token.length > 0 ? token : undefined;
    }
    return undefined;
  }

  @Get('csrf')
  @ApiOperation({ summary: 'Issue a fresh double-submit CSRF cookie for browser clients' })
  getCsrfToken(@Res({ passthrough: true }) res: Response) {
    const csrfToken = randomBytes(32).toString('hex');
    res.cookie(CSRF_COOKIE_NAME, csrfToken, this.getCsrfCookieOptions(true));
    return { csrfToken };
  }

  @Post('register')
  @Throttle({ auth: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: 'Register a new customer account (sets HttpOnly auth cookies)' })
  @ApiResponse({ status: 201, description: 'User successfully registered', type: AuthResponseDto })
  @ApiResponse({ status: 400, description: 'Validation error' })
  @ApiResponse({ status: 409, description: 'Email already registered' })
  async register(
    @Body() dto: RegisterDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthResponseDto> {
    const result = await this.authService.register(dto);
    this.setSessionCookies(res, result.accessToken, result.refreshToken);
    return {
      message: result.message,
      user: result.user,
    };
  }

  @Post('login')
  @Throttle({ auth: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Authenticate user and issue HttpOnly JWT session cookies' })
  @ApiResponse({ status: 200, description: 'Login successful', type: AuthResponseDto })
  @ApiResponse({ status: 401, description: 'Invalid email or password' })
  async login(
    @Body() dto: LoginDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthResponseDto> {
    const result = await this.authService.login(dto);
    this.setSessionCookies(res, result.accessToken, result.refreshToken);
    return {
      message: result.message,
      user: result.user,
    };
  }

  @Post('refresh')
  @Throttle({ auth: { limit: 20, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiCookieAuth(REFRESH_COOKIE_NAME)
  @ApiOperation({ summary: 'Rotate single-use refresh token and issue new HttpOnly session cookies' })
  @ApiResponse({ status: 200, description: 'Session rotated', type: AuthResponseDto })
  @ApiResponse({ status: 401, description: 'Invalid, expired, or replayed refresh token' })
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthResponseDto> {
    const refreshToken = req.cookies?.[REFRESH_COOKIE_NAME];
    if (typeof refreshToken !== 'string' || !refreshToken) {
      throw new UnauthorizedException('Refresh cookie missing');
    }

    const result = await this.authService.refreshSession(refreshToken);
    this.setSessionCookies(res, result.accessToken, result.refreshToken);
    return {
      message: result.message,
      user: result.user,
    };
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revoke active tokens/session family and clear auth cookies' })
  @ApiResponse({ status: 200, description: 'Logged out successfully' })
  async logout(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const cookieAccessToken =
      typeof req.cookies?.[ACCESS_COOKIE_NAME] === 'string'
        ? req.cookies[ACCESS_COOKIE_NAME]
        : undefined;
    const accessToken = cookieAccessToken ?? this.extractBearerToken(req);
    const refreshToken =
      typeof req.cookies?.[REFRESH_COOKIE_NAME] === 'string'
        ? req.cookies[REFRESH_COOKIE_NAME]
        : undefined;

    await this.authService.revokeToken(accessToken, refreshToken);
    this.clearSessionCookies(res);
    return { message: 'Logged out successfully' };
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiCookieAuth()
  @ApiOperation({ summary: 'Get current authenticated user profile' })
  @ApiResponse({ status: 200, description: 'Current user profile', type: UserPayloadDto })
  @ApiResponse({ status: 401, description: 'Unauthorized: invalid or missing session' })
  async getProfile(@CurrentUser() user: UserPayloadDto): Promise<UserPayloadDto> {
    return this.authService.getProfile(user.id);
  }

  @Get('admin-only-test')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'RBAC verification endpoint (Admin only)' })
  @ApiResponse({ status: 200, description: 'Admin access granted' })
  @ApiResponse({ status: 403, description: 'Forbidden: Insufficient role permissions' })
  adminOnlyCheck(@CurrentUser() user: UserPayloadDto) {
    if (this.isProductionRuntime()) {
      throw new NotFoundException();
    }
    return {
      message: 'Access granted to Administrator resource',
      user,
    };
  }

  @Get('agent-only-test')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.AGENT, Role.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'RBAC verification endpoint (Agent or Admin)' })
  @ApiResponse({ status: 200, description: 'Agent/Admin access granted' })
  @ApiResponse({ status: 403, description: 'Forbidden: Insufficient role permissions' })
  agentOnlyCheck(@CurrentUser() user: UserPayloadDto) {
    if (this.isProductionRuntime()) {
      throw new NotFoundException();
    }
    return {
      message: 'Access granted to Support Agent resource',
      user,
    };
  }
}
