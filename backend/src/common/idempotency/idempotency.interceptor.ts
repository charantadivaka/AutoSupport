import {
  CallHandler,
  ConflictException,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable, from, of } from 'rxjs';
import { concatMap, finalize, switchMap } from 'rxjs/operators';
import { IDEMPOTENCY_METADATA_KEY } from './idempotency.decorator';
import { IdempotencyService } from './idempotency.service';

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    private readonly store: IdempotencyService,
    private readonly reflector: Reflector,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const isIdempotent = this.reflector.get<boolean>(
      IDEMPOTENCY_METADATA_KEY,
      context.getHandler(),
    );
    if (!isIdempotent) {
      return next.handle();
    }

    const http = context.switchToHttp();
    const req = http.getRequest();
    const res = http.getResponse();
    const header = req.headers['idempotency-key'];
    if (typeof header !== 'string' || header.trim().length === 0) {
      return next.handle();
    }

    const userId = req.user?.id || 'anonymous';
    const cacheKey = `${req.method}:${req.originalUrl || req.url}:${userId}:${header.trim()}`;

    return from(this.prepareRequest(cacheKey)).pipe(
      switchMap((preparation) => {
        if (preparation.hit) {
          res.setHeader('X-Idempotency-Replayed', 'true');
          return of(preparation.body);
        }

        return next.handle().pipe(
          concatMap(async (body) => {
            await this.store.setAsync(cacheKey, body);
            return body;
          }),
          finalize(() => {
            void this.store.releaseLock(cacheKey);
          }),
        );
      }),
    );
  }

  private async prepareRequest(
    cacheKey: string,
  ): Promise<{ hit: true; body: unknown } | { hit: false }> {
    const cached = await this.store.getAsync(cacheKey);
    if (cached !== undefined) {
      return { hit: true, body: cached };
    }

    const locked = await this.store.acquireLock(cacheKey);
    if (!locked) {
      throw new ConflictException(
        'A request with this Idempotency-Key is already in progress. Please retry shortly.',
      );
    }

    return { hit: false };
  }
}
