import { ExecutionContext, INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import * as request from 'supertest';
import { App } from 'supertest/types';
import { AuthProvider, User, UserRole } from './entities/user/user.entity';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

// create a user object
const makeUser = (overrides: Partial<User> = {}): User =>
  ({
    id: 'user-1',
    email: 'user@test.com',
    phone: '+660000000',
    avatarUrl: 'https://example.com/avatar.jpg',
    address: {
      street: '123 Main St',
      city: 'Bangkok',
      state: 'Bangkok',
      zipCode: '10110',
      country: 'Thailand',
    },
    password: 'hashed-password',
    name: 'Test User',
    stripeCustomerId: undefined as unknown as string,
    provider: AuthProvider.EMAIL,
    role: UserRole.USER,
    products: [],
    favorites: [],
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  }) as User;

describe('UsersController', () => {
  let controller: UsersController;
  let usersService: {
    getAll: jest.Mock;
    getMe: jest.Mock;
    updateMe: jest.Mock;
    updateAvatar: jest.Mock;
  };
  let app: INestApplication<App>;

  beforeEach(async () => {
    usersService = {
      getAll: jest.fn(),
      getMe: jest.fn(),
      updateMe: jest.fn(),
      updateAvatar: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [
        {
          provide: UsersService,
          useValue: usersService,
        },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (context: ExecutionContext) => {
          context.switchToHttp().getRequest<{ user: unknown }>().user = {
            id: 'user-1',
          };
          return true;
        },
      })
      .compile();

    controller = module.get<UsersController>(UsersController);
    app = module.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    jest.clearAllMocks();
    await app.close();
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('getAllUsers returns users from service', async () => {
    const users = [
      makeUser(),
      makeUser({ id: 'user-2', email: 'u2@test.com' }),
    ];
    usersService.getAll.mockResolvedValue(users);

    const result = await controller.getAllUsers();

    expect(usersService.getAll).toHaveBeenCalled();
    expect(result).toEqual(users);
  });

  it('getMe returns current user profile', async () => {
    const req = { user: { id: 'user-1' } as User };
    const safeUser = {
      ...makeUser(),
      password: undefined,
    };
    usersService.getMe.mockResolvedValue(safeUser);

    const result = await controller.getMe(req as never);

    expect(usersService.getMe).toHaveBeenCalledWith('user-1');
    expect(result).toEqual(safeUser);
  });

  it('updateMe delegates update to service with authenticated user id', async () => {
    const req = { user: { id: 'user-1' } as User };
    const dto = {
      name: 'Updated Name',
      phone: '+660000001',
      address: {
        street: '789 Street',
      },
    };
    const updated = {
      ...makeUser({ name: 'Updated Name', phone: '+660000001' }),
      password: undefined,
    };
    usersService.updateMe.mockResolvedValue(updated);

    const result = await controller.updateMe(req as never, dto as never);

    expect(usersService.updateMe).toHaveBeenCalledWith('user-1', dto);
    expect(result).toEqual(updated);
  });

  // Through real HTTP, because the limits live in the multer options
  describe('POST /users/me/avatar', () => {
    const upload = (
      buffer: Buffer,
      filename: string,
      contentType: string,
      field = 'avatar',
    ) =>
      request(app.getHttpServer())
        .post('/users/me/avatar')
        .attach(field, buffer, { filename, contentType });

    it('passes the file to the service for the signed-in user', async () => {
      const updated = { ...makeUser(), password: undefined };
      usersService.updateAvatar.mockResolvedValue(updated);

      await upload(Buffer.from('photo'), 'me.jpg', 'image/jpeg').expect(201);

      expect(usersService.updateAvatar).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({
          buffer: Buffer.from('photo'),
          mimetype: 'image/jpeg',
        }),
      );
    });

    it('refuses files that are not JPG, PNG or WebP', async () => {
      const response = await upload(
        Buffer.from('<svg/>'),
        'me.svg',
        'image/svg+xml',
      ).expect(400);

      expect((response.body as { message: string }).message).toBe(
        'Profile photos must be JPG, PNG or WebP',
      );
      expect(usersService.updateAvatar).not.toHaveBeenCalled();
    });

    it('refuses files over 5 MB', async () => {
      await upload(
        Buffer.alloc(5 * 1024 * 1024 + 1),
        'huge.jpg',
        'image/jpeg',
      ).expect(413);

      expect(usersService.updateAvatar).not.toHaveBeenCalled();
    });

    it('asks for a file when the request has none', async () => {
      const response = await request(app.getHttpServer())
        .post('/users/me/avatar')
        .expect(400);

      expect((response.body as { message: string }).message).toBe(
        'Choose an image to upload',
      );
    });
  });
});
