import { Injectable, OnModuleDestroy, OnModuleInit, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { RedisService } from '../redis/redis.service';

interface CacheEntry {
  expiresAt: number;
  body: unknown;
  requestHash?: string;
}

interface LockEntry {
  token: string;
  expiresAt: number;
}

export interface IdempotencyRecord {
  body: unknown;
  requestHash?: string;
}

const DEFAULT_TTL_MS = 10 * 60 * 1000;      // 10 minutes
const DEFAULT_LOCK_TTL_MS = 30 * 1000;      // 30 seconds for in-flight lock
const EVICTION_INTERVAL_MS = 5 * 60 * 1000; // sweep every 5 minutes

const RELEASE_LOCK_LUA = `
  if redis.call("GET", KEYS[1]) == ARGV[1] then
    return redis.call("DEL", KEYS[1])
  else
    return 0
  end
`;

/**
 * Distributed replay cache and token-verified in-flight lock for idempotent POST endpoints.
 * Uses Redis (`SET NX EX` / Lua `GET == token -> DEL`) when Redis is connected and falls back
 * seamlessly to in-memory Maps when Redis is unconfigured or offline.
 */
@Injectable()
export class IdempotencyService implements OnModuleInit, OnModuleDestroy {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly locks = new Map<string, LockEntry>();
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
    for (const [key, entry] of this.locks.entries()) {
      if (now > entry.expiresAt) {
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
    return this.getRecord(key)?.body;
  }

  getRecord(key: string): IdempotencyRecord | undefined {
    const entry = this.cache.get(key);
    if (!entry) {
      return undefined;
    }
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return undefined;
    }
    return { body: entry.body, requestHash: entry.requestHash };
  }

  set(key: string, body: unknown, ttlMs = DEFAULT_TTL_MS, requestHash?: string): void {
    this.cache.set(key, {
      body,
      expiresAt: Date.now() + ttlMs,
      ...(requestHash !== undefined ? { requestHash } : {}),
    });
  }

  async getAsync(key: string): Promise<unknown | undefined> {
    const record = await this.getRecordAsync(key);
    return record?.body;
  }

  async getRecordAsync(key: string): Promise<IdempotencyRecord | undefined> {
    const client = this.redisService?.getClient() ?? null;
    if (client) {
      try {
        const raw = await client.get(`idemp:resp:${key}`);
        if (raw === null) {
          return undefined;
        }
        const parsed = JSON.parse(raw) as { value?: unknown; requestHash?: string };
        return {
          body: parsed.value,
          requestHash: parsed.requestHash,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Redis idempotency get failed (${message}); using in-memory store`);
      }
    }
    return this.getRecord(key);
  }

  async setAsync(
    key: string,
    body: unknown,
    ttlMs = DEFAULT_TTL_MS,
    requestHash?: string,
  ): Promise<void> {
    const client = this.redisService?.getClient() ?? null;
    if (client) {
      try {
        const ttlSec = Math.max(1, Math.ceil(ttlMs / 1000));
        const payload =
          requestHash !== undefined
            ? { value: body === undefined ? null : body, requestHash }
            : { value: body === undefined ? null : body };
        await client.set(`idemp:resp:${key}`, JSON.stringify(payload), 'EX', ttlSec);
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Redis idempotency set failed (${message}); using in-memory store`);
      }
    }
    this.set(key, body, ttlMs, requestHash);
  }

  async acquireLock(key: string, lockTtlMs = DEFAULT_LOCK_TTL_MS): Promise<string | null> {
    const token = randomUUID();
    const client = this.redisService?.getClient() ?? null;
    if (client) {
      try {
        const ttlSec = Math.max(1, Math.ceil(lockTtlMs / 1000));
        const res = await client.set(`idemp:lock:${key}`, token, 'EX', ttlSec, 'NX');
        return res === 'OK' ? token : null;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Redis idempotency lock failed (${message}); using in-memory lock`);
      }
    }

    const now = Date.now();
    const existing = this.locks.get(key);
    if (existing && now <= existing.expiresAt) {
      return null;
    }
    this.locks.set(key, { token, expiresAt: now + lockTtlMs });
    return token;
  }

  async releaseLock(key: string, token: string): Promise<void> {
    const existing = this.locks.get(key);
    if (existing && existing.token === token) {
      this.locks.delete(key);
    }

    const client = this.redisService?.getClient() ?? null;
    if (client) {
      try {
        await client.eval(RELEASE_LOCK_LUA, 1, `idemp:lock:${key}`, token);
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
