import { UserRole } from '../../users/entities/user/user.entity';

export interface JwtPayload {
  sub: string;
  email: string;
  iat: number;
}

// tokenType stops either kind of token from being accepted as the other
export interface AccessTokenPayload extends JwtPayload {
  tokenType: 'access';
  role: UserRole;
  name: string;
}

export interface RefreshTokenPayload extends JwtPayload {
  tokenType: 'refresh';
  // One per login; every token rotated out of it carries the same id
  sessionId: string;
  // Epoch ms when the login happened, so revoking every session can target
  // the ones that started before it
  sessionStartedAt: number;
  jti: string;
}
