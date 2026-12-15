import {
  CallHandler,
  ConflictException,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash } from 'crypto';
import { Observable, from, of } from 'rxjs';
import { concatMap, finalize, switchMap } from 'rxjs/operators';
import { IDEMPOTENCY_METADATA_KEY } from './idempotency.decorator';
import { IdempotencyService } from './idempotency.service';

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
    .join(',')}}`;
}

function computeRequestHash(body: unknown): string {
  return createHash('sha256')
    .update(stableStringify(body ?? null))
    .digest('hex');
}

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
    const requestHash = computeRequestHash(req.body);

    return from(this.prepareRequest(cacheKey, requestHash)).pipe(
      switchMap((preparation) => {
        if (preparation.hit) {
          res.setHeader('X-Idempotency-Replayed', 'true');
          return of(preparation.body);
        }

        const { lockToken } = preparation;
        return next.handle().pipe(
          concatMap(async (body) => {
            await this.store.setAsync(cacheKey, body, undefined, requestHash);
            return body;
          }),
          finalize(() => {
            void this.store.releaseLock(cacheKey, lockToken);
          }),
        );
      }),
    );
  }

  private async prepareRequest(
    cacheKey: string,
    requestHash: string,
  ): Promise<{ hit: true; body: unknown } | { hit: false; lockToken: string }> {
    const cached = await this.store.getRecordAsync(cacheKey);
    if (cached !== undefined) {
      if (cached.requestHash && cached.requestHash !== requestHash) {
        throw new UnprocessableEntityException(
          'Idempotency-Key was already used with a different request payload.',
        );
      }
      return { hit: true, body: cached.body };
    }

    const lockToken = await this.store.acquireLock(cacheKey);
    if (!lockToken) {
      throw new ConflictException(
        'A request with this Idempotency-Key is already in progress. Please retry shortly.',
      );
    }

    return { hit: false, lockToken };
  }
}
