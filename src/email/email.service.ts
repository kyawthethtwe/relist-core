import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { escapeHtml } from '../common/utils/escape-html';
import { SendEmailDto } from './dto/send-email.dto';
import { ContactEmailDto } from './dto/contact-email.dto';

// Brevo's transactional email endpoint (https://developers.brevo.com)
const BREVO_SEND_URL = 'https://api.brevo.com/v3/smtp/email';
const BREVO_TIMEOUT_MS = 10_000;

interface OutgoingEmail {
  to: string;
  subject: string;
  html?: string;
  text?: string;
  replyTo?: string;
}

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  // Null until both the key and the sender are set: missing email config
  // shouldn't stop the API booting, only make sends fail with 503
  private readonly brevo: {
    apiKey: string;
    sender: { email: string; name: string };
  } | null;

  constructor(private configService: ConfigService) {
    const apiKey = this.configService.get<string>('BREVO_API_KEY');
    // Brevo only sends from a sender (or domain) verified in the account,
    // so there is no shared fallback address
    const senderEmail = this.configService.get<string>('BREVO_SENDER_EMAIL');
    this.brevo =
      apiKey && senderEmail
        ? {
            apiKey,
            sender: {
              email: senderEmail,
              name:
                this.configService.get<string>('BREVO_SENDER_NAME') || 'Relist',
            },
          }
        : null;
    if (!this.brevo) {
      this.logger.warn(
        'BREVO_API_KEY or BREVO_SENDER_EMAIL is not set; emails will not be sent',
      );
    }
  }

  async sendEmail(sendEmailDto: SendEmailDto): Promise<void> {
    await this.deliver({
      to: sendEmailDto.to,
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
    const safeName = escapeHtml(contactEmailDto.name);
    const safeEmail = escapeHtml(contactEmailDto.email);
    const safeSubject = escapeHtml(contactEmailDto.subject);
    const safeMessage = escapeHtml(contactEmailDto.message).replace(
      /\n/g,
      '<br>',
    );

    const contactMsg: OutgoingEmail = {
      to: adminEmail,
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

    const userMsg: OutgoingEmail = {
      to: contactEmailDto.email,
      subject: 'We Received Your Message',
      html: `
      <h2>Thank you for contacting us!</h2>
      <p>Hi ${safeName},</p>
      <p>We have received your message and will get back to you soon.</p>
      <p><strong>Your message:</strong></p>
      <p>${safeMessage}</p>
      <br>
      <p>Best regards,<br>The Relist team</p>
    `,
    };

    await this.deliver(contactMsg);
    await this.deliver(userMsg);
  }

  // Every send goes through here, so a failure always surfaces as an
  // exception: a rejected email must never look sent to the caller
  private async deliver(message: OutgoingEmail): Promise<void> {
    if (!this.brevo) {
      throw new ServiceUnavailableException('Email service is not configured');
    }

    let response: Response;
    try {
      response = await fetch(BREVO_SEND_URL, {
        method: 'POST',
        headers: {
          'api-key': this.brevo.apiKey,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          sender: this.brevo.sender,
          to: [{ email: message.to }],
          subject: message.subject,
          ...(message.html
            ? { htmlContent: message.html }
            : { textContent: message.text }),
          ...(message.replyTo ? { replyTo: { email: message.replyTo } } : {}),
        }),
        signal: AbortSignal.timeout(BREVO_TIMEOUT_MS),
      });
    } catch (error) {
      this.logger.error('Could not reach Brevo to send an email:', error);
      throw new InternalServerErrorException('Failed to send email');
    }

    if (!response.ok) {
      // Log the reason but keep it out of the exception: Nest returns an
      // HttpException's message to the client, and Brevo's errors describe the
      // account (unverified sender, suspended key)
      const reason = await response.text().catch(() => '');
      this.logger.error(
        `Brevo rejected email (${response.status}): ${reason.slice(0, 500)}`,
      );
      throw new InternalServerErrorException('Failed to send email');
    }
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
