import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CreateEmailOptions, Resend } from 'resend';
import { SendEmailDto } from './dto/send-email.dto';
import { ContactEmailDto } from './dto/contact-email.dto';

// Resend's shared sender needs no verified domain, but it only delivers to
// the address that owns the Resend account
const RESEND_TEST_SENDER = 'onboarding@resend.dev';

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  // Stays null without RESEND_API_KEY: the Resend constructor throws when
  // given no key, and missing email config shouldn't stop the API booting
  private readonly resend: Resend | null;
  private readonly from: string;

  constructor(private configService: ConfigService) {
    const apiKey = this.configService.get<string>('RESEND_API_KEY');
    this.resend = apiKey ? new Resend(apiKey) : null;
    if (!this.resend) {
      this.logger.warn('RESEND_API_KEY is not set; emails will not be sent');
    }
    this.from =
      this.configService.get<string>('RESEND_SENDER_EMAIL') ||
      RESEND_TEST_SENDER;
  }

  async sendEmail(sendEmailDto: SendEmailDto): Promise<void> {
    await this.deliver({
      to: sendEmailDto.to,
      from: this.from,
      subject: sendEmailDto.subject,
      ...(sendEmailDto.html
        ? { html: sendEmailDto.html }
        : { text: sendEmailDto.text || 'No content provided' }),
    });
  }

  async sendContactEmail(contactEmailDto: ContactEmailDto): Promise<void> {
    const adminEmail = this.configService.get<string>('ADMIN_CONTACT_EMAIL');
    if (!adminEmail) {
      this.logger.error(
        'ADMIN_CONTACT_EMAIL is not set; contact email not sent',
      );
      throw new ServiceUnavailableException('Email service is not configured');
    }
    // User-supplied values must be escaped: these emails are sent from our
    // domain, so injected HTML would make convincing phishing content
    const safeName = this.escapeHtml(contactEmailDto.name);
    const safeEmail = this.escapeHtml(contactEmailDto.email);
    const safeSubject = this.escapeHtml(contactEmailDto.subject);
    const safeMessage = this.escapeHtml(contactEmailDto.message).replace(
      /\n/g,
      '<br>',
    );

    const contactMsg: CreateEmailOptions = {
      to: adminEmail,
      from: this.from,
      replyTo: contactEmailDto.email,
      subject: `Contact: ${contactEmailDto.subject}`,
      html: `
      <h2>New Contact Form Submission</h2>
      <p><strong>Name:</strong> ${safeName}</p>
      <p><strong>Email:</strong> ${safeEmail}</p>
      <p><strong>Subject:</strong> ${safeSubject}</p>
      <p><strong>Message:</strong></p>
      <p>${safeMessage}</p>
      <hr>
      <p><em>Click reply to respond directly to ${safeName}</em></p>
    `,
    };

    const userMsg: CreateEmailOptions = {
      to: contactEmailDto.email,
      from: this.from,
      subject: 'We Received Your Message',
      html: `
      <h2>Thank you for contacting us!</h2>
      <p>Hi ${safeName},</p>
      <p>We have received your message and will get back to you soon.</p>
      <p><strong>Your message:</strong></p>
      <p>${safeMessage}</p>
      <br>
      <p>Best regards,<br>SHE Team</p>
    `,
    };

    await this.deliver(contactMsg);
    await this.deliver(userMsg);
  }

  // Resend reports failures in the returned `error` rather than throwing, so
  // this turns them back into exceptions; otherwise a rejected email would
  // look sent to every caller
  private async deliver(message: CreateEmailOptions): Promise<void> {
    if (!this.resend) {
      throw new ServiceUnavailableException('Email service is not configured');
    }

    const { error } = await this.resend.emails.send(message);
    if (error) {
      // Log the reason but keep it out of the exception: the global filter
      // returns exception messages to the client, and some Resend errors
      // include the Resend account owner's address
      this.logger.error(
        `Resend rejected email (${error.name}): ${error.message}`,
      );
      throw new InternalServerErrorException('Failed to send email');
    }
  }

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  async verifyCaptchaToken(
    captchaToken: string,
    remoteIp?: string,
  ): Promise<void> {
    const secret = this.configService.get<string>('HCAPTCHA_SECRET_KEY');
    if (!secret) {
      throw new BadRequestException('Captcha verification is not configured');
    }

    const payload = new URLSearchParams({
      secret,
      response: captchaToken,
    });

    if (remoteIp) {
      payload.append('remoteip', remoteIp);
    }

    const response = await fetch('https://hcaptcha.com/siteverify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: payload.toString(),
    });

    if (!response.ok) {
      throw new BadRequestException('Captcha verification failed');
    }

    const result = (await response.json()) as {
      success: boolean;
      'error-codes'?: string[];
    };

    if (!result.success) {
      throw new BadRequestException('Captcha verification failed');
    }
  }
}
