import { CacheModule } from '@nestjs/cache-manager';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { UsersModule } from 'src/users/users.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { EmailVerificationController } from './email-verification.controller';
import { EmailVerificationService } from './email-verification.service';
import { JwtStrategy } from './strategies/jwt.strategy';
import { LocalStrategy } from './strategies/local.strategy';
import { resolveTokenLifetimes, toJwtExpiresIn } from './token-lifetimes';
import { EmailModule } from 'src/email/email.module';
@Module({
  imports: [
    UsersModule,
    PassportModule,
    EmailModule,
    CacheModule.register({
      isGlobal: true,
      ttl: 24 * 60 * 60 * 1000, // 24 hours (cache-manager v6 TTLs are in ms)
    }),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: (config: ConfigService) => ({
        secret: config.get('JWT_SECRET'),
        signOptions: {
          expiresIn: toJwtExpiresIn(
            resolveTokenLifetimes(config).accessTokenMs,
          ),
        },
      }),
      inject: [ConfigService],
    }),
  ],
  controllers: [AuthController, EmailVerificationController],
  providers: [
    AuthService,
    EmailVerificationService,
    LocalStrategy,
    JwtStrategy,
  ],
})
export class AuthModule {}
