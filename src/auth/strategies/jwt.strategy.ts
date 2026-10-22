import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { Request } from 'express';
import { UserRole } from '../../users/entities/user/user.entity';
import { AccessTokenPayload } from '../interfaces/jwt-payload.interface';
@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(configService: ConfigService) {
    const jwtSecret = configService.get<string>('JWT_SECRET');
    if (!jwtSecret) {
      throw new Error('JWT_SECRET is not defined in the configuration');
    }

    const cookieExtractor = (req: Request): string | null => {
      const rawCookie = req?.headers?.cookie;
      if (!rawCookie) return null;

      const cookies = rawCookie.split(';');
      for (const cookie of cookies) {
        const [name, ...valueParts] = cookie.trim().split('=');
        if (name === 'access_token') {
          return decodeURIComponent(valueParts.join('='));
        }
      }

      return null;
    };

    super({
      jwtFromRequest: ExtractJwt.fromExtractors([
        ExtractJwt.fromAuthHeaderAsBearerToken(),
        cookieExtractor,
      ]),
      ignoreExpiration: false,
      secretOrKey: jwtSecret,
    });
  }
  //attach user to the request object
  // eslint-disable-next-line @typescript-eslint/require-await
  async validate(
    payload: AccessTokenPayload,
  ): Promise<{ id: string; email: string; role: UserRole; name: string }> {
    // Refresh tokens are signed with their own secret, but check the claim as
    // well: if a deployment ever shares the secret again, a stolen refresh
    // token would otherwise work as a week-long API credential
    if (payload.tokenType !== 'access') {
      throw new UnauthorizedException();
    }
    return {
      id: payload.sub,
      email: payload.email,
      role: payload.role,
      name: payload.name,
    };
  }
}
