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

  it('prevents concurrent duplicate locks in memory and allows retry after release', async () => {
    expect(await service.acquireLock('req-1', 5000)).toBe(true);
    expect(await service.acquireLock('req-1', 5000)).toBe(false);
    await service.releaseLock('req-1');
    expect(await service.acquireLock('req-1', 5000)).toBe(true);
  });

  it('uses Redis SET NX EX and GET/SET EX when Redis is connected', async () => {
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
      del: jest.fn(async (k: string) => {
        store.delete(k);
        return 1;
      }),
    };
    const mockRedisService = {
      getClient: () => mockClient,
    } as unknown as RedisService;

    const redisBacked = new IdempotencyService(mockRedisService);
    expect(await redisBacked.acquireLock('key-1', 10_000)).toBe(true);
    expect(await redisBacked.acquireLock('key-1', 10_000)).toBe(false);
    expect(mockClient.set).toHaveBeenCalledWith('idemp:lock:key-1', '1', 'EX', 10, 'NX');

    await redisBacked.setAsync('key-1', { ticketId: 't-123' }, 60_000);
    expect(mockClient.set).toHaveBeenCalledWith(
      'idemp:resp:key-1',
      JSON.stringify({ value: { ticketId: 't-123' } }),
      'EX',
      60,
    );
    expect(await redisBacked.getAsync('key-1')).toEqual({ ticketId: 't-123' });

    await redisBacked.releaseLock('key-1');
    expect(await redisBacked.acquireLock('key-1', 10_000)).toBe(true);
    redisBacked.onModuleDestroy();
  });
});
