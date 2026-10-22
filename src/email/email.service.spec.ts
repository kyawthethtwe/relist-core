import {
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { CreateEmailOptions, Resend } from 'resend';
import { ContactEmailDto } from './dto/contact-email.dto';
import { EmailService } from './email.service';

const mockSend = jest.fn();

jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: { send: mockSend },
  })),
}));

const sent = { data: { id: 'email-1' }, error: null, headers: null };
const rejected = {
  data: null,
  error: {
    name: 'validation_error',
    statusCode: 403,
    message:
      'You can only send testing emails to your own email address (owner@example.com).',
  },
  headers: null,
};

describe('EmailService', () => {
  const defaultConfig: Record<string, string | undefined> = {
    RESEND_API_KEY: 're_test_123',
    RESEND_SENDER_EMAIL: 'ReVibe <no-reply@revibe.test>',
    ADMIN_CONTACT_EMAIL: 'admin@revibe.test',
  };

  const contact: ContactEmailDto = {
    name: 'Jane Doe',
    email: 'jane@test.com',
    subject: 'Order problem',
    message: 'First line\nSecond line',
    captchaToken: 'captcha-token',
  };

  let loggerError: jest.SpyInstance;

  async function createService(
    overrides: Record<string, string | undefined> = {},
  ): Promise<EmailService> {
    const config = { ...defaultConfig, ...overrides };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EmailService,
        {
          provide: ConfigService,
          useValue: { get: jest.fn((key: string) => config[key]) },
        },
      ],
    }).compile();

    return module.get<EmailService>(EmailService);
  }

  function sentMessage(call: number): CreateEmailOptions {
    return (mockSend.mock.calls[call] as [CreateEmailOptions])[0];
  }

  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockResolvedValue(sent);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    loggerError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('constructs the Resend client with the configured API key', async () => {
    await createService();

    expect(Resend).toHaveBeenCalledWith('re_test_123');
  });

  describe('sendEmail', () => {
    it('sends HTML from the configured sender', async () => {
      const service = await createService();

      await service.sendEmail({
        to: 'buyer@test.com',
        subject: 'Hello',
        html: '<p>Hi</p>',
      });

      expect(mockSend).toHaveBeenCalledWith({
        to: 'buyer@test.com',
        from: 'ReVibe <no-reply@revibe.test>',
        subject: 'Hello',
        html: '<p>Hi</p>',
      });
    });

    it('sends plain text when no HTML is given', async () => {
      const service = await createService();

      await service.sendEmail({
        to: 'buyer@test.com',
        subject: 'Hello',
        text: 'Hi',
      });

      expect(sentMessage(0)).toMatchObject({ text: 'Hi' });
      expect(sentMessage(0)).not.toHaveProperty('html');
    });

    it('falls back to the Resend test sender when RESEND_SENDER_EMAIL is unset', async () => {
      const service = await createService({ RESEND_SENDER_EMAIL: undefined });

      await service.sendEmail({
        to: 'buyer@test.com',
        subject: 'Hello',
        text: 'Hi',
      });

      expect(sentMessage(0).from).toBe('onboarding@resend.dev');
    });

    it('throws when Resend returns an error, logging the reason instead of exposing it', async () => {
      mockSend.mockResolvedValue(rejected);
      const service = await createService();

      await expect(
        service.sendEmail({
          to: 'buyer@test.com',
          subject: 'Hello',
          text: 'Hi',
        }),
      ).rejects.toThrow(
        new InternalServerErrorException('Failed to send email'),
      );
      expect(loggerError).toHaveBeenCalledWith(
        expect.stringContaining('owner@example.com'),
      );
    });

    it('rejects without calling Resend when RESEND_API_KEY is unset', async () => {
      const service = await createService({ RESEND_API_KEY: undefined });

      await expect(
        service.sendEmail({
          to: 'buyer@test.com',
          subject: 'Hello',
          text: 'Hi',
        }),
      ).rejects.toThrow(ServiceUnavailableException);
      expect(Resend).not.toHaveBeenCalled();
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('sendContactEmail', () => {
    it('notifies the admin with reply-to set, then confirms to the sender', async () => {
      const service = await createService();

      await service.sendContactEmail(contact);

      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(sentMessage(0)).toMatchObject({
        to: 'admin@revibe.test',
        from: 'ReVibe <no-reply@revibe.test>',
        replyTo: 'jane@test.com',
        subject: 'Contact: Order problem',
      });
      expect(sentMessage(1)).toMatchObject({
        to: 'jane@test.com',
        from: 'ReVibe <no-reply@revibe.test>',
        subject: 'We Received Your Message',
      });
      expect(sentMessage(1)).not.toHaveProperty('replyTo');
    });

    it('escapes user-supplied HTML', async () => {
      const service = await createService();

      await service.sendContactEmail({
        ...contact,
        name: '<img src=x onerror=alert(1)>',
      });

      const { html } = sentMessage(0);
      expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
      expect(html).not.toContain('<img');
      expect(html).toContain('First line<br>Second line');
    });

    it('does not confirm to the sender when the admin notification fails', async () => {
      mockSend.mockResolvedValueOnce(rejected);
      const service = await createService();

      await expect(service.sendContactEmail(contact)).rejects.toThrow(
        InternalServerErrorException,
      );
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('rejects without sending when ADMIN_CONTACT_EMAIL is unset', async () => {
      const service = await createService({ ADMIN_CONTACT_EMAIL: undefined });

      await expect(service.sendContactEmail(contact)).rejects.toThrow(
        ServiceUnavailableException,
      );
      expect(mockSend).not.toHaveBeenCalled();
    });
  });
});
