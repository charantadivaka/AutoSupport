import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '../common/redis/redis.service';

export type RefreshConsumeStatus =
  | 'OK'
  | 'REPLAYED'
  | 'FAMILY_REVOKED'
  | 'REVOKED'
  | 'MISSING';

const CONSUME_REFRESH_LUA_SCRIPT = `
if redis.call('EXISTS', KEYS[3]) == 1 then
  redis.call('SET', KEYS[2], 'revoked', 'EX', ARGV[1])
  return 'REVOKED'
end

local familyState = redis.call('GET', KEYS[2])
if familyState == 'revoked' then
  return 'FAMILY_REVOKED'
end

local tokenState = redis.call('GET', KEYS[1])
if not tokenState then
  return 'MISSING'
end

if tokenState == 'consumed' then
  redis.call('SET', KEYS[2], 'revoked', 'EX', ARGV[1])
  return 'REPLAYED'
end

redis.call('SET', KEYS[1], 'consumed', 'EX', ARGV[2])
return 'OK'
`;

interface MemoryRevocationEntry {
  expiresAt: number;
}

interface MemoryRefreshEntry {
  state: 'active' | 'consumed';
  familyId: string;
  userId: string;
  expiresAt: number;
}

const EVICTION_INTERVAL_MS = 5 * 60 * 1000;
const REVOKED_KEY_PREFIX = 'auth:revoked:';
const REFRESH_TOKEN_PREFIX = 'auth:rt:';
const REFRESH_FAMILY_PREFIX = 'auth:rt:family:';

@Injectable()
export class TokenRevocationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TokenRevocationService.name);
  private readonly revokedMemory = new Map<string, MemoryRevocationEntry>();
  private readonly refreshMemory = new Map<string, MemoryRefreshEntry>();
  private readonly revokedFamiliesMemory = new Map<string, MemoryRevocationEntry>();
  private evictionTimer: NodeJS.Timeout | null = null;

  constructor(
    @Optional() private readonly redisService?: RedisService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  onModuleInit(): void {
    const nodeEnv =
      this.configService?.get<string>('NODE_ENV') ?? process.env.NODE_ENV ?? 'development';

    if (nodeEnv === 'production' && !this.redisService?.isConfigured()) {
      throw new Error(
        'REDIS_URL must be configured in production for JWT revocation and refresh rotation',
      );
    }

    if (nodeEnv !== 'test' && !this.redisService?.isConfigured()) {
      this.logger.warn(
        'REDIS_URL is not configured in non-production mode; using in-memory token revocation store',
      );
    }

    this.evictionTimer = setInterval(() => this.evictExpiredMemory(), EVICTION_INTERVAL_MS);
    if (this.evictionTimer.unref) {
      this.evictionTimer.unref();
    }
  }

  onModuleDestroy(): void {
    if (this.evictionTimer) {
      clearInterval(this.evictionTimer);
      this.evictionTimer = null;
    }
  }

  private mustUseRedis(): boolean {
    const nodeEnv =
      this.configService?.get<string>('NODE_ENV') ?? process.env.NODE_ENV ?? 'development';
    if (nodeEnv === 'production') {
      return true;
    }
    return Boolean(this.redisService?.isConfigured());
  }

  private getRequiredRedisClient() {
    const client = this.redisService?.getClient() ?? null;
    if (this.mustUseRedis() && !client) {
      throw new ServiceUnavailableException(
        'Authentication revocation store (Redis) is unavailable',
      );
    }
    return client;
  }

  private evictExpiredMemory(): void {
    const now = Date.now();
    for (const [jti, entry] of this.revokedMemory.entries()) {
      if (now >= entry.expiresAt) {
        this.revokedMemory.delete(jti);
      }
    }
    for (const [jti, entry] of this.refreshMemory.entries()) {
      if (now >= entry.expiresAt) {
        this.refreshMemory.delete(jti);
      }
    }
    for (const [familyId, entry] of this.revokedFamiliesMemory.entries()) {
      if (now >= entry.expiresAt) {
        this.revokedFamiliesMemory.delete(familyId);
      }
    }
  }

  async revoke(jti: string, expiresAtMs: number): Promise<void> {
    if (!jti) {
      return;
    }

    const ttlMs = expiresAtMs - Date.now();
    if (ttlMs <= 0) {
      return;
    }

    const ttlSec = Math.max(1, Math.ceil(ttlMs / 1000));
    const client = this.getRequiredRedisClient();

    if (client) {
      try {
        await client.set(`${REVOKED_KEY_PREFIX}${jti}`, '1', 'EX', ttlSec);
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`Failed to revoke jti ${jti} in Redis: ${message}`);
        throw new ServiceUnavailableException(
          'Authentication revocation store (Redis) failed during revocation',
        );
      }
    }

    this.revokedMemory.set(jti, { expiresAt: expiresAtMs });
  }

  async isRevoked(jti: string): Promise<boolean> {
    if (!jti) {
      return true;
    }

    const client = this.getRequiredRedisClient();

    if (client) {
      try {
        const exists = await client.exists(`${REVOKED_KEY_PREFIX}${jti}`);
        return exists === 1;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`Redis revocation check failed (${message}); failing closed`);
        throw new ServiceUnavailableException(
          'Authentication revocation store (Redis) unavailable',
        );
      }
    }

    const entry = this.revokedMemory.get(jti);
    if (!entry) {
      return false;
    }
    if (Date.now() >= entry.expiresAt) {
      this.revokedMemory.delete(jti);
      return false;
    }
    return true;
  }

  async registerRefreshToken(
    jti: string,
    familyId: string,
    userId: string,
    expiresAtMs: number,
  ): Promise<void> {
    const ttlMs = expiresAtMs - Date.now();
    if (ttlMs <= 0) {
      return;
    }

    const ttlSec = Math.max(1, Math.ceil(ttlMs / 1000));
    const client = this.getRequiredRedisClient();

    if (client) {
      try {
        await client.set(`${REFRESH_TOKEN_PREFIX}${jti}`, `active:${userId}`, 'EX', ttlSec);
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`Failed to register refresh token in Redis: ${message}`);
        throw new ServiceUnavailableException(
          'Authentication session store (Redis) unavailable',
        );
      }
    }

    this.refreshMemory.set(jti, {
      state: 'active',
      familyId,
      userId,
      expiresAt: expiresAtMs,
    });
  }

  async consumeRefreshTokenAtomically(
    jti: string,
    familyId: string,
    expiresAtMs: number,
  ): Promise<RefreshConsumeStatus> {
    if (!jti || !familyId) {
      return 'MISSING';
    }

    const remainingSec = Math.max(1, Math.ceil((expiresAtMs - Date.now()) / 1000));
    const client = this.getRequiredRedisClient();

    if (client) {
      try {
        const status = (await client.eval(
          CONSUME_REFRESH_LUA_SCRIPT,
          3,
          `${REFRESH_TOKEN_PREFIX}${jti}`,
          `${REFRESH_FAMILY_PREFIX}${familyId}`,
          `${REVOKED_KEY_PREFIX}${jti}`,
          String(remainingSec),
          String(remainingSec),
        )) as RefreshConsumeStatus;
        return status;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`Atomic refresh consumption failed (${message}); failing closed`);
        throw new ServiceUnavailableException(
          'Authentication session store (Redis) unavailable',
        );
      }
    }

    const now = Date.now();
    this.evictExpiredMemory();

    if (this.revokedMemory.has(jti)) {
      this.revokedFamiliesMemory.set(familyId, { expiresAt: now + remainingSec * 1000 });
      return 'REVOKED';
    }

    const revokedFamily = this.revokedFamiliesMemory.get(familyId);
    if (revokedFamily && now < revokedFamily.expiresAt) {
      return 'FAMILY_REVOKED';
    }

    const tokenEntry = this.refreshMemory.get(jti);
    if (!tokenEntry || now >= tokenEntry.expiresAt) {
      return 'MISSING';
    }

    if (tokenEntry.state === 'consumed') {
      this.revokedFamiliesMemory.set(familyId, { expiresAt: now + remainingSec * 1000 });
      return 'REPLAYED';
    }

    tokenEntry.state = 'consumed';
    return 'OK';
  }

  async revokeRefreshFamily(familyId: string, ttlMs: number): Promise<void> {
    if (!familyId) {
      return;
    }

    const ttlSec = Math.max(1, Math.ceil(ttlMs / 1000));
    const client = this.getRequiredRedisClient();

    if (client) {
      try {
        await client.set(`${REFRESH_FAMILY_PREFIX}${familyId}`, 'revoked', 'EX', ttlSec);
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`Failed to revoke refresh family ${familyId}: ${message}`);
        throw new ServiceUnavailableException(
          'Authentication revocation store (Redis) unavailable',
        );
      }
    }

    this.revokedFamiliesMemory.set(familyId, { expiresAt: Date.now() + ttlSec * 1000 });
  }
}
