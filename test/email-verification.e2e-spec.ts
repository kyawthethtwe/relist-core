import {
  BadRequestException,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import * as request from 'supertest';
import { EmailVerificationController } from '../src/auth/email-verification.controller';
import { EmailVerificationService } from '../src/auth/email-verification.service';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { JwtStrategy } from '../src/auth/strategies/jwt.strategy';

const JWT_SECRET = 'e2e-access-secret';

// The real guard stack from app.module (throttler, then default-deny JWT)
// and the real JWT strategy, so these check what a browser would hit: which
// routes are public, which need the cookie, and the per-route rate limits.
describe('Email verification and change (e2e)', () => {
  let app: INestApplication;
  let httpServer: Parameters<typeof request>[0];
  let service: {
    verifyEmail: jest.Mock;
    resendVerification: jest.Mock;
    requestEmailChange: jest.Mock;
    confirmEmailChange: jest.Mock;
  };

  const accessCookie = () =>
    `access_token=${new JwtService({ secret: JWT_SECRET }).sign(
      {
        sub: 'user-1',
        email: 'user@test.com',
        role: 'user',
        name: 'Test User',
        tokenType: 'access',
      },
      { expiresIn: 900 },
    )}`;

  // A fresh app per test, so each starts with empty rate-limit counters
  beforeEach(async () => {
    service = {
      verifyEmail: jest.fn().mockResolvedValue({ email: 'user@test.com' }),
      resendVerification: jest.fn().mockResolvedValue(undefined),
      requestEmailChange: jest
        .fn()
        .mockResolvedValue({ pendingEmail: 'new@test.com' }),
      confirmEmailChange: jest
        .fn()
        .mockResolvedValue({ email: 'new@test.com' }),
    };

    const moduleFixture = await Test.createTestingModule({
      imports: [
        PassportModule,
        ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 120 }]),
      ],
      controllers: [EmailVerificationController],
      providers: [
        { provide: EmailVerificationService, useValue: service },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) =>
              key === 'JWT_SECRET' ? JWT_SECRET : undefined,
          },
        },
        JwtStrategy,
        { provide: APP_GUARD, useClass: ThrottlerGuard },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
      ],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
    httpServer = app.getHttpServer() as Parameters<typeof request>[0];
  });

  afterEach(async () => {
    await app.close();
  });

  describe('public link endpoints', () => {
    it('verifies an email without a session', async () => {
      const response = await request(httpServer)
        .post('/auth/verify-email')
        .send({ token: 'abc123' })
        .expect(200);

      expect(service.verifyEmail).toHaveBeenCalledWith('abc123');
      expect(response.body).toEqual({
        message: 'Email address verified',
        email: 'user@test.com',
      });
    });

    it('confirms an email change without a session', async () => {
      const response = await request(httpServer)
        .post('/auth/confirm-email-change')
        .send({ token: 'abc123' })
        .expect(200);

      expect(service.confirmEmailChange).toHaveBeenCalledWith('abc123');
      expect(response.body).toEqual({
        message: 'Email address updated',
        email: 'new@test.com',
      });
    });

    it('rejects a missing token', async () => {
      await request(httpServer).post('/auth/verify-email').send({}).expect(400);
      await request(httpServer)
        .post('/auth/confirm-email-change')
        .send({ token: '' })
        .expect(400);
      expect(service.verifyEmail).not.toHaveBeenCalled();
      expect(service.confirmEmailChange).not.toHaveBeenCalled();
    });

    it('caps link guessing at 10 tries per 15 minutes', async () => {
      for (let attempt = 0; attempt < 10; attempt++) {
        await request(httpServer)
          .post('/auth/verify-email')
          .send({ token: `guess-${attempt}` })
          .expect(200);
      }
      await request(httpServer)
        .post('/auth/verify-email')
        .send({ token: 'guess-10' })
        .expect(429);
    });
  });

  describe('signed-in endpoints', () => {
    it('needs a session to start an email change', async () => {
      await request(httpServer)
        .post('/auth/change-email')
        .send({ newEmail: 'new@test.com', currentPassword: 'Current1!' })
        .expect(401);
      expect(service.requestEmailChange).not.toHaveBeenCalled();
    });

    it('starts an email change for the signed-in user', async () => {
      const response = await request(httpServer)
        .post('/auth/change-email')
        .set('Cookie', accessCookie())
        .send({ newEmail: 'new@test.com', currentPassword: 'Current1!' })
        .expect(200);

      expect(service.requestEmailChange).toHaveBeenCalledWith(
        'user-1',
        'new@test.com',
        'Current1!',
      );
      expect(response.body).toEqual({
        message: 'Check your new inbox for a link to confirm the change',
        pendingEmail: 'new@test.com',
      });
    });

    it('validates the change-email body', async () => {
      await request(httpServer)
        .post('/auth/change-email')
        .set('Cookie', accessCookie())
        .send({ newEmail: 'not-an-email', currentPassword: 'Current1!' })
        .expect(400);
      await request(httpServer)
        .post('/auth/change-email')
        .set('Cookie', accessCookie())
        .send({ newEmail: 'new@test.com' })
        .expect(400);
      expect(service.requestEmailChange).not.toHaveBeenCalled();
    });

    // A 401 would make the frontend's axios interceptor sign the user out
    it('answers a wrong password with 400, not 401', async () => {
      service.requestEmailChange.mockRejectedValue(
        new BadRequestException('Current password is incorrect'),
      );

      const response = await request(httpServer)
        .post('/auth/change-email')
        .set('Cookie', accessCookie())
        .send({ newEmail: 'new@test.com', currentPassword: 'Wrong1!' })
        .expect(400);

      expect((response.body as { message: string }).message).toBe(
        'Current password is incorrect',
      );
    });

    // Each attempt mails an arbitrary address and says whether it is taken
    it('caps email changes at 5 per hour', async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        await request(httpServer)
          .post('/auth/change-email')
          .set('Cookie', accessCookie())
          .send({
            newEmail: `probe-${attempt}@test.com`,
            currentPassword: 'Current1!',
          })
          .expect(200);
      }
      await request(httpServer)
        .post('/auth/change-email')
        .set('Cookie', accessCookie())
        .send({ newEmail: 'probe-5@test.com', currentPassword: 'Current1!' })
        .expect(429);
    });

    it('needs a session to resend the verification email', async () => {
      await request(httpServer).post('/auth/resend-verification').expect(401);
      expect(service.resendVerification).not.toHaveBeenCalled();
    });

    it('resends the verification email, at most 3 times per 15 minutes', async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const response = await request(httpServer)
          .post('/auth/resend-verification')
          .set('Cookie', accessCookie())
          .expect(200);
        expect(response.body).toEqual({ message: 'Verification email sent' });
      }
      expect(service.resendVerification).toHaveBeenCalledWith('user-1');
      await request(httpServer)
        .post('/auth/resend-verification')
        .set('Cookie', accessCookie())
        .expect(429);
    });
  });
});
