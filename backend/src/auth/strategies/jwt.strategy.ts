import { Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { PrismaService } from '../../prisma/prisma.service';
import { TokenRevocationService } from '../token-revocation.service';

export interface JwtPayload {
  sub: string;
  email: string;
  role: string;
  jti?: string;
  tokenType?: string;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    @Optional() private readonly tokenRevocationService?: TokenRevocationService,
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

    return user;
  }
}
