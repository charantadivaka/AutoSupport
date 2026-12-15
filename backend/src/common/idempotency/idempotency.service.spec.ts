import { ExecutionContext, UnprocessableEntityException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of } from 'rxjs';
import { IdempotencyInterceptor } from './idempotency.interceptor';
import { IdempotencyService } from './idempotency.service';
import { RedisService } from '../redis/redis.service';

describe('IdempotencyService', () => {
  let service: IdempotencyService;

  beforeEach(() => {
    service = new IdempotencyService();
  });

  afterEach(() => {
    service.onModuleDestroy();
  });

  it('returns undefined for unknown keys', () => {
    expect(service.get('missing')).toBeUndefined();
  });

  it('stores and returns a payload', () => {
    service.set('k1', { id: 'ticket-1' });
    expect(service.get('k1')).toEqual({ id: 'ticket-1' });
  });

  it('expires entries after ttl', () => {
    jest.useFakeTimers();
    service.set('k1', { id: 'ticket-1' }, 1000);
    jest.advanceTimersByTime(1001);
    expect(service.get('k1')).toBeUndefined();
    jest.useRealTimers();
  });

  it('prevents concurrent duplicate locks in memory and rejects mismatched release tokens', async () => {
    const token = await service.acquireLock('req-1', 5000);
    expect(typeof token).toBe('string');
    expect(token).toBeTruthy();

    expect(await service.acquireLock('req-1', 5000)).toBeNull();

    // Wrong owner token must not release active lock
    await service.releaseLock('req-1', 'wrong-token');
    expect(await service.acquireLock('req-1', 5000)).toBeNull();

    // Matching owner token releases lock
    await service.releaseLock('req-1', token!);
    expect(await service.acquireLock('req-1', 5000)).toBeTruthy();
  });

  it('uses Redis SET NX EX, GET/SET EX, and owner-checked Lua unlock when Redis is connected', async () => {
    const store = new Map<string, string>();
    const mockClient = {
      get: jest.fn(async (k: string) => store.get(k) ?? null),
      set: jest.fn(async (k: string, v: string, ...args: (string | number)[]) => {
        if (args.includes('NX') && store.has(k)) {
          return null;
        }
        store.set(k, v);
        return 'OK';
      }),
      eval: jest.fn(async (_script: string, _numKeys: number, key: string, token: string) => {
        if (store.get(key) === token) {
          store.delete(key);
          return 1;
        }
        return 0;
      }),
    };
    const mockRedisService = {
      getClient: () => mockClient,
    } as unknown as RedisService;

    const redisBacked = new IdempotencyService(mockRedisService);
    const lockToken = await redisBacked.acquireLock('key-1', 10_000);
    expect(lockToken).toBeTruthy();
    expect(await redisBacked.acquireLock('key-1', 10_000)).toBeNull();
    expect(mockClient.set).toHaveBeenCalledWith(
      'idemp:lock:key-1',
      lockToken,
      'EX',
      10,
      'NX',
    );

    await redisBacked.setAsync('key-1', { ticketId: 't-123' }, 60_000);
    expect(mockClient.set).toHaveBeenCalledWith(
      'idemp:resp:key-1',
      JSON.stringify({ value: { ticketId: 't-123' } }),
      'EX',
      60,
    );
    expect(await redisBacked.getAsync('key-1')).toEqual({ ticketId: 't-123' });

    // Stale/wrong token must keep lock intact
    await redisBacked.releaseLock('key-1', 'stale-token');
    expect(await redisBacked.acquireLock('key-1', 10_000)).toBeNull();

    await redisBacked.releaseLock('key-1', lockToken!);
    expect(mockClient.eval).toHaveBeenCalledWith(
      expect.stringContaining('redis.call("GET", KEYS[1]) == ARGV[1]'),
      1,
      'idemp:lock:key-1',
      lockToken,
    );
    expect(await redisBacked.acquireLock('key-1', 10_000)).toBeTruthy();
    redisBacked.onModuleDestroy();
  });

  describe('IdempotencyInterceptor', () => {
    const createMockContext = (body: Record<string, unknown>, idempKey = 'idem-123') => {
      const headers: Record<string, string> = {};
      const req = {
        method: 'POST',
        originalUrl: '/api/tickets',
        url: '/api/tickets',
        user: { id: 'cust-1' },
        headers: { 'idempotency-key': idempKey },
        body,
      };
      const res = {
        setHeader: jest.fn((name: string, val: string) => {
          headers[name] = val;
        }),
      };
      const ctx = {
        getHandler: () => (() => undefined),
        switchToHttp: () => ({
          getRequest: () => req,
          getResponse: () => res,
        }),
      } as unknown as ExecutionContext;
      return { ctx, res, headers };
    };

    it('replays cached responses for equivalent bodies regardless of key order and rejects payload mismatches', async () => {
      const reflector = { get: jest.fn().mockReturnValue(true) } as unknown as Reflector;
      const interceptor = new IdempotencyInterceptor(service, reflector);

      const first = createMockContext({ subject: 'Broken', priority: 'HIGH' });
      const firstResult = await lastValueFrom(
        interceptor.intercept(first.ctx, { handle: () => of({ id: 'ticket-1' }) }),
      );
      expect(firstResult).toEqual({ id: 'ticket-1' });

      // Same semantic body, reversed keys -> valid replay
      const replay = createMockContext({ priority: 'HIGH', subject: 'Broken' });
      const replayResult = await lastValueFrom(
        interceptor.intercept(replay.ctx, {
          handle: () => {
            throw new Error('Should not re-execute handler');
          },
        }),
      );
      expect(replayResult).toEqual({ id: 'ticket-1' });
      expect(replay.headers['X-Idempotency-Replayed']).toBe('true');

      // Different payload with same Idempotency-Key -> 422 UnprocessableEntityException
      const mismatch = createMockContext({ subject: 'Different', priority: 'LOW' });
      await expect(
        lastValueFrom(
          interceptor.intercept(mismatch.ctx, { handle: () => of({ id: 'ticket-2' }) }),
        ),
      ).rejects.toThrow(UnprocessableEntityException);
    });
  });
});
