import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '../common/redis/redis.service';
import { TokenRevocationService } from './token-revocation.service';

describe('TokenRevocationService', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('stores and cleans expired revocations in memory in test mode', async () => {
    jest.useFakeTimers();
    const service = new TokenRevocationService(
      { isConfigured: () => false, getClient: () => null } as unknown as RedisService,
      { get: () => 'test' } as unknown as ConfigService,
    );

    const now = Date.now();
    await service.revoke('jti-1', now + 5000);
    expect(await service.isRevoked('jti-1')).toBe(true);
    expect(await service.isRevoked('')).toBe(true);

    jest.advanceTimersByTime(5001);
    expect(await service.isRevoked('jti-1')).toBe(false);
    service.onModuleDestroy();
  });

  it('uses Redis auth:revoked:<jti> key with remaining TTL when Redis is ready', async () => {
    const store = new Map<string, string>();
    const setMock = jest.fn(async (key: string, val: string) => {
      store.set(key, val);
      return 'OK';
    });
    const existsMock = jest.fn(async (key: string) => (store.has(key) ? 1 : 0));

    const service = new TokenRevocationService(
      {
        isConfigured: () => true,
        getClient: () => ({ set: setMock, exists: existsMock }),
      } as unknown as RedisService,
      { get: () => 'production' } as unknown as ConfigService,
    );

    await service.revoke('jti-prod', Date.now() + 30_000);
    expect(setMock).toHaveBeenCalledWith(
      'auth:revoked:jti-prod',
      '1',
      'EX',
      expect.any(Number),
    );
    expect(await service.isRevoked('jti-prod')).toBe(true);
    service.onModuleDestroy();
  });

  it('fails closed in production when Redis is unavailable', async () => {
    const service = new TokenRevocationService(
      { isConfigured: () => true, getClient: () => null } as unknown as RedisService,
      { get: (k: string) => (k === 'NODE_ENV' ? 'production' : undefined) } as unknown as ConfigService,
    );

    await expect(service.revoke('jti-fail', Date.now() + 60_000)).rejects.toThrow(
      ServiceUnavailableException,
    );
    await expect(service.isRevoked('jti-fail')).rejects.toThrow(
      ServiceUnavailableException,
    );
    await expect(
      service.consumeRefreshTokenAtomically('rt-1', 'fam-1', Date.now() + 60_000),
    ).rejects.toThrow(ServiceUnavailableException);
    service.onModuleDestroy();
  });

  it('throws onModuleInit in production when REDIS_URL is not configured', () => {
    const service = new TokenRevocationService(
      { isConfigured: () => false, getClient: () => null } as unknown as RedisService,
      { get: () => 'production' } as unknown as ConfigService,
    );

    expect(() => service.onModuleInit()).toThrow(/REDIS_URL/);
    service.onModuleDestroy();
  });

  it('consumes refresh tokens atomically and revokes family on replay', async () => {
    const service = new TokenRevocationService(
      { isConfigured: () => false, getClient: () => null } as unknown as RedisService,
      { get: () => 'test' } as unknown as ConfigService,
    );

    const exp = Date.now() + 60_000;
    await service.registerRefreshToken('rt-1', 'fam-1', 'user-1', exp);
    await service.registerRefreshToken('rt-2', 'fam-1', 'user-1', exp);

    const [first, second] = await Promise.all([
      service.consumeRefreshTokenAtomically('rt-1', 'fam-1', exp),
      service.consumeRefreshTokenAtomically('rt-1', 'fam-1', exp),
    ]);

    expect([first, second].sort()).toEqual(['OK', 'REPLAYED']);
    // Subsequent token in the same family must be rejected cleanly
    expect(await service.consumeRefreshTokenAtomically('rt-2', 'fam-1', exp)).toBe(
      'FAMILY_REVOKED',
    );
    service.onModuleDestroy();
  });
});
