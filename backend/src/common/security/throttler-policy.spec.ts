import { Controller, ExecutionContext, Get } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  SkipThrottle,
  Throttle,
  ThrottlerException,
  ThrottlerGuard,
  ThrottlerModule,
} from '@nestjs/throttler';
import { RedisThrottlerStorage } from '../redis/redis-throttler.storage';
import { buildThrottlerOptions } from './throttler-policy';

@Controller('probe')
class ProbeController {
  @Get('general')
  general() {
    return 'ok';
  }

  @Get('ai')
  @Throttle({ ai: { limit: 10, ttl: 60000 } })
  aiRoute() {
    return 'ok';
  }

  @Get('ai-strict')
  @Throttle({ ai: { limit: 3, ttl: 60000 } })
  aiStrictRoute() {
    return 'ok';
  }

  @Get('auth-refresh')
  @Throttle({ auth: { limit: 20, ttl: 60000 } })
  authRefreshRoute() {
    return 'ok';
  }

  @Get('health')
  @SkipThrottle()
  healthRoute() {
    return 'ok';
  }
}

describe('Scoped Throttler Policy', () => {
  let guard: ThrottlerGuard;
  let storage: RedisThrottlerStorage;

  const makeContext = (handlerName: keyof ProbeController): ExecutionContext => {
    const headers: Record<string, string | number> = {};
    const handler = ProbeController.prototype[handlerName];
    return {
      getType: () => 'http',
      getClass: () => ProbeController,
      getHandler: () => handler,
      switchToHttp: () => ({
        getRequest: () => ({ ip: '127.0.0.1', headers: {} }),
        getResponse: () => ({
          header: (k: string, v: string | number) => {
            headers[k] = v;
          },
          setHeader: (k: string, v: string | number) => {
            headers[k] = v;
          },
          _headers: headers,
        }),
      }),
    } as unknown as ExecutionContext;
  };

  beforeEach(async () => {
    storage = new RedisThrottlerStorage();
    const moduleRef = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRootAsync({
          useFactory: () => buildThrottlerOptions(storage),
        }),
      ],
      controllers: [ProbeController],
      providers: [
        { provide: RedisThrottlerStorage, useValue: storage },
        ThrottlerGuard,
      ],
    }).compile();

    await moduleRef.init();
    guard = moduleRef.get<ThrottlerGuard>(ThrottlerGuard);
  });

  afterEach(() => {
    storage.onApplicationShutdown();
  });

  it('allows >10 requests per minute on general endpoints up to default 60 limit', async () => {
    for (let i = 0; i < 25; i++) {
      await expect(guard.canActivate(makeContext('general'))).resolves.toBe(true);
    }
  });

  it('enforces ai limit of 10 on @Throttle({ ai }) routes and 3 on stricter ai routes', async () => {
    for (let i = 0; i < 10; i++) {
      await expect(guard.canActivate(makeContext('aiRoute'))).resolves.toBe(true);
    }
    await expect(guard.canActivate(makeContext('aiRoute'))).rejects.toThrow(
      ThrottlerException,
    );

    for (let i = 0; i < 3; i++) {
      await expect(guard.canActivate(makeContext('aiStrictRoute'))).resolves.toBe(
        true,
      );
    }
    await expect(guard.canActivate(makeContext('aiStrictRoute'))).rejects.toThrow(
      ThrottlerException,
    );
  });

  it('allows auth-refresh up to 20 requests/min without being blocked at 10 by ai throttler', async () => {
    for (let i = 0; i < 20; i++) {
      await expect(guard.canActivate(makeContext('authRefreshRoute'))).resolves.toBe(
        true,
      );
    }
    await expect(guard.canActivate(makeContext('authRefreshRoute'))).rejects.toThrow(
      ThrottlerException,
    );
  });

  it('never throttles @SkipThrottle() routes like health or SSE streams', async () => {
    for (let i = 0; i < 70; i++) {
      await expect(guard.canActivate(makeContext('healthRoute'))).resolves.toBe(true);
    }
  });
});
