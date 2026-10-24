import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  INestApplication,
  Injectable,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import * as request from 'supertest';
import { AuthController } from '../src/auth/auth.controller';
import { AuthService } from '../src/auth/auth.service';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { LocalAuthGuard } from '../src/auth/guards/local-auth.guard';
import { StripeService } from '../src/stripe/stripe.service';
import { StripeWebhookController } from '../src/stripe/stripe-webhook.controller';
import { DeliverySimulationService } from '../src/transaction/delivery-simulation.service';
import { TransactionController } from '../src/transaction/transaction.controller';
import { TransactionService } from '../src/transaction/transaction.service';
import { UserRole } from '../src/users/entities/user/user.entity';
import { UsersService } from '../src/users/users.service';

const getHeaderValue = (
  value: string | string[] | undefined,
): string | undefined => (Array.isArray(value) ? value[0] : value);

@Injectable()
class TestJwtAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
      user?: {
        id: string;
        role: UserRole;
        email: string;
        name: string;
      };
    }>();

    const authHeader = getHeaderValue(req.headers.authorization);
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('Unauthorized');
    }

    const userId = getHeaderValue(req.headers['x-user-id']) || 'buyer-1';
    const rawRole = getHeaderValue(req.headers['x-user-role']);
    const role = rawRole === UserRole.ADMIN ? UserRole.ADMIN : UserRole.USER;

    req.user = {
      id: userId,
      role,
      email: `${userId}@test.local`,
      name: `User ${userId}`,
    };

    return true;
  }
}

@Injectable()
class TestLocalAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{
      user?: { id: string; role: UserRole; email: string; name: string };
    }>();
    req.user = {
      id: 'user-local',
      role: UserRole.USER,
      email: 'local@test.local',
      name: 'Local User',
    };
    return true;
  }
}

describe('Critical Flows (e2e)', () => {
  let app: INestApplication;
  let httpServer: Parameters<typeof request>[0];
  let authService: {
    refreshToken: jest.Mock;
    demoLogin: jest.Mock;
  };
  let transactionService: {
    createTransaction: jest.Mock;
    findAll: jest.Mock;
    getSaleItems: jest.Mock;
    getBuyerStats: jest.Mock;
    getSellerStats: jest.Mock;
    findOne: jest.Mock;
    cancelTransaction: jest.Mock;
    cancelTransactionItem: jest.Mock;
    refundTransactionItem: jest.Mock;
    requestReturn: jest.Mock;
    createPaymentIntent: jest.Mock;
    confirmPayment: jest.Mock;
    confirmPaymentFromWebhook: jest.Mock;
  };
  let stripeService: {
    constructWebhookEvent: jest.Mock;
  };
  let deliverySimulationService: { run: jest.Mock };

  beforeAll(async () => {
    authService = {
      refreshToken: jest.fn(),
      demoLogin: jest.fn(),
    };

    transactionService = {
      createTransaction: jest.fn(
        (
          buyerId: string,
          dto: { items: unknown[]; shippingInfo: unknown },
        ) => ({
          id: 'txn-created-1',
          buyerId,
          itemCount: dto.items.length,
          status: 'pending',
        }),
      ),
      findAll: jest.fn((query: Record<string, unknown>) => ({
        items: [],
        query,
      })),
      getSaleItems: jest.fn(
        (sellerId: string, query: Record<string, unknown>) => ({
          items: [{ id: 'item-1', sellerId, status: 'processing' }],
          query,
        }),
      ),
      getBuyerStats: jest.fn((buyerId: string) => ({
        totalOrders: 2,
        totalAmount: 1500,
        buyerId,
      })),
      getSellerStats: jest.fn((sellerId: string) => ({
        totalSales: 3,
        totalRevenue: 2200,
        sellerId,
      })),
      findOne: jest.fn((id: string, requesterId: string, role: UserRole) => {
        if (
          role !== UserRole.ADMIN &&
          requesterId !== 'buyer-1' &&
          requesterId !== 'seller-1'
        ) {
          throw new ForbiddenException(
            'You can only access your own transactions',
          );
        }
        return { id, buyerId: 'buyer-1', status: 'pending' };
      }),
      cancelTransaction: jest.fn(
        (id: string, requesterId: string, reason?: string) => {
          if (requesterId !== 'buyer-1') {
            throw new ForbiddenException(
              'Only buyer can cancel this transaction',
            );
          }
          return {
            id,
            status: 'cancelled',
            cancellationReason: reason ?? null,
          };
        },
      ),
      cancelTransactionItem: jest.fn(
        (itemId: string, requesterId: string, reason?: string) => ({
          id: 'txn-1',
          cancelledItemId: itemId,
          requesterId,
          reason: reason ?? null,
        }),
      ),
      refundTransactionItem: jest.fn(
        (itemId: string, requesterId: string, reason?: string) => ({
          id: 'txn-1',
          refundedItemId: itemId,
          requesterId,
          reason: reason ?? null,
        }),
      ),
      requestReturn: jest.fn(
        (itemId: string, requesterId: string, reason: string) => ({
          id: 'txn-1',
          returnRequestedItemId: itemId,
          requesterId,
          reason,
        }),
      ),
      createPaymentIntent: jest.fn(
        (dto: { transactionId: string }, requesterId: string) => {
          if (requesterId !== 'buyer-1') {
            throw new ForbiddenException(
              'Only the buyer can perform payment operations for this transaction',
            );
          }
          return {
            clientSecret: 'cs_test_123',
            transactionId: dto.transactionId,
          };
        },
      ),
      confirmPayment: jest.fn(
        (
          transactionId: string,
          paymentIntentId: string,
          requesterId: string,
        ) => {
          if (requesterId !== 'buyer-1') {
            throw new ForbiddenException(
              'Only the buyer can perform payment operations for this transaction',
            );
          }
          return {
            id: transactionId,
            paymentIntentId,
            status: 'paid',
          };
        },
      ),
      confirmPaymentFromWebhook: jest.fn(),
    };

    stripeService = {
      constructWebhookEvent: jest.fn(),
    };
    deliverySimulationService = {
      run: jest.fn(() => ({
        delivered: 1,
        shipped: 2,
        returned: 0,
        skipped: 0,
      })),
    };

    const moduleBuilder = Test.createTestingModule({
      controllers: [
        AuthController,
        TransactionController,
        StripeWebhookController,
      ],
      providers: [
        { provide: AuthService, useValue: authService },
        { provide: UsersService, useValue: { getMe: jest.fn() } },
        { provide: TransactionService, useValue: transactionService },
        { provide: StripeService, useValue: stripeService },
        {
          provide: DeliverySimulationService,
          useValue: deliverySimulationService,
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              if (key === 'NODE_ENV') return 'test';
              if (key === 'JWT_EXPIRES_IN') return '15m';
              if (key === 'REFRESH_TOKEN_EXPIRES_IN') return '7d';
              return undefined;
            }),
          },
        },
      ],
    });

    moduleBuilder.overrideGuard(JwtAuthGuard).useClass(TestJwtAuthGuard);
    moduleBuilder.overrideGuard(LocalAuthGuard).useClass(TestLocalAuthGuard);

    const moduleFixture: TestingModule = await moduleBuilder.compile();

    app = moduleFixture.createNestApplication({
      rawBody: true,
    });
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
      }),
    );
    await app.init();
    httpServer = app.getHttpServer() as Parameters<typeof request>[0];
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('Demo login', () => {
    it('signs in as a demo role and sets the auth cookies', async () => {
      authService.demoLogin.mockResolvedValue({
        access_token: 'demo-access',
        refresh_token: 'demo-refresh',
        user: { id: 'buyer-1', role: UserRole.USER },
      });

      const response = await request(httpServer)
        .post('/auth/demo-login')
        .send({ role: 'buyer' })
        .expect(201);

      expect(authService.demoLogin).toHaveBeenCalledWith('buyer');
      expect(response.body).toEqual({
        user: { id: 'buyer-1', role: UserRole.USER },
      });
      expect(response.headers['set-cookie']?.[0]).toContain(
        'access_token=demo-access',
      );
    });

    it.each([{}, { role: 'superadmin' }])(
      'returns 400 for an unknown role (%j)',
      async (body) => {
        await request(httpServer)
          .post('/auth/demo-login')
          .send(body)
          .expect(400);
        expect(authService.demoLogin).not.toHaveBeenCalled();
      },
    );
  });

  describe('Auth refresh flow', () => {
    it('returns 401 when refresh token is missing from both body and cookie', async () => {
      await request(httpServer).post('/auth/refresh').send({}).expect(401);
    });

    it('refreshes access token from body token and sets access_token cookie', async () => {
      authService.refreshToken.mockResolvedValue({
        access_token: 'new-access-token',
      });

      const response = await request(httpServer)
        .post('/auth/refresh')
        .send({ refresh_token: 'refresh-from-body' })
        .expect(201);

      expect(authService.refreshToken).toHaveBeenCalledWith(
        'refresh-from-body',
      );
      expect(response.body).toEqual({ message: 'Token refreshed' });
      const cookies = response.headers['set-cookie'];
      expect(cookies).toBeDefined();
      expect(cookies?.[0]).toContain('access_token=new-access-token');
    });

    it('falls back to refresh token from cookie when body token is absent', async () => {
      authService.refreshToken.mockResolvedValue({
        access_token: 'cookie-access-token',
      });

      await request(httpServer)
        .post('/auth/refresh')
        .set('Cookie', ['refresh_token=refresh-from-cookie'])
        .send({})
        .expect(201);

      expect(authService.refreshToken).toHaveBeenCalledWith(
        'refresh-from-cookie',
      );
    });
  });

  describe('Transaction payment authorization boundaries', () => {
    it('returns 401 when JWT is missing for payment-intent route', async () => {
      await request(httpServer)
        .post('/transaction/payment-intent')
        .send({ transactionId: 'txn-1' })
        .expect(401);
    });

    it('returns 400 when payment-intent payload is invalid', async () => {
      await request(httpServer)
        .post('/transaction/payment-intent')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'buyer-1')
        .send({})
        .expect(400);
    });

    it('returns 403 when non-buyer attempts to create payment-intent', async () => {
      await request(httpServer)
        .post('/transaction/payment-intent')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'other-user')
        .send({ transactionId: 'txn-1' })
        .expect(403);
    });

    it('creates payment-intent when requester is the buyer', async () => {
      const response = await request(httpServer)
        .post('/transaction/payment-intent')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'buyer-1')
        .send({ transactionId: 'txn-1' })
        .expect(201);

      expect(transactionService.createPaymentIntent).toHaveBeenCalledWith(
        { transactionId: 'txn-1' },
        'buyer-1',
      );
      expect(response.body).toEqual({
        clientSecret: 'cs_test_123',
        transactionId: 'txn-1',
      });
    });

    it('returns 403 when non-buyer confirms payment', async () => {
      await request(httpServer)
        .post('/transaction/confirm-payment/txn-1')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'other-user')
        .send({ paymentIntentId: 'pi_1' })
        .expect(403);
    });

    it('confirms payment when requester is buyer', async () => {
      const response = await request(httpServer)
        .post('/transaction/confirm-payment/txn-1')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'buyer-1')
        .send({ paymentIntentId: 'pi_1' })
        .expect(201);

      expect(transactionService.confirmPayment).toHaveBeenCalledWith(
        'txn-1',
        'pi_1',
        'buyer-1',
      );
      expect(response.body).toEqual({
        id: 'txn-1',
        paymentIntentId: 'pi_1',
        status: 'paid',
      });
    });
  });

  describe('Transaction dashboard and order access flows', () => {
    it('returns 401 for my-purchases when JWT is missing', async () => {
      await request(httpServer).get('/transaction/my-purchases').expect(401);
    });

    it('creates transaction using authenticated buyer id', async () => {
      const response = await request(httpServer)
        .post('/transaction')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'buyer-1')
        .send({
          items: [
            {
              productId: '3ec5b66d-6c3f-4684-9b62-06f05879ac8e',
              quantity: 1,
            },
          ],
          shippingInfo: {
            recipientName: 'John Doe',
            phone: '+66123456789',
            address: 'Bangkok',
          },
          paymentMethod: 'stripe',
        })
        .expect(201);

      expect(transactionService.createTransaction).toHaveBeenCalledWith(
        'buyer-1',
        expect.objectContaining({
          paymentMethod: 'stripe',
        }),
      );
      expect(response.body).toEqual({
        id: 'txn-created-1',
        buyerId: 'buyer-1',
        itemCount: 1,
        status: 'pending',
      });
    });

    it('returns 400 for invalid create transaction payload', async () => {
      await request(httpServer)
        .post('/transaction')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'buyer-1')
        .send({})
        .expect(400);
    });

    const validItems = [
      { productId: '3ec5b66d-6c3f-4684-9b62-06f05879ac8e', quantity: 1 },
    ];

    // A bare @ValidateNested accepted an order with no shipping address
    it('returns 400 when shippingInfo is missing', async () => {
      await request(httpServer)
        .post('/transaction')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'buyer-1')
        .send({ items: validItems })
        .expect(400);
      expect(transactionService.createTransaction).not.toHaveBeenCalled();
    });

    it.each([
      ['a blank recipient', { recipientName: '   ' }],
      ['an empty phone', { phone: '' }],
      ['an address over 500 characters', { address: 'x'.repeat(501) }],
      ['notes over 500 characters', { notes: 'x'.repeat(501) }],
    ])('returns 400 for shipping info with %s', async (_case, override) => {
      await request(httpServer)
        .post('/transaction')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'buyer-1')
        .send({
          items: validItems,
          shippingInfo: {
            recipientName: 'John Doe',
            phone: '+66123456789',
            address: 'Bangkok',
            ...override,
          },
        })
        .expect(400);
      expect(transactionService.createTransaction).not.toHaveBeenCalled();
    });

    it.each([
      ['no items', [], 'An order needs at least one item'],
      [
        'the same listing twice',
        [validItems[0], { ...validItems[0], quantity: 2 }],
        'Each listing can only appear once in an order',
      ],
    ])('returns 400 for an order with %s', async (_case, items, message) => {
      const response = await request(httpServer)
        .post('/transaction')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'buyer-1')
        .send({
          items,
          shippingInfo: {
            recipientName: 'John Doe',
            phone: '+66123456789',
            address: 'Bangkok',
          },
        })
        .expect(400);

      expect((response.body as { message: string[] }).message).toContain(
        message,
      );
      expect(transactionService.createTransaction).not.toHaveBeenCalled();
    });

    it('trims shipping fields before storing them', async () => {
      await request(httpServer)
        .post('/transaction')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'buyer-1')
        .send({
          items: validItems,
          shippingInfo: {
            recipientName: '  John Doe ',
            phone: '+66123456789',
            address: 'Bangkok',
          },
        })
        .expect(201);

      expect(transactionService.createTransaction).toHaveBeenCalledWith(
        'buyer-1',
        expect.objectContaining({
          shippingInfo: expect.objectContaining({
            recipientName: 'John Doe',
          }) as unknown,
        }),
      );
    });

    it('injects buyerId into my-purchases query', async () => {
      const response = await request(httpServer)
        .get('/transaction/my-purchases')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'buyer-1')
        .query({ paymentStatus: 'paid' })
        .expect(200);

      expect(transactionService.findAll).toHaveBeenCalledWith(
        {
          paymentStatus: 'paid',
          buyerId: 'buyer-1',
          page: 1,
          limit: 10,
        },
        'buyer-1',
        UserRole.USER,
      );
      expect(response.body).toEqual({
        items: [],
        query: {
          paymentStatus: 'paid',
          buyerId: 'buyer-1',
          page: 1,
          limit: 10,
        },
      });
    });

    it('injects sellerId into my-sales query', async () => {
      await request(httpServer)
        .get('/transaction/my-sales')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'seller-1')
        .query({ fulfillmentStatus: 'in_transit' })
        .expect(200);

      expect(transactionService.findAll).toHaveBeenCalledWith(
        {
          fulfillmentStatus: 'in_transit',
          sellerId: 'seller-1',
          page: 1,
          limit: 10,
        },
        'seller-1',
        UserRole.USER,
      );
    });

    it('returns sales items for authenticated seller', async () => {
      const response = await request(httpServer)
        .get('/transaction/my-sales-items')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'seller-1')
        .query({ itemStatus: 'shipped' })
        .expect(200);

      expect(transactionService.getSaleItems).toHaveBeenCalledWith('seller-1', {
        itemStatus: 'shipped',
        page: 1,
        limit: 10,
      });
      expect(response.body).toEqual({
        items: [{ id: 'item-1', sellerId: 'seller-1', status: 'processing' }],
        query: { itemStatus: 'shipped', page: 1, limit: 10 },
      });
    });

    it('returns combined buyer/seller stats in my-stats', async () => {
      const response = await request(httpServer)
        .get('/transaction/my-stats')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'buyer-1')
        .expect(200);

      expect(transactionService.getBuyerStats).toHaveBeenCalledWith('buyer-1');
      expect(transactionService.getSellerStats).toHaveBeenCalledWith('buyer-1');
      expect(response.body).toEqual({
        buyer: {
          totalOrders: 2,
          totalAmount: 1500,
          buyerId: 'buyer-1',
        },
        seller: {
          totalSales: 3,
          totalRevenue: 2200,
          sellerId: 'buyer-1',
        },
      });
    });

    it('returns 403 when outsider fetches transaction by id', async () => {
      await request(httpServer)
        .get('/transaction/txn-1')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'outsider')
        .expect(403);
    });

    it('allows admin to fetch transaction by id', async () => {
      const response = await request(httpServer)
        .get('/transaction/txn-1')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'admin-1')
        .set('x-user-role', UserRole.ADMIN)
        .expect(200);

      expect(transactionService.findOne).toHaveBeenCalledWith(
        'txn-1',
        'admin-1',
        UserRole.ADMIN,
      );
      expect(response.body).toEqual({
        id: 'txn-1',
        buyerId: 'buyer-1',
        status: 'pending',
      });
    });

    it('returns 403 when non-buyer cancels transaction', async () => {
      await request(httpServer)
        .delete('/transaction/txn-1')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'seller-1')
        .send({ reason: 'Not allowed' })
        .expect(403);
    });

    it('cancels transaction for buyer with reason', async () => {
      const response = await request(httpServer)
        .delete('/transaction/txn-1')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'buyer-1')
        .send({ reason: 'Changed my mind' })
        .expect(200);

      expect(transactionService.cancelTransaction).toHaveBeenCalledWith(
        'txn-1',
        'buyer-1',
        'Changed my mind',
      );
      expect(response.body).toEqual({
        id: 'txn-1',
        status: 'cancelled',
        cancellationReason: 'Changed my mind',
      });
    });

    it('returns 400 when the cancel reason is too long', async () => {
      await request(httpServer)
        .delete('/transaction/txn-1')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'buyer-1')
        .send({ reason: 'x'.repeat(501) })
        .expect(400);
      expect(transactionService.cancelTransaction).not.toHaveBeenCalled();
    });

    it('cancels a transaction without a body', async () => {
      await request(httpServer)
        .delete('/transaction/txn-1')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'buyer-1')
        .expect(200);

      expect(transactionService.cancelTransaction).toHaveBeenCalledWith(
        'txn-1',
        'buyer-1',
        undefined,
      );
    });

    it('cancels one item for the buyer', async () => {
      const response = await request(httpServer)
        .delete('/transaction/item/item-1')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'buyer-1')
        .send({ reason: 'Too slow' })
        .expect(200);

      expect(transactionService.cancelTransactionItem).toHaveBeenCalledWith(
        'item-1',
        'buyer-1',
        'Too slow',
      );
      // Not routed to the whole-order cancel
      expect(transactionService.cancelTransaction).not.toHaveBeenCalled();
      expect(response.body).toEqual(
        expect.objectContaining({ cancelledItemId: 'item-1' }),
      );
    });

    it('returns 400 when the item cancel reason is too long', async () => {
      await request(httpServer)
        .delete('/transaction/item/item-1')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'buyer-1')
        .send({ reason: 'x'.repeat(501) })
        .expect(400);
      expect(transactionService.cancelTransactionItem).not.toHaveBeenCalled();
    });

    it('refunds one item', async () => {
      await request(httpServer)
        .post('/transaction/item/item-1/refund')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'admin-1')
        .set('x-user-role', UserRole.ADMIN)
        .send({ reason: 'Damaged' })
        .expect(201);

      expect(transactionService.refundTransactionItem).toHaveBeenCalledWith(
        'item-1',
        'admin-1',
        'Damaged',
      );
    });

    // Delivery is simulated, so sellers no longer set item statuses
    it('has no seller route for updating an item', async () => {
      await request(httpServer)
        .patch('/transaction/item/item-1')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'seller-1')
        .send({ status: 'shipped' })
        .expect(404);
    });

    it('requests a return for the buyer, with the trimmed reason', async () => {
      const response = await request(httpServer)
        .post('/transaction/item/item-1/return')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'buyer-1')
        .send({ reason: '  Not as described ' })
        .expect(201);

      expect(transactionService.requestReturn).toHaveBeenCalledWith(
        'item-1',
        'buyer-1',
        'Not as described',
      );
      expect(response.body).toEqual(
        expect.objectContaining({ returnRequestedItemId: 'item-1' }),
      );
    });

    it.each([
      ['missing', {}],
      ['blank', { reason: '   ' }],
      ['too long', { reason: 'x'.repeat(501) }],
    ])('returns 400 when the return reason is %s', async (_case, body) => {
      await request(httpServer)
        .post('/transaction/item/item-1/return')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'buyer-1')
        .send(body)
        .expect(400);
      expect(transactionService.requestReturn).not.toHaveBeenCalled();
    });

    it('runs the delivery simulation on demand', async () => {
      const response = await request(httpServer)
        .post('/transaction/delivery/run')
        .set('Authorization', 'Bearer test-token')
        .set('x-user-id', 'admin-1')
        .set('x-user-role', UserRole.ADMIN)
        .expect(201);

      expect(deliverySimulationService.run).toHaveBeenCalledTimes(1);
      expect(response.body).toEqual({
        delivered: 1,
        shipped: 2,
        returned: 0,
        skipped: 0,
      });
    });
  });

  describe('Stripe webhook flow', () => {
    it('returns 400 when stripe-signature header is missing', async () => {
      await request(httpServer)
        .post('/stripe/webhook')
        .set('Content-Type', 'application/json')
        .send({ id: 'evt_1' })
        .expect(400);
    });

    it('returns 400 when webhook signature validation fails', async () => {
      stripeService.constructWebhookEvent.mockImplementation(() => {
        throw new Error('Invalid signature');
      });

      const response = await request(httpServer)
        .post('/stripe/webhook')
        .set('stripe-signature', 'bad-signature')
        .set('Content-Type', 'application/json')
        .send({ id: 'evt_1' })
        .expect(400);

      const body = response.body as { message?: string };
      expect(body.message).toContain('Webhook error: Invalid signature');
    });

    it('handles payment_intent.succeeded and confirms payment from webhook', async () => {
      stripeService.constructWebhookEvent.mockReturnValue({
        type: 'payment_intent.succeeded',
        data: {
          object: {
            id: 'pi_1',
            metadata: {
              transactionId: 'txn_1',
            },
          },
        },
      });

      const response = await request(httpServer)
        .post('/stripe/webhook')
        .set('stripe-signature', 'sig_123')
        .set('Content-Type', 'application/json')
        .send({ id: 'evt_1' })
        .expect(201);

      expect(transactionService.confirmPaymentFromWebhook).toHaveBeenCalledWith(
        'txn_1',
        'pi_1',
      );
      expect(response.body).toEqual({ received: true });
    });
  });
});
