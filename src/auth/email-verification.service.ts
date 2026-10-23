import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { createHash, randomBytes } from 'crypto';
import { getPrimaryAppUrl } from 'src/common/utils/app-url';
import { escapeHtml } from 'src/common/utils/escape-html';
import { EmailService } from 'src/email/email.service';
import { User } from 'src/users/entities/user/user.entity';
import { normalizeEmail } from 'src/users/normalize-email';
import { UsersService } from 'src/users/users.service';

const INVALID_LINK = 'This link is invalid or has already been used';

type EmailRecipient = Pick<User, 'id' | 'email' | 'name'>;

// Verifies signup addresses and moves accounts to a new address. Nothing is
// gated on verification yet; the frontend only reminds unverified users.
//
// Link tokens live on the user row (hashed, with an expiry), not in the auth
// cache. That cache is in-memory, so every deploy or restart would silently
// kill the links already sitting in people's inboxes, and on more than one
// instance a link would only work on the instance that sent it. On the row, a
// link is also consumed by one conditional UPDATE, which makes it single-use
// even when two requests race.
@Injectable()
export class EmailVerificationService {
  private readonly logger = new Logger(EmailVerificationService.name);
  // A new signup may not get to their inbox the same hour
  private readonly VERIFICATION_EXPIRY = 24 * 60 * 60 * 1000; // 24 hours
  // Moves the sign-in address, so it gets a password reset's lifetime
  private readonly EMAIL_CHANGE_EXPIRY = 60 * 60 * 1000; // 1 hour

  constructor(
    private usersService: UsersService,
    private configService: ConfigService,
    private emailService: EmailService,
  ) {}

  // Issues a fresh link, retiring any earlier one. On signup the welcome and
  // the verification go out as one email.
  async sendVerificationEmail(
    user: EmailRecipient,
    options: { welcome?: boolean } = {},
  ): Promise<void> {
    const token = this.createToken();
    await this.usersService.setEmailVerificationToken(
      user.id,
      this.hashToken(token),
      new Date(Date.now() + this.VERIFICATION_EXPIRY),
    );

    const safeName = escapeHtml(user.name || 'there');
    const action = this.linkOrToken(
      '/auth/verify-email',
      token,
      'Verify my email address',
    );

    await this.emailService.sendEmail({
      to: user.email,
      subject: options.welcome
        ? 'Welcome to Second-Hand Exchange'
        : 'Verify your ReVibe email address',
      html: options.welcome
        ? `
          <h1>Hi ${safeName}, welcome aboard!</h1>
          <p>Your account has been created successfully. Please confirm this is your email address:</p>
          ${action}
          <p>This link expires in 24 hours.</p>
          <p>If you did not sign up, please ignore this email.</p>
        `
        : `
          <h1>Verify your email address</h1>
          <p>Hi ${safeName}, please confirm this is the email address for your ReVibe account:</p>
          ${action}
          <p>This link expires in 24 hours. Earlier verification links no longer work.</p>
          <p>If you did not ask for this, you can safely ignore this email.</p>
        `,
    });
  }

  async resendVerification(userId: string): Promise<void> {
    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new NotFoundException('User not found');
    }
    if (user.emailVerifiedAt) {
      throw new BadRequestException('Your email address is already verified');
    }

    await this.sendVerificationEmail(user);
  }

  // Returns the verified address so a signed-in page can tell whether the
  // link belonged to the account it shows (the holder of the link already
  // knows the address it was sent to)
  async verifyEmail(token: string): Promise<{ email: string }> {
    const tokenHash = this.hashToken(token);
    const user =
      await this.usersService.findByEmailVerificationToken(tokenHash);
    if (!user) {
      throw new BadRequestException(INVALID_LINK);
    }
    if (this.isExpired(user.emailVerificationExpiresAt)) {
      throw new BadRequestException(
        'This verification link has expired. Request a new one from your account.',
      );
    }

    if (!(await this.usersService.markEmailVerified(user.id, tokenHash))) {
      // Another request used the link between the lookup and the update
      throw new BadRequestException(INVALID_LINK);
    }

    return { email: user.email };
  }

  // Records the new address as pending and emails it a confirmation link.
  // The sign-in address stays as it is until that link is opened, so a typo
  // can't lock anyone out and an open session alone can't move the account.
  async requestEmailChange(
    userId: string,
    newEmail: string,
    currentPassword: string,
  ): Promise<{ pendingEmail: string }> {
    const user = await this.usersService.findByIdWithPassword(userId);
    if (!user) {
      throw new NotFoundException('User not found');
    }

    // The password is what stops someone at a session left signed in from
    // taking the account over. Not a 401: the frontend reads any 401 as an
    // expired session and signs the user out.
    if (
      !user.password ||
      !(await bcrypt.compare(currentPassword, user.password))
    ) {
      throw new BadRequestException('Current password is incorrect');
    }

    const pendingEmail = normalizeEmail(newEmail);
    if (pendingEmail === user.email) {
      throw new BadRequestException('That is already your email address');
    }

    // This answers whether an address has an account. It runs only after the
    // password check, and the route is throttled, so it can't be used to sweep
    // a list of addresses.
    if (await this.usersService.findByEmail(pendingEmail)) {
      throw new ConflictException('Email is already in use');
    }

    const token = this.createToken();
    await this.usersService.setPendingEmailChange(
      user.id,
      pendingEmail,
      this.hashToken(token),
      new Date(Date.now() + this.EMAIL_CHANGE_EXPIRY),
    );

    const safeName = escapeHtml(user.name || 'there');
    const safePendingEmail = escapeHtml(pendingEmail);

    // Awaited: without this email the change can never complete, so the user
    // has to hear that it failed. The stored change is dropped too, or
    // Settings would show a pending address whose link was never sent.
    try {
      await this.emailService.sendEmail({
        to: pendingEmail,
        subject: 'Confirm your new ReVibe email address',
        html: `
        <h1>Confirm your new email address</h1>
        <p>Hi ${safeName}, you asked to move your ReVibe account to <strong>${safePendingEmail}</strong>.</p>
        ${this.linkOrToken('/auth/confirm-email-change', token, 'Confirm this address')}
        <p>Until you do, you keep signing in with your current address. This link expires in 1 hour.</p>
        <p>If you did not ask for this, ignore this email and nothing will change.</p>
      `,
      });
    } catch (error) {
      await this.usersService.clearPendingEmailChange(
        user.id,
        this.hashToken(token),
      );
      throw error;
    }

    // The owner's chance to notice a change they didn't make. Best effort: a
    // failure here shouldn't undo a change the user asked for.
    this.sendEmailChangeNotice(user, safePendingEmail).catch(
      (error: unknown) => {
        const message =
          error instanceof Error ? error.message : JSON.stringify(error ?? {});
        this.logger.error(`Failed to send email change notice: ${message}`);
      },
    );

    return { pendingEmail };
  }

  async confirmEmailChange(token: string): Promise<{ email: string }> {
    const tokenHash = this.hashToken(token);
    const user = await this.usersService.findByEmailChangeToken(tokenHash);
    if (!user?.pendingEmail) {
      throw new BadRequestException(INVALID_LINK);
    }
    if (this.isExpired(user.emailChangeExpiresAt)) {
      throw new BadRequestException(
        'This link has expired. Start the change again from your account settings.',
      );
    }

    // A pending address reserves nothing, so someone may have signed up with
    // it since the link went out. The change can then never complete; drop it.
    const owner = await this.usersService.findByEmail(user.pendingEmail);
    if (owner && owner.id !== user.id) {
      await this.usersService.clearPendingEmailChange(user.id, tokenHash);
      throw new ConflictException('Email is already in use');
    }

    let applied: boolean;
    try {
      applied = await this.usersService.applyEmailChange(
        user.id,
        tokenHash,
        user.pendingEmail,
      );
    } catch (error) {
      // Lost a race for the address to a signup after the check above
      if (error instanceof ConflictException) {
        await this.usersService.clearPendingEmailChange(user.id, tokenHash);
      }
      throw error;
    }
    if (!applied) {
      throw new BadRequestException(INVALID_LINK);
    }

    return { email: user.pendingEmail };
  }

  private async sendEmailChangeNotice(
    user: EmailRecipient,
    safePendingEmail: string,
  ): Promise<void> {
    const appUrl = this.getPrimaryAppUrl();
    const resetHint = appUrl
      ? `<a href="${appUrl}/auth/forgot-password">reset your password</a>`
      : 'reset your password';

    await this.emailService.sendEmail({
      to: user.email,
      subject: 'Your ReVibe email address is being changed',
      html: `
        <h1>Your email address is being changed</h1>
        <p>Hi ${escapeHtml(user.name || 'there')}, someone signed in to your ReVibe account asked to move it to <strong>${safePendingEmail}</strong>.</p>
        <p>Nothing changes unless the link sent to that address is opened within the hour.</p>
        <p>If this wasn't you, ${resetHint} now. That cancels the change and signs out every session.</p>
      `,
    });
  }

  // Mirrors the password reset email: a link to the primary APP_URL, or the
  // bare token when no APP_URL is configured
  private linkOrToken(path: string, token: string, label: string): string {
    const appUrl = this.getPrimaryAppUrl();
    return appUrl
      ? `<p><a href="${appUrl}${path}?token=${encodeURIComponent(token)}">${label}</a></p>`
      : `<p>Use this token: <strong>${token}</strong></p>`;
  }

  private createToken(): string {
    return randomBytes(32).toString('hex');
  }

  // SHA-256 rather than bcrypt: the token is 256 random bits, so there is
  // nothing to brute-force, and the link endpoints must find the account from
  // the token alone, which needs a deterministic hash
  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private isExpired(expiresAt: Date | null): boolean {
    return !expiresAt || expiresAt.getTime() <= Date.now();
  }

  private getPrimaryAppUrl(): string | null {
    return getPrimaryAppUrl(this.configService.get<string>('APP_URL'));
  }
}
