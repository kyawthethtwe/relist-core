import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './auth/auth.module';
import { JwtAuthGuard } from './auth/guards/jwt-auth.guard';
import { RolesGuard } from './auth/guards/roles.guard';
import { CategoryModule } from './category/category.module';
import stripeConfig from './config/stripe.config';
import dataSource from './config/typeorm.config';
import { ProductsModule } from './products/products.module';
import { TransactionModule } from './transaction/transaction.module';
import { User } from './users/entities/user/user.entity';
import { UsersModule } from './users/users.module';
import { ImagesModule } from './images/images.module';
import { CloudinaryModule } from './cloudinary/cloudinary.module';
import { StripeModule } from './stripe/stripe.module';
import { EmailModule } from './email/email.module';
import { OptionalJwtAuthGuard } from './auth/guards/optional-jwt-auth.guard';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
@Module({
  imports: [
    TypeOrmModule.forFeature([User]),
    ConfigModule.forRoot({
      isGlobal: true,
      load: [stripeConfig],
    }),
    ScheduleModule.forRoot(),
    // Baseline per-IP rate limit for the whole API. Sensitive routes tighten
    // this with @Throttle(); the Stripe webhook opts out with @SkipThrottle()
    // because Stripe bursts retries and a dropped event loses a payment.
    //
    // Storage is in-memory, matching the existing CacheModule setup. On more
    // than one instance each process counts separately, so the effective
    // limit multiplies by the instance count — move to the Redis storage
    // adapter when the API scales out.
    ThrottlerModule.forRoot([
      {
        name: 'default',
        ttl: 60_000,
        limit: 120,
      },
    ]),
    TypeOrmModule.forRoot(dataSource.options),
    AuthModule,
    UsersModule,
    ProductsModule,
    CategoryModule,
    TransactionModule,
    ImagesModule,
    CloudinaryModule,
    StripeModule,
    EmailModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    // Registered first so floods are rejected before any JWT verification or
    // database work happens.
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    {
      provide: APP_GUARD,
      useClass: RolesGuard,
    },
    { provide: APP_GUARD, useClass: OptionalJwtAuthGuard },
  ],
})
export class AppModule {}
