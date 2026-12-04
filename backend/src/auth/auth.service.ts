import {
  Injectable,
  ConflictException,
  UnauthorizedException,
  NotFoundException,
  Logger,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Role } from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { PrismaService } from '../prisma/prisma.service';
import { PasswordService } from './password.service';
import { TokenRevocationService } from './token-revocation.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { UserPayloadDto } from './dto/auth-response.dto';

export interface AuthSessionResult {
  message: string;
  user: UserPayloadDto;
  accessToken: string;
  refreshToken: string;
}

interface VerifiedAccessClaims {
  sub?: string;
  jti?: string;
  exp?: number;
  tokenType?: string;
}

interface VerifiedRefreshClaims {
  sub?: string;
  jti?: string;
  familyId?: string;
  exp?: number;
  tokenType?: string;
}

export function parseDurationMs(value: string | undefined, fallbackMs: number): number {
  if (!value) return fallbackMs;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const match = /^(\d+)\s*([smhd])$/i.exec(trimmed);
  if (!match) return fallbackMs;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multipliers: Record<string, number> = {
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
  };
  return amount * (multipliers[unit] || 1000);
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwordService: PasswordService,
    private readonly jwtService: JwtService,
    @Optional() private readonly configService?: ConfigService,
    @Optional() private readonly tokenRevocationService?: TokenRevocationService,
  ) {}

  getAccessExpiresIn(): string {
    return (
      this.configService?.get<string>('JWT_ACCESS_EXPIRES_IN') ??
      process.env.JWT_ACCESS_EXPIRES_IN ??
      '15m'
    );
  }

  getRefreshExpiresIn(): string {
    return (
      this.configService?.get<string>('JWT_REFRESH_EXPIRES_IN') ??
      process.env.JWT_REFRESH_EXPIRES_IN ??
      '7d'
    );
  }

  getAccessMaxAgeMs(): number {
    return parseDurationMs(this.getAccessExpiresIn(), 15 * 60 * 1000);
  }

  getRefreshMaxAgeMs(): number {
    return parseDurationMs(this.getRefreshExpiresIn(), 7 * 24 * 60 * 60 * 1000);
  }

  private getAccessSecret(): string | undefined {
    return (
      this.configService?.get<string>('JWT_SECRET') ??
      process.env.JWT_SECRET
    );
  }

  private getRefreshSecret(): string {
    const refreshSecret =
      this.configService?.get<string>('JWT_REFRESH_SECRET') ??
      process.env.JWT_REFRESH_SECRET;
    const accessSecret = this.getAccessSecret();
    const nodeEnv =
      this.configService?.get<string>('NODE_ENV') ?? process.env.NODE_ENV;

    if (!refreshSecret) {
      if (nodeEnv === 'test') {
        return 'test-only-independent-refresh-secret-32chars';
      }
      throw new Error('JWT_REFRESH_SECRET must be configured');
    }

    if (accessSecret && refreshSecret === accessSecret) {
      throw new Error('JWT_REFRESH_SECRET must be independent from JWT_SECRET');
    }

    return refreshSecret;
  }

  async register(dto: RegisterDto): Promise<AuthSessionResult> {
    const normalizedEmail = dto.email.toLowerCase().trim();

    const existing = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
    });

    if (existing) {
      throw new ConflictException('An account with this email address already exists');
    }

    const passwordHash = await this.passwordService.hash(dto.password);

    // Public registration always creates CUSTOMER
    const user = await this.prisma.user.create({
      data: {
        name: dto.name.trim(),
        email: normalizedEmail,
        passwordHash,
        role: Role.CUSTOMER,
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        createdAt: true,
      },
    });

    this.logger.log(`New user registered: ${user.email} with role: ${user.role}`);

    const accessToken = this.generateToken(user);
    const refreshToken = await this.generateRefreshToken(user);

    return {
      message: 'Registration successful',
      user,
      accessToken,
      refreshToken,
    };
  }

  async login(dto: LoginDto): Promise<AuthSessionResult> {
    const normalizedEmail = dto.email.toLowerCase().trim();

    const user = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
    });

    if (!user) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const isValid = await this.passwordService.compare(dto.password, user.passwordHash);
    if (!isValid) {
      this.logger.warn(`Failed login attempt for user: ${normalizedEmail}`);
      throw new UnauthorizedException('Invalid email or password');
    }

    const sanitizedUser: UserPayloadDto = {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      createdAt: user.createdAt,
    };

    const accessToken = this.generateToken(sanitizedUser);
    const refreshToken = await this.generateRefreshToken(sanitizedUser);

    this.logger.log(`User logged in successfully: ${user.email}`);

    return {
      message: 'Login successful',
      user: sanitizedUser,
      accessToken,
      refreshToken,
    };
  }

  async getProfile(userId: string): Promise<UserPayloadDto> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        createdAt: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User profile not found');
    }

    return user;
  }

  generateToken(user: { id: string; email: string; role: Role }): string {
    const payload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      jti: uuidv4(),
      tokenType: 'access' as const,
    };
    return this.jwtService.sign(payload);
  }

  async generateRefreshToken(
    user: { id: string },
    familyId: string = uuidv4(),
  ): Promise<string> {
    const jti = uuidv4();
    const expiresIn = this.getRefreshExpiresIn();
    const expiresAtMs = Date.now() + this.getRefreshMaxAgeMs();

    const token = this.jwtService.sign(
      {
        sub: user.id,
        jti,
        familyId,
        tokenType: 'refresh' as const,
      },
      {
        secret: this.getRefreshSecret(),
        expiresIn,
      },
    );

    if (this.tokenRevocationService) {
      await this.tokenRevocationService.registerRefreshToken(
        jti,
        familyId,
        user.id,
        expiresAtMs,
      );
    }

    return token;
  }

  async refreshSession(rawRefreshToken: string): Promise<AuthSessionResult> {
    if (!rawRefreshToken) {
      throw new UnauthorizedException('Refresh token is required');
    }

    let payload: VerifiedRefreshClaims;
    try {
      payload = this.jwtService.verify<VerifiedRefreshClaims>(rawRefreshToken, {
        secret: this.getRefreshSecret(),
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    if (
      payload.tokenType !== 'refresh' ||
      !payload.sub ||
      !payload.jti ||
      !payload.familyId
    ) {
      throw new UnauthorizedException('Malformed refresh token');
    }

    const expiresAtMs =
      typeof payload.exp === 'number'
        ? payload.exp * 1000
        : Date.now() + this.getRefreshMaxAgeMs();

    if (this.tokenRevocationService) {
      const status = await this.tokenRevocationService.consumeRefreshTokenAtomically(
        payload.jti,
        payload.familyId,
        expiresAtMs,
      );

      if (status !== 'OK') {
        this.logger.warn(
          `Refresh rotation rejected for user=${payload.sub} family=${payload.familyId} reason=${status}`,
        );
        throw new UnauthorizedException('Refresh session has been revoked or replayed');
      }
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        createdAt: true,
      },
    });

    if (!user) {
      throw new UnauthorizedException('Account associated with session no longer exists');
    }

    const accessToken = this.generateToken(user);
    const refreshToken = await this.generateRefreshToken(user, payload.familyId);

    return {
      message: 'Session refreshed',
      user,
      accessToken,
      refreshToken,
    };
  }

  async revokeToken(rawAccessToken?: string, rawRefreshToken?: string): Promise<void> {
    if (!this.tokenRevocationService) {
      return;
    }

    if (rawAccessToken) {
      try {
        const claims = this.jwtService.verify<VerifiedAccessClaims>(
          rawAccessToken,
          this.getAccessSecret() ? { secret: this.getAccessSecret() } : undefined,
        );
        if (claims?.jti) {
          const expiresAtMs =
            typeof claims.exp === 'number'
              ? claims.exp * 1000
              : Date.now() + this.getAccessMaxAgeMs();
          await this.tokenRevocationService.revoke(claims.jti, expiresAtMs);
        }
      } catch {
        // Ignore already expired/invalid tokens during logout
      }
    }

    if (rawRefreshToken) {
      try {
        const claims = this.jwtService.verify<VerifiedRefreshClaims>(rawRefreshToken, {
          secret: this.getRefreshSecret(),
        });
        if (claims?.jti) {
          const expiresAtMs =
            typeof claims.exp === 'number'
              ? claims.exp * 1000
              : Date.now() + this.getRefreshMaxAgeMs();
          await this.tokenRevocationService.revoke(claims.jti, expiresAtMs);
        }
        if (claims?.familyId) {
          await this.tokenRevocationService.revokeRefreshFamily(
            claims.familyId,
            this.getRefreshMaxAgeMs(),
          );
        }
      } catch {
        // Ignore already expired/invalid refresh tokens during logout
      }
    }
  }
}
