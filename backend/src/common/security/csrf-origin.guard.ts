import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'crypto';
import { Request } from 'express';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

@Injectable()
export class CsrfOriginGuard implements CanActivate {
  constructor(@Optional() private readonly configService?: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') {
      return true;
    }

    const req = context.switchToHttp().getRequest<Request>();
    const method = (req.method || 'GET').toUpperCase();
    if (SAFE_METHODS.has(method)) {
      return true;
    }

    const hasSessionCookies = Boolean(
      req.cookies?.jwt_token || req.cookies?.refresh_token,
    );
    const authHeader = req.headers.authorization;
    const isExplicitBearerOnly =
      typeof authHeader === 'string' &&
      authHeader.startsWith('Bearer ') &&
      !hasSessionCookies;

    // External API clients using explicit Authorization: Bearer without browser cookies skip CSRF checks
    if (isExplicitBearerOnly) {
      return true;
    }

    const trustedOrigins = this.getTrustedOrigins();
    const requestOrigin = this.extractOrigin(req);

    if (requestOrigin) {
      if (!trustedOrigins.has(requestOrigin)) {
        throw new ForbiddenException(
          `Untrusted request origin: ${requestOrigin}`,
        );
      }
    } else if (hasSessionCookies && this.isProduction()) {
      throw new ForbiddenException(
        'Missing Origin/Referer header on cookie-authenticated mutation',
      );
    }

    // When cross-site SameSite=None cookies are enabled, require double-submit X-CSRF-Token verification
    if (this.requiresDoubleSubmitToken() && hasSessionCookies) {
      const cookieToken = req.cookies?.csrf_token;
      const headerToken = req.headers['x-csrf-token'];
      if (
        typeof cookieToken !== 'string' ||
        typeof headerToken !== 'string' ||
        !this.safeEquals(cookieToken, headerToken)
      ) {
        throw new ForbiddenException('Invalid or missing CSRF token');
      }
    }

    return true;
  }

  private isProduction(): boolean {
    const nodeEnv =
      this.configService?.get<string>('NODE_ENV') ?? process.env.NODE_ENV;
    return nodeEnv === 'production';
  }

  private requiresDoubleSubmitToken(): boolean {
    const sameSite = (
      this.configService?.get<string>('COOKIE_SAME_SITE') ??
      process.env.COOKIE_SAME_SITE ??
      ''
    )
      .trim()
      .toLowerCase();
    const enforce = (
      this.configService?.get<string>('CSRF_ENFORCE_TOKEN') ??
      process.env.CSRF_ENFORCE_TOKEN ??
      ''
    )
      .trim()
      .toLowerCase();
    return sameSite === 'none' || enforce === 'true';
  }

  private getTrustedOrigins(): Set<string> {
    const origins = new Set<string>();
    const rawFrontend =
      this.configService?.get<string>('FRONTEND_URL') ??
      process.env.FRONTEND_URL ??
      '';

    for (const candidate of rawFrontend.split(',')) {
      const normalized = this.normalizeOrigin(candidate);
      if (normalized) {
        origins.add(normalized);
      }
    }

    if (!this.isProduction()) {
      origins.add('http://localhost:3000');
      origins.add('http://127.0.0.1:3000');
    }

    return origins;
  }

  private extractOrigin(req: Request): string | null {
    const originHeader = req.headers.origin;
    if (typeof originHeader === 'string' && originHeader.trim()) {
      return this.normalizeOrigin(originHeader);
    }

    const refererHeader = req.headers.referer;
    if (typeof refererHeader === 'string' && refererHeader.trim()) {
      return this.normalizeOrigin(refererHeader);
    }

    return null;
  }

  private normalizeOrigin(raw: string): string | null {
    const trimmed = raw.trim();
    if (!trimmed) {
      return null;
    }
    try {
      return new URL(trimmed).origin;
    } catch {
      return null;
    }
  }

  private safeEquals(a: string, b: string): boolean {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length === 0 || bufA.length !== bufB.length) {
      return false;
    }
    return timingSafeEqual(bufA, bufB);
  }
}
