import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Role } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import { TokenRevocationService } from '../token-revocation.service';
import { JwtStrategy } from './jwt.strategy';

describe('JwtStrategy', () => {
  let strategy: JwtStrategy;
  let prisma: { user: { findUnique: jest.Mock } };
  let revocation: { isRevoked: jest.Mock };

  beforeEach(() => {
    prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-1',
          name: 'Jane',
          email: 'jane@example.com',
          role: Role.CUSTOMER,
          createdAt: new Date(),
        }),
      },
    };
    revocation = {
      isRevoked: jest.fn().mockResolvedValue(false),
    };
    const configService = {
      getOrThrow: jest.fn().mockReturnValue('access-secret-at-least-32-chars-long'),
    } as unknown as ConfigService;

    strategy = new JwtStrategy(
      configService,
      prisma as unknown as PrismaService,
      revocation as unknown as TokenRevocationService,
    );
  });

  it('rejects refresh tokens presented on protected routes', async () => {
    await expect(
      strategy.validate({
        sub: 'user-1',
        email: 'jane@example.com',
        role: Role.CUSTOMER,
        jti: 'jti-1',
        tokenType: 'refresh',
      }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('rejects tokens missing jti claim', async () => {
    await expect(
      strategy.validate({
        sub: 'user-1',
        email: 'jane@example.com',
        role: Role.CUSTOMER,
        tokenType: 'access',
      }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('rejects revoked access tokens', async () => {
    revocation.isRevoked.mockResolvedValueOnce(true);

    await expect(
      strategy.validate({
        sub: 'user-1',
        email: 'jane@example.com',
        role: Role.CUSTOMER,
        jti: 'revoked-jti',
        tokenType: 'access',
      }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('validates non-revoked access token and returns fresh DB user', async () => {
    const user = await strategy.validate({
      sub: 'user-1',
      email: 'jane@example.com',
      role: Role.CUSTOMER,
      jti: 'valid-jti',
      tokenType: 'access',
    });

    expect(revocation.isRevoked).toHaveBeenCalledWith('valid-jti');
    expect(user.id).toBe('user-1');
  });

  it('uses Redis short-TTL cache on repeat validation and populates cache on miss', async () => {
    const store = new Map<string, string>();
    const redisClient = {
      get: jest.fn(async (key: string) => store.get(key) ?? null),
      set: jest.fn(async (key: string, val: string) => {
        store.set(key, val);
        return 'OK';
      }),
    };
    const redisService = {
      getClient: () => redisClient,
    } as unknown as RedisService;

    const configService = {
      getOrThrow: jest.fn().mockReturnValue('access-secret-at-least-32-chars-long'),
    } as unknown as ConfigService;

    const cachedStrategy = new JwtStrategy(
      configService,
      prisma as unknown as PrismaService,
      revocation as unknown as TokenRevocationService,
      redisService,
    );

    const payload = {
      sub: 'user-1',
      email: 'jane@example.com',
      role: Role.CUSTOMER,
      jti: 'valid-jti-1',
      tokenType: 'access',
    };

    const first = await cachedStrategy.validate(payload);
    expect(first.id).toBe('user-1');
    expect(prisma.user.findUnique).toHaveBeenCalledTimes(1);
    expect(redisClient.set).toHaveBeenCalledWith(
      'auth:user:user-1',
      expect.any(String),
      'EX',
      30,
    );

    const second = await cachedStrategy.validate({ ...payload, jti: 'valid-jti-2' });
    expect(second.id).toBe('user-1');
    expect(prisma.user.findUnique).toHaveBeenCalledTimes(1);
  });
});
