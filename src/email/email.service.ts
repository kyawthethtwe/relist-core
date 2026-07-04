import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as sgMail from '@sendgrid/mail';
import { SendEmailDto } from './dto/send-email.dto';
import { ContactEmailDto } from './dto/contact-email.dto';
@Injectable()
export class EmailService {
  constructor(private configService: ConfigService) {
    const apiKey = this.configService.get<string>('SENDGRID_API_KEY');
    sgMail.setApiKey(apiKey || '');
  }

  async sendEmail(sendEmailDto: SendEmailDto): Promise<void> {
    const from = this.configService.get<string>('SENDGRID_SENDER_EMAIL');
    const msg = {
      to: sendEmailDto.to,
      from: from || '<default_sender@example.com>',
      subject: sendEmailDto.subject,
      ...(sendEmailDto.html
        ? { html: sendEmailDto.html }
        : { text: sendEmailDto.text || 'No content provided' }),
    };
    try {
      await sgMail.send(msg);
    } catch (error) {
      console.error('Error sending email:', error);
      throw error;
    }
  }

  async sendContactEmail(contactEmailDto: ContactEmailDto): Promise<void> {
    const from = this.configService.get<string>('SENDGRID_SENDER_EMAIL');
    const adminEmail = this.configService.get<string>('ADMIN_CONTACT_EMAIL');
    // User-supplied values must be escaped: these emails are sent from our
    // domain, so injected HTML would make convincing phishing content
    const safeName = this.escapeHtml(contactEmailDto.name);
    const safeEmail = this.escapeHtml(contactEmailDto.email);
    const safeSubject = this.escapeHtml(contactEmailDto.subject);
    const safeMessage = this.escapeHtml(contactEmailDto.message).replace(
      /\n/g,
      '<br>',
    );

    const contactMsg = {
      to: adminEmail,
      from: from || '<default_sender@example.com>',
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

    const userMsg = {
      to: contactEmailDto.email,
      from: from || '<default_sender@example.com>',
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

    try {
      await sgMail.send(contactMsg);
      await sgMail.send(userMsg);
    } catch (error) {
      console.error('Error sending email:', error);
      throw error;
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
