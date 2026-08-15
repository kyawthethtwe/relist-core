import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });

  // In production the API sits behind a single reverse proxy (Render), so
  // req.ip is the proxy's address unless we trust one hop. Rate limiting and
  // the hCaptcha check both key off req.ip: without this every request looks
  // like the same client and the limits would apply to all users at once.
  // Trust exactly one hop — trusting all of them lets clients forge
  // X-Forwarded-For and sidestep the limits entirely.
  app.set('trust proxy', 1);

  // Swagger publishes every route, DTO shape and validation rule. That is a
  // map of the API for anyone probing it, so it is off in production unless
  // explicitly switched back on.
  const swaggerEnabled =
    process.env.NODE_ENV !== 'production' ||
    process.env.ENABLE_SWAGGER === 'true';

  const config = new DocumentBuilder()
    .setTitle('Second-Hand E-commerce API')
    .setDescription('API for second-hand marketplace platform')
    .setVersion('1.0')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        name: 'JWT',
        description: 'Enter JWT token',
        in: 'header',
      },
      'JWT-auth',
    )
    .addTag('Authentication', 'User authentication endpoints')
    .addTag('Users', 'User management endpoints')
    .addTag('Products', 'Product management endpoints')
    .addTag('Categories', 'Category management endpoints')
    .addTag('Transactions', 'Transaction management endpoints')
    .addTag('Images', 'Image upload and management endpoints')
    .build();

  if (swaggerEnabled) {
    const documentFactory = () => SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api', app, documentFactory);
  } else {
    console.log('Swagger disabled (set ENABLE_SWAGGER=true to expose /api)');
  }
  // Enable validation globally
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // Strip properties that don't have decorators
      transform: true, // Transform payloads to DTO instances
      forbidNonWhitelisted: false, // Allow files for file upload endpoints
      skipMissingProperties: false, // Validate all properties
    }),
  );

  // Fail closed: never fall back to allowing every origin with credentials.
  // Without APP_URL only local dev origins are accepted.
  const appUrl = process.env.APP_URL;
  const allowedOrigins = appUrl
    ? appUrl
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean)
    : ['http://localhost:3000', 'http://localhost:3001'];
  if (!appUrl) {
    console.warn(
      'APP_URL is not set; CORS is restricted to localhost dev origins',
    );
  }

  app.enableCors({
    origin: allowedOrigins,
    credentials: true,
  });

  await app.listen(process.env.PORT ?? 3000);
}
bootstrap().catch(console.error);
