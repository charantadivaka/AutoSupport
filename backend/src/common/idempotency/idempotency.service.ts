import { Injectable, OnModuleDestroy, OnModuleInit, Logger, Optional } from '@nestjs/common';
import { RedisService } from '../redis/redis.service';

interface CacheEntry {
  expiresAt: number;
  body: unknown;
}

const DEFAULT_TTL_MS = 10 * 60 * 1000;      // 10 minutes
const DEFAULT_LOCK_TTL_MS = 30 * 1000;      // 30 seconds for in-flight lock
const EVICTION_INTERVAL_MS = 5 * 60 * 1000; // sweep every 5 minutes

/**
 * Distributed replay cache and in-flight lock for idempotent POST endpoints.
 * Uses Redis (`SET EX` / `SET NX EX`) when Redis is connected and falls back
 * seamlessly to in-memory Maps when Redis is unconfigured or offline.
 */
@Injectable()
export class IdempotencyService implements OnModuleInit, OnModuleDestroy {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly locks = new Map<string, number>();
  private readonly logger = new Logger(IdempotencyService.name);
  private evictionTimer: NodeJS.Timeout | null = null;

  constructor(@Optional() private readonly redisService?: RedisService) {}

  onModuleInit() {
    this.evictionTimer = setInterval(() => this.evictExpired(), EVICTION_INTERVAL_MS);
    if (this.evictionTimer.unref) {
      this.evictionTimer.unref();
    }
  }

  onModuleDestroy() {
    if (this.evictionTimer) {
      clearInterval(this.evictionTimer);
      this.evictionTimer = null;
    }
  }

  private evictExpired(): void {
    const now = Date.now();
    let evicted = 0;
    for (const [key, entry] of this.cache.entries()) {
      if (now > entry.expiresAt) {
        this.cache.delete(key);
        evicted++;
      }
    }
    for (const [key, expiresAt] of this.locks.entries()) {
      if (now > expiresAt) {
        this.locks.delete(key);
      }
    }
    if (evicted > 0) {
      this.logger.debug(
        `Idempotency cache eviction: removed ${evicted} expired entries (${this.cache.size} remaining)`,
      );
    }
  }

  get(key: string): unknown | undefined {
    const entry = this.cache.get(key);
    if (!entry) {
      return undefined;
    }
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return undefined;
    }
    return entry.body;
  }

  set(key: string, body: unknown, ttlMs = DEFAULT_TTL_MS): void {
    this.cache.set(key, {
      body,
      expiresAt: Date.now() + ttlMs,
    });
  }

  async getAsync(key: string): Promise<unknown | undefined> {
    const client = this.redisService?.getClient() ?? null;
    if (client) {
      try {
        const raw = await client.get(`idemp:resp:${key}`);
        if (raw === null) {
          return undefined;
        }
        const parsed = JSON.parse(raw) as { value?: unknown };
        return parsed.value;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Redis idempotency get failed (${message}); using in-memory store`);
      }
    }
    return this.get(key);
  }

  async setAsync(key: string, body: unknown, ttlMs = DEFAULT_TTL_MS): Promise<void> {
    const client = this.redisService?.getClient() ?? null;
    if (client) {
      try {
        const ttlSec = Math.max(1, Math.ceil(ttlMs / 1000));
        const serialized = JSON.stringify({ value: body === undefined ? null : body });
        await client.set(`idemp:resp:${key}`, serialized, 'EX', ttlSec);
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Redis idempotency set failed (${message}); using in-memory store`);
      }
    }
    this.set(key, body, ttlMs);
  }

  async acquireLock(key: string, lockTtlMs = DEFAULT_LOCK_TTL_MS): Promise<boolean> {
    const client = this.redisService?.getClient() ?? null;
    if (client) {
      try {
        const ttlSec = Math.max(1, Math.ceil(lockTtlMs / 1000));
        const res = await client.set(`idemp:lock:${key}`, '1', 'EX', ttlSec, 'NX');
        return res === 'OK';
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Redis idempotency lock failed (${message}); using in-memory lock`);
      }
    }

    const now = Date.now();
    const existingExpiry = this.locks.get(key);
    if (existingExpiry && now <= existingExpiry) {
      return false;
    }
    this.locks.set(key, now + lockTtlMs);
    return true;
  }

  async releaseLock(key: string): Promise<void> {
    this.locks.delete(key);
    const client = this.redisService?.getClient() ?? null;
    if (client) {
      try {
        await client.del(`idemp:lock:${key}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Redis idempotency unlock failed (${message})`);
      }
    }
  }

  clear(): void {
    this.cache.clear();
    this.locks.clear();
  }
}
