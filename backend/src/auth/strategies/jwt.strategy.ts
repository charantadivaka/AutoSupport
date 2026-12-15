import { Injectable, Logger, Optional, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import { TokenRevocationService } from '../token-revocation.service';

export interface JwtPayload {
  sub: string;
  email: string;
  role: string;
  jti?: string;
  tokenType?: string;
}

const USER_CACHE_TTL_SECONDS = 30;
const USER_CACHE_PREFIX = 'auth:user:';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  private readonly logger = new Logger(JwtStrategy.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    @Optional() private readonly tokenRevocationService?: TokenRevocationService,
    @Optional() private readonly redisService?: RedisService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([
        // 1. Extract from explicit Authorization: Bearer <token> (Swagger / external API clients)
        ExtractJwt.fromAuthHeaderAsBearerToken(),
        // 2. Extract from secure HTTP-only cookie
        (req: Request) => {
          if (req && req.cookies && typeof req.cookies['jwt_token'] === 'string') {
            return req.cookies['jwt_token'];
          }
          return null;
        },
      ]),
      ignoreExpiration: false,
      secretOrKey: configService.getOrThrow<string>('JWT_SECRET'),
    });
  }

  async validate(payload: JwtPayload) {
    if (payload.tokenType !== 'access') {
      throw new UnauthorizedException('Invalid token type: access token required');
    }

    if (!payload.jti || typeof payload.jti !== 'string') {
      throw new UnauthorizedException('Invalid session: missing token identifier');
    }

    if (this.tokenRevocationService) {
      const revoked = await this.tokenRevocationService.isRevoked(payload.jti);
      if (revoked) {
        throw new UnauthorizedException('Session has been revoked');
      }
    }

    const redisClient = this.redisService?.getClient() ?? null;
    const cacheKey = `${USER_CACHE_PREFIX}${payload.sub}`;

    if (redisClient) {
      try {
        const cachedRaw = await redisClient.get(cacheKey);
        if (cachedRaw) {
          const cachedUser = JSON.parse(cachedRaw) as {
            id: string;
            name: string;
            email: string;
            role: string;
            createdAt: string | Date;
          };
          if (cachedUser?.id === payload.sub) {
            return cachedUser;
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.debug(`Redis user cache read failed (${message}); querying DB`);
      }
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        createdAt: true,
      },
    });

    if (!user) {
      throw new UnauthorizedException('User account associated with this session no longer exists');
    }

    if (redisClient) {
      try {
        await redisClient.set(cacheKey, JSON.stringify(user), 'EX', USER_CACHE_TTL_SECONDS);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.debug(`Redis user cache write failed (${message})`);
      }
    }

    return user;
  }
}
