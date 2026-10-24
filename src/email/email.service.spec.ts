import {
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { ContactEmailDto } from './dto/contact-email.dto';
import { EmailService } from './email.service';

// The JSON body Brevo's send endpoint receives
interface BrevoMessage {
  sender: { email: string; name: string };
  to: { email: string }[];
  subject: string;
  htmlContent?: string;
  textContent?: string;
  replyTo?: { email: string };
}

const sent = () =>
  new Response(JSON.stringify({ messageId: '<id@brevo>' }), { status: 201 });
const rejected = () =>
  new Response(
    JSON.stringify({
      code: 'unauthorized',
      message: 'Sender owner@example.com is not valid. Validate your sender.',
    }),
    { status: 400 },
  );

describe('EmailService', () => {
  const defaultConfig: Record<string, string | undefined> = {
    BREVO_API_KEY: 'xkeysib-test',
    BREVO_SENDER_EMAIL: 'no-reply@revibe.test',
    BREVO_SENDER_NAME: 'Relist Support',
    ADMIN_CONTACT_EMAIL: 'admin@revibe.test',
  };

  const contact: ContactEmailDto = {
    name: 'Jane Doe',
    email: 'jane@test.com',
    subject: 'Order problem',
    message: 'First line\nSecond line',
    captchaToken: 'captcha-token',
  };

  let fetchMock: jest.SpyInstance;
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

  function sentMessage(call: number): BrevoMessage {
    const [, init] = fetchMock.mock.calls[call] as [string, RequestInit];
    return JSON.parse(init.body as string) as BrevoMessage;
  }

  beforeEach(() => {
    fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementation(() => Promise.resolve(sent()));
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    loggerError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('sendEmail', () => {
    it('posts HTML to Brevo from the configured sender, with the API key', async () => {
      const service = await createService();

      await service.sendEmail({
        to: 'buyer@test.com',
        subject: 'Hello',
        html: '<p>Hi</p>',
      });

      expect(fetchMock).toHaveBeenCalledWith(
        'https://api.brevo.com/v3/smtp/email',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'api-key': 'xkeysib-test',
          }) as unknown as Record<string, string>,
        }),
      );
      expect(sentMessage(0)).toEqual({
        sender: { email: 'no-reply@revibe.test', name: 'Relist Support' },
        to: [{ email: 'buyer@test.com' }],
        subject: 'Hello',
        htmlContent: '<p>Hi</p>',
      });
    });

    it('sends plain text when no HTML is given', async () => {
      const service = await createService();

      await service.sendEmail({
        to: 'buyer@test.com',
        subject: 'Hello',
        text: 'Hi',
      });

      expect(sentMessage(0)).toMatchObject({ textContent: 'Hi' });
      expect(sentMessage(0)).not.toHaveProperty('htmlContent');
    });

    it('names the sender "Relist" when BREVO_SENDER_NAME is unset', async () => {
      const service = await createService({ BREVO_SENDER_NAME: undefined });

      await service.sendEmail({
        to: 'buyer@test.com',
        subject: 'Hello',
        text: 'Hi',
      });

      expect(sentMessage(0).sender).toEqual({
        email: 'no-reply@revibe.test',
        name: 'Relist',
      });
    });

    it('throws when Brevo rejects the email, logging the reason instead of exposing it', async () => {
      fetchMock.mockImplementation(() => Promise.resolve(rejected()));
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

    it('throws the same generic error when Brevo cannot be reached', async () => {
      fetchMock.mockRejectedValue(new TypeError('fetch failed'));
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
    });

    it.each(['BREVO_API_KEY', 'BREVO_SENDER_EMAIL'])(
      'rejects without calling Brevo when %s is unset',
      async (missing) => {
        const service = await createService({ [missing]: undefined });

        await expect(
          service.sendEmail({
            to: 'buyer@test.com',
            subject: 'Hello',
            text: 'Hi',
          }),
        ).rejects.toThrow(ServiceUnavailableException);
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );
  });

  describe('sendContactEmail', () => {
    it('notifies the admin with reply-to set, then confirms to the sender', async () => {
      const service = await createService();

      await service.sendContactEmail(contact);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(sentMessage(0)).toMatchObject({
        to: [{ email: 'admin@revibe.test' }],
        replyTo: { email: 'jane@test.com' },
        subject: 'Contact: Order problem',
      });
      expect(sentMessage(1)).toMatchObject({
        to: [{ email: 'jane@test.com' }],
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

      const { htmlContent: html } = sentMessage(0);
      expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
      expect(html).not.toContain('<img');
      expect(html).toContain('First line<br>Second line');
    });

    it('does not confirm to the sender when the admin notification fails', async () => {
      fetchMock.mockImplementationOnce(() => Promise.resolve(rejected()));
      const service = await createService();

      await expect(service.sendContactEmail(contact)).rejects.toThrow(
        InternalServerErrorException,
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('rejects without sending when ADMIN_CONTACT_EMAIL is unset', async () => {
      const service = await createService({ ADMIN_CONTACT_EMAIL: undefined });

      await expect(service.sendContactEmail(contact)).rejects.toThrow(
        ServiceUnavailableException,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
