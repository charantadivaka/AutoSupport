import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

export interface RedisHealthStatus {
  status: 'healthy' | 'degraded' | 'disabled';
  redis: 'connected' | 'disconnected' | 'not_configured';
  latencyMs?: number;
  details?: string;
}

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private client: Redis | null = null;
  private readonly redisUrl: string | undefined;

  constructor(@Optional() private readonly configService?: ConfigService) {
    const rawUrl =
      this.configService?.get<string>('REDIS_URL') ?? process.env.REDIS_URL;
    const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    const isTestEnv =
      (this.configService?.get<string>('NODE_ENV') ?? process.env.NODE_ENV) === 'test';
    const allowRedisInTest =
      (this.configService?.get<string>('ENABLE_REDIS_IN_TEST') ??
        process.env.ENABLE_REDIS_IN_TEST) === 'true';

    this.redisUrl =
      (!isTestEnv || allowRedisInTest) && trimmed.length > 0 ? trimmed : undefined;

    if (this.redisUrl) {
      this.client = new Redis(this.redisUrl, {
        lazyConnect: true,
        connectTimeout: 2000,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
        retryStrategy: (times) => Math.min(times * 500, 5000),
      });

      this.client.on('error', (err) => {
        this.logger.warn(`Redis connection error: ${err.message}`);
      });

      this.client.on('ready', () => {
        this.logger.log('Connected to Redis');
      });
    }
  }

  async onModuleInit(): Promise<void> {
    if (!this.client) {
      this.logger.log('REDIS_URL not configured (or test env); using in-memory fallback stores');
      return;
    }

    try {
      await this.client.connect();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `Initial Redis connection failed (${message}); falling back to in-memory stores until Redis is reachable`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.client) {
      return;
    }

    try {
      if (this.client.status === 'ready' || this.client.status === 'connecting') {
        await this.client.quit();
      } else {
        this.client.disconnect();
      }
    } catch {
      this.client.disconnect();
    }
  }

  isConfigured(): boolean {
    return Boolean(this.redisUrl);
  }

  isReady(): boolean {
    return this.client !== null && this.client.status === 'ready';
  }

  getClient(): Redis | null {
    return this.isReady() ? this.client : null;
  }

  createSubscriberClient(): Redis | null {
    if (!this.client) {
      return null;
    }

    const subscriber = this.client.duplicate({
      lazyConnect: true,
      maxRetriesPerRequest: null,
      enableOfflineQueue: true,
    });
    subscriber.on('error', (err) => {
      this.logger.warn(`Redis subscriber error: ${err.message}`);
    });
    return subscriber;
  }

  async ping(): Promise<RedisHealthStatus> {
    if (!this.redisUrl || !this.client) {
      return {
        status: 'disabled',
        redis: 'not_configured',
        details: 'REDIS_URL not set; using in-memory stores',
      };
    }

    if (this.client.status !== 'ready') {
      return {
        status: 'degraded',
        redis: 'disconnected',
        details: `Redis client status: ${this.client.status}`,
      };
    }

    const start = Date.now();
    try {
      const pong = await this.client.ping();
      return {
        status: pong === 'PONG' ? 'healthy' : 'degraded',
        redis: pong === 'PONG' ? 'connected' : 'disconnected',
        latencyMs: Date.now() - start,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        status: 'degraded',
        redis: 'disconnected',
        details: message,
      };
    }
  }
}
