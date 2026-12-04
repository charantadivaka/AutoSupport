import { RedisThrottlerStorage } from './redis-throttler.storage';
import { RedisService } from './redis.service';

describe('RedisThrottlerStorage', () => {
  let storage: RedisThrottlerStorage;

  afterEach(() => {
    storage?.onApplicationShutdown();
  });

  it('uses Redis Lua eval when Redis client is ready', async () => {
    const evalMock = jest.fn().mockResolvedValue([3, 45000, 0, 0]);
    const mockRedisService = {
      getClient: () => ({ eval: evalMock }),
    } as unknown as RedisService;

    storage = new RedisThrottlerStorage(mockRedisService);
    const record = await storage.increment('client-1', 60000, 10, 60000, 'default');

    expect(evalMock).toHaveBeenCalledTimes(1);
    expect(record).toEqual({
      totalHits: 3,
      timeToExpire: 45,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
  });

  it('returns blocked status when Redis Lua reports limit exceeded', async () => {
    const evalMock = jest.fn().mockResolvedValue([11, 20000, 1, 60000]);
    const mockRedisService = {
      getClient: () => ({ eval: evalMock }),
    } as unknown as RedisService;

    storage = new RedisThrottlerStorage(mockRedisService);
    const record = await storage.increment('client-1', 60000, 10, 60000, 'ai');

    expect(record).toEqual({
      totalHits: 11,
      timeToExpire: 20,
      isBlocked: true,
      timeToBlockExpire: 60,
    });
  });

  it('falls back to in-memory storage when Redis is unavailable or throws', async () => {
    const evalMock = jest.fn().mockRejectedValue(new Error('READONLY'));
    const mockRedisService = {
      getClient: () => ({ eval: evalMock }),
    } as unknown as RedisService;

    storage = new RedisThrottlerStorage(mockRedisService);
    const first = await storage.increment('fallback-key', 60000, 1, 60000, 'default');
    const second = await storage.increment('fallback-key', 60000, 1, 60000, 'default');

    expect(first.totalHits).toBe(1);
    expect(first.isBlocked).toBe(false);
    expect(second.isBlocked).toBe(true);
  });
});
