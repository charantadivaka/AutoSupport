import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ThrottlerModuleOptions } from '@nestjs/throttler';
import { THROTTLER_LIMIT } from '@nestjs/throttler/dist/throttler.constants';
import { RedisThrottlerStorage } from '../redis/redis-throttler.storage';

const reflector = new Reflector();

/**
 * Returns true only when a controller or handler explicitly declares
 * `@Throttle({ [throttlerName]: ... })`, preventing specialty buckets
 * (`ai`, `auth`) from rate-limiting unrelated endpoints.
 */
export function hasNamedThrottleLimit(
  throttlerName: string,
  context: ExecutionContext,
): boolean {
  return (
    reflector.getAllAndOverride<number>(`${THROTTLER_LIMIT}${throttlerName}`, [
      context.getHandler(),
      context.getClass(),
    ]) !== undefined
  );
}

export function buildThrottlerOptions(
  storage: RedisThrottlerStorage,
): ThrottlerModuleOptions {
  return {
    storage,
    throttlers: [
      {
        name: 'default',
        ttl: 60000,
        limit: 60,
      },
      {
        name: 'ai',
        ttl: 60000,
        limit: 10,
        skipIf: (context) => !hasNamedThrottleLimit('ai', context),
      },
      {
        name: 'auth',
        ttl: 60000,
        limit: 10,
        skipIf: (context) => !hasNamedThrottleLimit('auth', context),
      },
    ],
  };
}
