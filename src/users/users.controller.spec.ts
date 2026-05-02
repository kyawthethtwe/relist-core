import { Test, TestingModule } from '@nestjs/testing';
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
  };

  beforeEach(async () => {
    usersService = {
      getAll: jest.fn(),
      getMe: jest.fn(),
      updateMe: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [
        {
          provide: UsersService,
          useValue: usersService,
        },
      ],
    }).compile();

    controller = module.get<UsersController>(UsersController);
  });

  afterEach(() => {
    jest.clearAllMocks();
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
});
