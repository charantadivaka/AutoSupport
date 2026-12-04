import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CsrfOriginGuard } from './csrf-origin.guard';

describe('CsrfOriginGuard', () => {
  const makeContext = (req: Record<string, unknown>) =>
    ({
      getType: () => 'http',
      switchToHttp: () => ({
        getRequest: () => req,
      }),
    }) as unknown as ExecutionContext;

  it('allows safe GET/HEAD/OPTIONS requests without Origin checks', () => {
    const guard = new CsrfOriginGuard({
      get: (k: string) => (k === 'NODE_ENV' ? 'production' : undefined),
    } as unknown as ConfigService);

    expect(guard.canActivate(makeContext({ method: 'GET', headers: {} }))).toBe(true);
    expect(guard.canActivate(makeContext({ method: 'HEAD', headers: {} }))).toBe(true);
  });

  it('allows explicit Bearer-only external requests without cookies', () => {
    const guard = new CsrfOriginGuard({
      get: (k: string) => (k === 'NODE_ENV' ? 'production' : undefined),
    } as unknown as ConfigService);

    expect(
      guard.canActivate(
        makeContext({
          method: 'POST',
          headers: { authorization: 'Bearer external-jwt' },
          cookies: {},
        }),
      ),
    ).toBe(true);
  });

  it('rejects untrusted cross-origin mutations and missing Origin in production', () => {
    const guard = new CsrfOriginGuard({
      get: (k: string) => {
        if (k === 'NODE_ENV') return 'production';
        if (k === 'FRONTEND_URL') return 'https://app.autosupport.example';
        return undefined;
      },
    } as unknown as ConfigService);

    expect(() =>
      guard.canActivate(
        makeContext({
          method: 'POST',
          headers: { origin: 'https://evil.example' },
          cookies: { jwt_token: 'cookie-jwt' },
        }),
      ),
    ).toThrow(ForbiddenException);

    expect(() =>
      guard.canActivate(
        makeContext({
          method: 'POST',
          headers: {},
          cookies: { jwt_token: 'cookie-jwt' },
        }),
      ),
    ).toThrow(ForbiddenException);

    expect(
      guard.canActivate(
        makeContext({
          method: 'POST',
          headers: { origin: 'https://app.autosupport.example' },
          cookies: { jwt_token: 'cookie-jwt' },
        }),
      ),
    ).toBe(true);
  });

  it('enforces double-submit X-CSRF-Token when COOKIE_SAME_SITE=none', () => {
    const guard = new CsrfOriginGuard({
      get: (k: string) => {
        if (k === 'NODE_ENV') return 'production';
        if (k === 'FRONTEND_URL') return 'https://app.autosupport.example';
        if (k === 'COOKIE_SAME_SITE') return 'none';
        return undefined;
      },
    } as unknown as ConfigService);

    expect(() =>
      guard.canActivate(
        makeContext({
          method: 'POST',
          headers: { origin: 'https://app.autosupport.example' },
          cookies: { jwt_token: 'cookie-jwt', csrf_token: 'secret-csrf' },
        }),
      ),
    ).toThrow(ForbiddenException);

    expect(
      guard.canActivate(
        makeContext({
          method: 'POST',
          headers: {
            origin: 'https://app.autosupport.example',
            'x-csrf-token': 'secret-csrf',
          },
          cookies: { jwt_token: 'cookie-jwt', csrf_token: 'secret-csrf' },
        }),
      ),
    ).toBe(true);
  });
});
