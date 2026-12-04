import { Injectable, Logger, OnApplicationShutdown, Optional } from '@nestjs/common';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface';
import { RedisService } from './redis.service';

const INCREMENT_LUA_SCRIPT = `
local blockPttl = redis.call('PTTL', KEYS[2])
if blockPttl > 0 then
  local hitPttl = redis.call('PTTL', KEYS[1])
  if hitPttl < 0 then hitPttl = 0 end
  local hits = tonumber(redis.call('GET', KEYS[1]) or ARGV[2])
  return { hits, hitPttl, 1, blockPttl }
end

local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local pttl = redis.call('PTTL', KEYS[1])
if pttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  pttl = tonumber(ARGV[1])
end

local limit = tonumber(ARGV[2])
local blockMs = tonumber(ARGV[3])
if current > limit then
  if blockMs > 0 then
    redis.call('SET', KEYS[2], '1', 'PX', blockMs)
    return { current, pttl, 1, blockMs }
  end
  return { current, pttl, 1, pttl }
end

return { current, pttl, 0, 0 }
`;

@Injectable()
export class RedisThrottlerStorage implements ThrottlerStorage, OnApplicationShutdown {
  private readonly logger = new Logger(RedisThrottlerStorage.name);
  private readonly fallback = new ThrottlerStorageService();

  constructor(@Optional() private readonly redisService?: RedisService) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const client = this.redisService?.getClient() ?? null;
    if (!client) {
      return this.fallback.increment(key, ttl, limit, blockDuration, throttlerName);
    }

    const hitKey = `throttle:${throttlerName}:${key}`;
    const blockKey = `throttle:block:${throttlerName}:${key}`;

    try {
      const result = (await client.eval(
        INCREMENT_LUA_SCRIPT,
        2,
        hitKey,
        blockKey,
        String(ttl),
        String(limit),
        String(blockDuration),
      )) as [number | string, number | string, number | string, number | string];

      const totalHits = Number(result[0]);
      const timeToExpireMs = Math.max(0, Number(result[1]));
      const isBlocked = Number(result[2]) === 1;
      const timeToBlockExpireMs = Math.max(0, Number(result[3]));

      return {
        totalHits,
        timeToExpire: Math.ceil(timeToExpireMs / 1000),
        isBlocked,
        timeToBlockExpire: isBlocked ? Math.ceil(timeToBlockExpireMs / 1000) : 0,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Redis throttler failed (${message}); falling back to in-memory storage`);
      return this.fallback.increment(key, ttl, limit, blockDuration, throttlerName);
    }
  }

  onApplicationShutdown(): void {
    this.fallback.onApplicationShutdown();
  }
}
