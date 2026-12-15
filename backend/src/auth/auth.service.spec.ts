import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { Role } from '@prisma/client';
import { AuthService } from './auth.service';
import { PasswordService } from './password.service';
import { TokenRevocationService } from './token-revocation.service';
import { PrismaService } from '../prisma/prisma.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';

describe('AuthService', () => {
  let service: AuthService;
  let prisma: PrismaService;
  let passwordService: PasswordService;
  let jwtService: JwtService;

  const mockUser = {
    id: 'user-uuid-1234',
    name: 'Jane Doe',
    email: 'jane@example.com',
    passwordHash: 'hashed_password_abc',
    role: Role.CUSTOMER,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        {
          provide: PrismaService,
          useValue: {
            user: {
              findUnique: jest.fn(),
              create: jest.fn(),
            },
          },
        },
        {
          provide: PasswordService,
          useValue: {
            hash: jest.fn().mockResolvedValue('hashed_password_abc'),
            compare: jest.fn(),
          },
        },
        {
          provide: JwtService,
          useValue: {
            sign: jest.fn().mockReturnValue('mock_jwt_token_xyz'),
          },
        },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
    prisma = module.get<PrismaService>(PrismaService);
    passwordService = module.get<PasswordService>(PasswordService);
    jwtService = module.get<JwtService>(JwtService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('register', () => {
    it('should successfully register a new customer', async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);
      (prisma.user.create as jest.Mock).mockResolvedValue({
        id: mockUser.id,
        name: mockUser.name,
        email: mockUser.email,
        role: mockUser.role,
        createdAt: mockUser.createdAt,
      });

      const result = await service.register({
        name: 'Jane Doe',
        email: 'jane@example.com',
        password: 'password123',
      });

      expect(result.message).toBe('Registration successful');
      expect(result.accessToken).toBe('mock_jwt_token_xyz');
      expect(result.user.email).toBe('jane@example.com');
      expect(passwordService.hash).toHaveBeenCalledWith('password123');
      expect(prisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            role: Role.CUSTOMER,
          }),
        }),
      );
    });

    it('should always enforce Role.CUSTOMER even if an elevated role is injected', async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);
      (prisma.user.create as jest.Mock).mockResolvedValue({
        id: mockUser.id,
        name: mockUser.name,
        email: mockUser.email,
        role: Role.CUSTOMER,
        createdAt: mockUser.createdAt,
      });

      const result = await service.register({
        name: 'Jane Doe',
        email: 'jane@example.com',
        password: 'password123',
        role: Role.ADMIN,
      } as unknown as RegisterDto);

      expect(result.user.role).toBe(Role.CUSTOMER);
      expect(prisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            role: Role.CUSTOMER,
          }),
        }),
      );
    });

    it('should reject role property via ValidationPipe on RegisterDto', async () => {
      const pipe = new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      });

      await expect(
        pipe.transform(
          {
            name: 'Jane Doe',
            email: 'jane@example.com',
            password: 'password123',
            role: Role.ADMIN,
          },
          { type: 'body', metatype: RegisterDto },
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw ConflictException if email is already taken', async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(mockUser);

      await expect(
        service.register({
          name: 'Jane Doe',
          email: 'jane@example.com',
          password: 'password123',
        }),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('login', () => {
    it('should successfully login and return JWT token', async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(mockUser);
      (passwordService.compare as jest.Mock).mockResolvedValue(true);

      const result = await service.login({
        email: 'jane@example.com',
        password: 'password123',
      });

      expect(result.message).toBe('Login successful');
      expect(result.accessToken).toBe('mock_jwt_token_xyz');
      expect(result.user.id).toBe(mockUser.id);
    });

    it('should throw UnauthorizedException if user not found', async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);

      await expect(
        service.login({
          email: 'nonexistent@example.com',
          password: 'password123',
        }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('should throw UnauthorizedException if password does not match', async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(mockUser);
      (passwordService.compare as jest.Mock).mockResolvedValue(false);

      await expect(
        service.login({
          email: 'jane@example.com',
          password: 'wrong_password',
        }),
      ).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('Security: jti, Refresh Rotation & Replay Revocation', () => {
    let realJwt: JwtService;
    let revocation: TokenRevocationService;
    let config: ConfigService;
    let realService: AuthService;

    beforeEach(() => {
      realJwt = new JwtService({
        secret: 'access-secret-32-chars-minimum-0001',
        signOptions: { expiresIn: '15m' },
      });
      config = {
        get: jest.fn((key: string) => {
          if (key === 'NODE_ENV') return 'test';
          if (key === 'JWT_SECRET') return 'access-secret-32-chars-minimum-0001';
          if (key === 'JWT_REFRESH_SECRET') return 'refresh-secret-32-chars-minimum-002';
          if (key === 'JWT_ACCESS_EXPIRES_IN') return '15m';
          if (key === 'JWT_REFRESH_EXPIRES_IN') return '7d';
          return undefined;
        }),
      } as unknown as ConfigService;
      revocation = new TokenRevocationService(undefined, config);
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(mockUser);
      (passwordService.compare as jest.Mock).mockResolvedValue(true);

      realService = new AuthService(
        prisma,
        passwordService,
        realJwt,
        config,
        revocation,
      );
    });

    afterEach(() => {
      revocation.onModuleDestroy();
    });

    it('generates unique access jti, refresh jti, and familyId with independent signing secrets', async () => {
      const s1 = await realService.login({ email: 'jane@example.com', password: 'password123' });
      const s2 = await realService.login({ email: 'jane@example.com', password: 'password123' });

      const a1 = realJwt.decode(s1.accessToken) as Record<string, unknown>;
      const a2 = realJwt.decode(s2.accessToken) as Record<string, unknown>;
      const r1 = realJwt.decode(s1.refreshToken) as Record<string, unknown>;
      const r2 = realJwt.decode(s2.refreshToken) as Record<string, unknown>;

      expect(a1.tokenType).toBe('access');
      expect(a1.jti).toBeTruthy();
      expect(a1.jti).not.toBe(a2.jti);

      expect(r1.tokenType).toBe('refresh');
      expect(r1.familyId).toBeTruthy();
      expect(r1.jti).not.toBe(r2.jti);
      expect(r1.familyId).not.toBe(r2.familyId);

      // Refresh token must not verify under the access-token secret
      expect(() =>
        realJwt.verify(s1.refreshToken, { secret: 'access-secret-32-chars-minimum-0001' }),
      ).toThrow();
    });

    it('rotates refresh tokens once and revokes family on replay or concurrent reuse', async () => {
      const loginSession = await realService.login({
        email: 'jane@example.com',
        password: 'password123',
      });

      const originalRefreshClaims = realJwt.decode(loginSession.refreshToken) as {
        familyId: string;
        jti: string;
      };

      // Simulate two concurrent refresh requests with the same refresh token
      const results = await Promise.allSettled([
        realService.refreshSession(loginSession.refreshToken),
        realService.refreshSession(loginSession.refreshToken),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      // Because concurrent reuse triggered replay detection, the entire family is revoked
      const rotated = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<AuthService['refreshSession']>>>).value;
      const rotatedClaims = realJwt.decode(rotated.refreshToken) as { familyId: string };
      expect(rotatedClaims.familyId).toBe(originalRefreshClaims.familyId);

      await expect(realService.refreshSession(rotated.refreshToken)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('revokes access token jti and refresh family on logout', async () => {
      const session = await realService.login({
        email: 'jane@example.com',
        password: 'password123',
      });

      await realService.revokeToken(session.accessToken, session.refreshToken);

      const accessClaims = realJwt.decode(session.accessToken) as { jti: string };
      expect(await revocation.isRevoked(accessClaims.jti)).toBe(true);
      await expect(realService.refreshSession(session.refreshToken)).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });

  describe('Auth DTO bounds validation', () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      transform: true,
    });

    it('rejects passwords over 72 characters and names over 100 characters on RegisterDto', async () => {
      await expect(
        pipe.transform(
          {
            name: 'Jane Doe',
            email: 'jane@example.com',
            password: 'a'.repeat(73),
          },
          { type: 'body', metatype: RegisterDto },
        ),
      ).rejects.toThrow(BadRequestException);

      await expect(
        pipe.transform(
          {
            name: 'J'.repeat(101),
            email: 'jane@example.com',
            password: 'StrongPassword123',
          },
          { type: 'body', metatype: RegisterDto },
        ),
      ).rejects.toThrow(BadRequestException);

      await expect(
        pipe.transform(
          {
            name: '   ',
            email: 'jane@example.com',
            password: 'StrongPassword123',
          },
          { type: 'body', metatype: RegisterDto },
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects oversized email or password payloads on LoginDto', async () => {
      await expect(
        pipe.transform(
          {
            email: 'jane@example.com',
            password: 'x'.repeat(73),
          },
          { type: 'body', metatype: LoginDto },
        ),
      ).rejects.toThrow(BadRequestException);

      await expect(
        pipe.transform(
          {
            email: `${'a'.repeat(250)}@b.com`,
            password: 'password123',
          },
          { type: 'body', metatype: LoginDto },
        ),
      ).rejects.toThrow(BadRequestException);
    });
  });
});
