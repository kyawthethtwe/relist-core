import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import { createHash } from 'crypto';
import { EmailService } from 'src/email/email.service';
import { UsersService } from 'src/users/users.service';
import {
  AuthProvider,
  User,
  UserRole,
} from '../users/entities/user/user.entity';
import { EmailVerificationService } from './email-verification.service';

const HOUR = 60 * 60 * 1000;
const INVALID_LINK = 'This link is invalid or has already been used';

const makeUser = (overrides: Partial<User> = {}): User =>
  ({
    id: 'user-1',
    email: 'user@test.com',
    name: 'Test User',
    provider: AuthProvider.EMAIL,
    role: UserRole.USER,
    emailVerifiedAt: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  }) as User;

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

type SentEmail = { to: string; subject: string; html: string };

describe('EmailVerificationService', () => {
  let service: EmailVerificationService;
  let usersService: {
    findById: jest.Mock;
    findByIdWithPassword: jest.Mock;
    findByEmail: jest.Mock;
    setEmailVerificationToken: jest.Mock;
    findByEmailVerificationToken: jest.Mock;
    markEmailVerified: jest.Mock;
    setPendingEmailChange: jest.Mock;
    findByEmailChangeToken: jest.Mock;
    applyEmailChange: jest.Mock;
    clearPendingEmailChange: jest.Mock;
    deletePendingAccount: jest.Mock;
    deleteStalePendingAccounts: jest.Mock;
  };
  let emailService: { sendEmail: jest.Mock };
  let config: Record<string, string | undefined>;
  let now: number;

  const sentEmails = () =>
    (emailService.sendEmail.mock.calls as [SentEmail][]).map(
      ([email]) => email,
    );
  const tokenFrom = (html: string) =>
    decodeURIComponent(/token=([^"&]+)/.exec(html)?.[1] ?? '');

  beforeEach(async () => {
    now = Date.parse('2026-10-23T12:00:00.000Z');
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    config = { APP_URL: 'http://localhost:3000/,https://revibe.example' };

    usersService = {
      findById: jest.fn(),
      findByIdWithPassword: jest.fn(),
      findByEmail: jest.fn().mockResolvedValue(null),
      setEmailVerificationToken: jest.fn().mockResolvedValue(undefined),
      findByEmailVerificationToken: jest.fn(),
      markEmailVerified: jest.fn().mockResolvedValue(true),
      setPendingEmailChange: jest.fn().mockResolvedValue(undefined),
      findByEmailChangeToken: jest.fn(),
      applyEmailChange: jest.fn().mockResolvedValue(true),
      clearPendingEmailChange: jest.fn().mockResolvedValue(undefined),
      deletePendingAccount: jest.fn().mockResolvedValue(true),
      deleteStalePendingAccounts: jest.fn().mockResolvedValue(0),
    };
    emailService = { sendEmail: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EmailVerificationService,
        { provide: UsersService, useValue: usersService },
        { provide: EmailService, useValue: emailService },
        {
          provide: ConfigService,
          useValue: { get: (key: string) => config[key] },
        },
      ],
    }).compile();

    service = module.get(EmailVerificationService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('sendVerificationEmail', () => {
    it('stores only a hash of the token, with a 24-hour expiry, and mails the link', async () => {
      const user = makeUser();

      await service.sendVerificationEmail(user);

      const [email] = sentEmails();
      expect(email.to).toBe(user.email);
      expect(email.subject).toBe('Finish creating your Relist account');
      // Links go to the primary APP_URL, like the password reset
      expect(email.html).toContain(
        'href="http://localhost:3000/auth/verify-email?token=',
      );
      const token = tokenFrom(email.html);
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(usersService.setEmailVerificationToken).toHaveBeenCalledWith(
        user.id,
        sha256(token),
        new Date(now + 24 * HOUR),
      );
    });

    it('escapes the name', async () => {
      await service.sendVerificationEmail(
        makeUser({ name: '<img src=x onerror=alert(1)>' }),
      );

      const [email] = sentEmails();
      expect(email.html).toContain('&lt;img src=x onerror=alert(1)&gt;');
      expect(email.html).not.toContain('<img');
    });

    // The signup can't be completed without the email
    it('passes a failed send on in production', async () => {
      config.NODE_ENV = 'production';
      emailService.sendEmail.mockRejectedValue(new Error('Brevo down'));

      await expect(service.sendVerificationEmail(makeUser())).rejects.toThrow(
        'Brevo down',
      );
    });

    // Email is often not configured locally; the link goes to the log so the
    // signup can still be finished
    it('logs the link instead outside production', async () => {
      config.NODE_ENV = 'development';
      emailService.sendEmail.mockRejectedValue(new Error('not configured'));
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);

      await expect(
        service.sendVerificationEmail(makeUser()),
      ).resolves.toBeUndefined();

      const [message] = warn.mock.calls[0] as [string];
      const token = /token=([0-9a-f]{64})/.exec(message)?.[1] ?? '';
      expect(message).toContain('http://localhost:3000/auth/verify-email');
      const [, tokenHash] = usersService.setEmailVerificationToken.mock
        .calls[0] as [string, string];
      expect(sha256(token)).toBe(tokenHash);
    });

    it('issues a different token every time', async () => {
      await service.sendVerificationEmail(makeUser());
      await service.sendVerificationEmail(makeUser());

      const [first, second] = sentEmails().map(({ html }) => tokenFrom(html));
      expect(first).not.toBe(second);
    });

    it('falls back to showing the token when APP_URL is unset', async () => {
      config.APP_URL = undefined;

      await service.sendVerificationEmail(makeUser());

      const [{ html }] = sentEmails();
      expect(html).not.toContain('href=');
      expect(html).toMatch(/<strong>[0-9a-f]{64}<\/strong>/);
    });
  });

  describe('verifyEmail', () => {
    it('looks the account up by token hash and consumes the token', async () => {
      usersService.findByEmailVerificationToken.mockResolvedValue(
        makeUser({ emailVerificationExpiresAt: new Date(now + HOUR) }),
      );

      await expect(service.verifyEmail('the-token')).resolves.toEqual({
        email: 'user@test.com',
      });

      expect(usersService.findByEmailVerificationToken).toHaveBeenCalledWith(
        sha256('the-token'),
      );
      expect(usersService.markEmailVerified).toHaveBeenCalledWith(
        'user-1',
        sha256('the-token'),
      );
    });

    it('rejects a token that matches no account', async () => {
      usersService.findByEmailVerificationToken.mockResolvedValue(null);

      await expect(service.verifyEmail('unknown')).rejects.toThrow(
        new BadRequestException(INVALID_LINK),
      );
      expect(usersService.markEmailVerified).not.toHaveBeenCalled();
    });

    it('rejects an expired token without verifying', async () => {
      usersService.findByEmailVerificationToken.mockResolvedValue(
        makeUser({ emailVerificationExpiresAt: new Date(now) }),
      );

      await expect(service.verifyEmail('old-token')).rejects.toThrow(
        'This link has expired. Sign up again with the same email to get a new one.',
      );
      expect(usersService.markEmailVerified).not.toHaveBeenCalled();
    });

    // markEmailVerified only matches while the token is still stored, so a
    // second use (or a request racing the first) finds nothing to update
    it('rejects a token that was used in the meantime', async () => {
      usersService.findByEmailVerificationToken.mockResolvedValue(
        makeUser({ emailVerificationExpiresAt: new Date(now + HOUR) }),
      );
      usersService.markEmailVerified.mockResolvedValue(false);

      await expect(service.verifyEmail('the-token')).rejects.toThrow(
        new BadRequestException(INVALID_LINK),
      );
    });
  });

  describe('requestEmailChange', () => {
    let user: User;

    beforeEach(async () => {
      user = makeUser({ password: await bcrypt.hash('Current1!', 4) });
      usersService.findByIdWithPassword.mockResolvedValue(user);
    });

    it('stores the change as pending, mails the new address a link and warns the old one', async () => {
      const result = await service.requestEmailChange(
        user.id,
        '  New.Address@Example.com ',
        'Current1!',
      );

      expect(result).toEqual({ pendingEmail: 'new.address@example.com' });
      const [confirmation, notice] = sentEmails();
      expect(confirmation.to).toBe('new.address@example.com');
      expect(confirmation.html).toContain(
        'href="http://localhost:3000/auth/confirm-email-change?token=',
      );
      const token = tokenFrom(confirmation.html);
      expect(usersService.setPendingEmailChange).toHaveBeenCalledWith(
        user.id,
        'new.address@example.com',
        sha256(token),
        new Date(now + HOUR),
      );
      expect(notice.to).toBe(user.email);
      expect(notice.html).toContain('new.address@example.com');
      // The notice must not carry a working link
      expect(notice.html).not.toContain(token);
      expect(notice.html).toContain(
        'href="http://localhost:3000/auth/forgot-password"',
      );
    });

    // Found in a full-stack run without an email service: the user was told
    // the change failed, but Settings kept showing the new address as pending
    it('drops the pending change when the confirmation email cannot be sent', async () => {
      emailService.sendEmail.mockRejectedValueOnce(
        new Error('Email service is not configured'),
      );

      await expect(
        service.requestEmailChange(user.id, 'new@test.com', 'Current1!'),
      ).rejects.toThrow('Email service is not configured');

      const [, , storedHash] = usersService.setPendingEmailChange.mock
        .calls[0] as [string, string, string];
      expect(usersService.clearPendingEmailChange).toHaveBeenCalledWith(
        user.id,
        storedHash,
      );
    });

    it('escapes the new address in both emails', async () => {
      const sneaky = '"><script>x</script>@evil.test';

      await service.requestEmailChange(user.id, sneaky, 'Current1!');

      for (const { html } of sentEmails()) {
        expect(html).not.toContain('<script>');
        expect(html).toContain('&quot;&gt;&lt;script&gt;');
      }
    });

    it('rejects a wrong password before revealing whether the address is taken', async () => {
      usersService.findByEmail.mockResolvedValue(makeUser({ id: 'other' }));

      await expect(
        service.requestEmailChange(user.id, 'taken@test.com', 'Wrong1!'),
      ).rejects.toThrow(
        new BadRequestException('Current password is incorrect'),
      );
      expect(usersService.findByEmail).not.toHaveBeenCalled();
      expect(usersService.setPendingEmailChange).not.toHaveBeenCalled();
      expect(emailService.sendEmail).not.toHaveBeenCalled();
    });

    it('rejects accounts without a password', async () => {
      usersService.findByIdWithPassword.mockResolvedValue(
        makeUser({ password: null as unknown as string }),
      );

      await expect(
        service.requestEmailChange(user.id, 'new@test.com', 'anything'),
      ).rejects.toThrow('Current password is incorrect');
    });

    it('rejects the address the account already has, in any case', async () => {
      await expect(
        service.requestEmailChange(user.id, 'USER@test.com', 'Current1!'),
      ).rejects.toThrow(
        new BadRequestException('That is already your email address'),
      );
    });

    // A pending signup doesn't own the address yet
    it('allows an address only a pending signup holds', async () => {
      usersService.findByEmail.mockResolvedValue(
        makeUser({ id: 'other', emailVerifiedAt: null }),
      );

      await expect(
        service.requestEmailChange(user.id, 'held@test.com', 'Current1!'),
      ).resolves.toEqual({ pendingEmail: 'held@test.com' });
    });

    it('rejects an address another account uses', async () => {
      usersService.findByEmail.mockResolvedValue(
        makeUser({ id: 'other', emailVerifiedAt: new Date(now - HOUR) }),
      );

      await expect(
        service.requestEmailChange(user.id, 'taken@test.com', 'Current1!'),
      ).rejects.toThrow(new ConflictException('Email is already in use'));
      expect(usersService.setPendingEmailChange).not.toHaveBeenCalled();
      expect(emailService.sendEmail).not.toHaveBeenCalled();
    });

    it('fails when the confirmation email cannot be sent', async () => {
      emailService.sendEmail.mockRejectedValueOnce(new Error('Resend down'));

      await expect(
        service.requestEmailChange(user.id, 'new@test.com', 'Current1!'),
      ).rejects.toThrow('Resend down');
    });

    it('still succeeds when only the notice to the old address fails', async () => {
      const logError = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      emailService.sendEmail
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('Resend down'));

      await expect(
        service.requestEmailChange(user.id, 'new@test.com', 'Current1!'),
      ).resolves.toEqual({ pendingEmail: 'new@test.com' });
      // Let the fire-and-forget rejection settle
      await new Promise((resolve) => setImmediate(resolve));
      expect(logError).toHaveBeenCalledWith(
        'Failed to send email change notice: Resend down',
      );
    });

    it('throws when the user is gone', async () => {
      usersService.findByIdWithPassword.mockResolvedValue(null);

      await expect(
        service.requestEmailChange('missing', 'new@test.com', 'Current1!'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('confirmEmailChange', () => {
    const pendingUser = (expiresAt = new Date(now + HOUR)) =>
      makeUser({
        pendingEmail: 'new@test.com',
        emailChangeExpiresAt: expiresAt,
      });

    it('moves the account to the pending address', async () => {
      usersService.findByEmailChangeToken.mockResolvedValue(pendingUser());

      await expect(service.confirmEmailChange('the-token')).resolves.toEqual({
        email: 'new@test.com',
      });
      expect(usersService.findByEmailChangeToken).toHaveBeenCalledWith(
        sha256('the-token'),
      );
      expect(usersService.applyEmailChange).toHaveBeenCalledWith(
        'user-1',
        sha256('the-token'),
        'new@test.com',
      );
    });

    it('rejects a token that matches no pending change', async () => {
      usersService.findByEmailChangeToken.mockResolvedValue(null);

      await expect(service.confirmEmailChange('unknown')).rejects.toThrow(
        new BadRequestException(INVALID_LINK),
      );
      expect(usersService.applyEmailChange).not.toHaveBeenCalled();
    });

    it('rejects an expired link without changing anything', async () => {
      usersService.findByEmailChangeToken.mockResolvedValue(
        pendingUser(new Date(now - 1)),
      );

      await expect(service.confirmEmailChange('old-token')).rejects.toThrow(
        'This link has expired. Start the change again from your account settings.',
      );
      expect(usersService.applyEmailChange).not.toHaveBeenCalled();
    });

    // The pending address reserved nothing; someone signed up with it after
    // the link went out
    it('refuses, and drops the change, when the address was taken since', async () => {
      usersService.findByEmailChangeToken.mockResolvedValue(pendingUser());
      usersService.findByEmail.mockResolvedValue(
        makeUser({
          id: 'newcomer',
          email: 'new@test.com',
          emailVerifiedAt: new Date(now - HOUR),
        }),
      );

      await expect(service.confirmEmailChange('the-token')).rejects.toThrow(
        new ConflictException('Email is already in use'),
      );
      expect(usersService.findByEmail).toHaveBeenCalledWith('new@test.com');
      expect(usersService.applyEmailChange).not.toHaveBeenCalled();
      expect(usersService.clearPendingEmailChange).toHaveBeenCalledWith(
        'user-1',
        sha256('the-token'),
      );
    });

    it('removes a signup still pending on the address, then moves the account', async () => {
      usersService.findByEmailChangeToken.mockResolvedValue(pendingUser());
      usersService.findByEmail.mockResolvedValue(
        makeUser({
          id: 'newcomer',
          email: 'new@test.com',
          emailVerifiedAt: null,
        }),
      );

      await expect(service.confirmEmailChange('the-token')).resolves.toEqual({
        email: 'new@test.com',
      });
      expect(usersService.deletePendingAccount).toHaveBeenCalledWith(
        'newcomer',
      );
      expect(usersService.applyEmailChange).toHaveBeenCalled();
    });

    it('refuses when that signup was completed in the meantime', async () => {
      usersService.findByEmailChangeToken.mockResolvedValue(pendingUser());
      usersService.findByEmail.mockResolvedValue(
        makeUser({
          id: 'newcomer',
          email: 'new@test.com',
          emailVerifiedAt: null,
        }),
      );
      usersService.deletePendingAccount.mockResolvedValue(false);

      await expect(service.confirmEmailChange('the-token')).rejects.toThrow(
        new ConflictException('Email is already in use'),
      );
      expect(usersService.applyEmailChange).not.toHaveBeenCalled();
    });

    it('drops the change when a signup wins the race for the address', async () => {
      usersService.findByEmailChangeToken.mockResolvedValue(pendingUser());
      usersService.applyEmailChange.mockRejectedValue(
        new ConflictException('Email is already in use'),
      );

      await expect(service.confirmEmailChange('the-token')).rejects.toThrow(
        ConflictException,
      );
      expect(usersService.clearPendingEmailChange).toHaveBeenCalledWith(
        'user-1',
        sha256('the-token'),
      );
    });

    it('rejects a link that was used in the meantime', async () => {
      usersService.findByEmailChangeToken.mockResolvedValue(pendingUser());
      usersService.applyEmailChange.mockResolvedValue(false);

      await expect(service.confirmEmailChange('the-token')).rejects.toThrow(
        new BadRequestException(INVALID_LINK),
      );
    });
  });

  describe('removeStalePendingAccounts', () => {
    it('removes signups not touched for 7 days', async () => {
      usersService.deleteStalePendingAccounts.mockResolvedValue(2);

      await service.removeStalePendingAccounts();

      expect(usersService.deleteStalePendingAccounts).toHaveBeenCalledWith(
        new Date(now - 7 * 24 * HOUR),
      );
    });

    it('never throws, since it runs on a schedule', async () => {
      usersService.deleteStalePendingAccounts.mockRejectedValue(
        new Error('db down'),
      );
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      await expect(
        service.removeStalePendingAccounts(),
      ).resolves.toBeUndefined();
    });
  });
});
