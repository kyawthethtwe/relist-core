import { Body, Controller, Post, Req } from '@nestjs/common';
import { Request } from 'express';
import { Public } from 'src/auth/decorators/public.decorator';
import { EmailService } from './email.service';
import { ContactEmailDto } from './dto/contact-email.dto';

@Controller('contact')
export class EmailController {
  constructor(private emailService: EmailService) {}

  @Public()
  @Post()
  async sendContactEmail(
    @Body() contactEmailDto: ContactEmailDto,
    @Req() req: Request,
  ) {
    await this.emailService.verifyCaptchaToken(
      contactEmailDto.captchaToken,
      req.ip,
    );
    await this.emailService.sendContactEmail(contactEmailDto);
    return { message: 'Contact email sent successfully' };
  }
}
