import { ConflictException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import * as bcrypt from 'bcrypt';
import { Repository } from 'typeorm';
import { AuthProvider, User, UserRole } from './entities/user/user.entity';
import { UsersService } from './users.service';

type MockedRepository<T extends object> = Partial<
  Record<keyof Repository<T>, jest.Mock>
>;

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

describe('UsersService', () => {
  let service: UsersService;
  let userRepository: MockedRepository<User>;

  beforeEach(async () => {
    userRepository = {
      create: jest.fn(),
      save: jest.fn(),
      find: jest.fn(),
      findOne: jest.fn(),
      update: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsersService,
        {
          provide: getRepositoryToken(User),
          useValue: userRepository,
        },
      ],
    }).compile();

    service = module.get<UsersService>(UsersService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('create', () => {
    it('creates user with hashed password when email is unique', async () => {
      const password = 'Strong1!';
      const user = makeUser();
      jest.spyOn(service, 'findByEmail').mockResolvedValue(null);
      userRepository.create?.mockReturnValue(user);
      userRepository.save?.mockResolvedValue(user);

      const result = await service.create(user.email, password, user.name);

      expect(userRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          email: user.email,
          name: user.name,
        }),
      );
      const createCalls = (userRepository.create as jest.Mock).mock
        .calls as Array<[{ password: string }]>;
      const createdPayload = createCalls[0][0];
      expect(createdPayload.password).not.toBe(password);
      expect(await bcrypt.compare(password, createdPayload.password)).toBe(
        true,
      );
      expect(userRepository.save).toHaveBeenCalledWith(user);
      expect(result).toEqual(user);
    });

    it('throws conflict when user already exists', async () => {
      jest.spyOn(service, 'findByEmail').mockResolvedValue(makeUser());

      await expect(
        service.create('user@test.com', 'Strong1!', 'User'),
      ).rejects.toThrow(new ConflictException('User already exists'));
    });
  });

  describe('queries', () => {
    it('getAll returns repository users', async () => {
      const users = [makeUser()];
      userRepository.find?.mockResolvedValue(users);

      await expect(service.getAll()).resolves.toEqual(users);
      expect(userRepository.find).toHaveBeenCalled();
    });

    it('findByEmail queries by email', async () => {
      const user = makeUser();
      userRepository.findOne?.mockResolvedValue(user);

      await expect(service.findByEmail(user.email)).resolves.toEqual(user);
      expect(userRepository.findOne).toHaveBeenCalledWith({
        where: { email: user.email },
      });
    });

    it('findById queries by id', async () => {
      const user = makeUser();
      userRepository.findOne?.mockResolvedValue(user);

      await expect(service.findById(user.id)).resolves.toEqual(user);
      expect(userRepository.findOne).toHaveBeenCalledWith({
        where: { id: user.id },
      });
    });
  });

  describe('profile', () => {
    it('getMe returns safe user without password', async () => {
      const user = makeUser();
      jest.spyOn(service, 'findById').mockResolvedValue(user);

      const result = await service.getMe(user.id);

      expect((result as Record<string, unknown>).password).toBeUndefined();
      expect(result.id).toBe(user.id);
      expect(result.email).toBe(user.email);
    });

    it('getMe throws when user is missing', async () => {
      jest.spyOn(service, 'findById').mockResolvedValue(null);

      await expect(service.getMe('missing-user')).rejects.toThrow(
        new NotFoundException('User not found'),
      );
    });

    it('updateMe updates profile fields and returns safe user', async () => {
      const user = makeUser();
      const updated = makeUser({
        name: 'Updated User',
        phone: '+669999999',
        avatarUrl: 'https://example.com/new-avatar.jpg',
        address: {
          street: '456 New St',
          city: 'Yangon',
          state: 'Yangon',
          zipCode: '11181',
          country: 'Myanmar',
        },
      });

      jest
        .spyOn(service, 'findById')
        .mockResolvedValueOnce(user)
        .mockResolvedValueOnce(updated);
      jest.spyOn(service, 'findByEmail').mockResolvedValue(null);
      userRepository.update?.mockResolvedValue({ affected: 1 });

      const result = await service.updateMe(user.id, {
        name: updated.name,
        email: updated.email,
        phone: updated.phone,
        avatarUrl: updated.avatarUrl,
        address: updated.address,
      });

      expect(userRepository.update).toHaveBeenCalledWith(user.id, {
        name: updated.name,
        email: updated.email.toLowerCase(),
        phone: updated.phone,
        avatarUrl: updated.avatarUrl,
        address: updated.address,
      });
      expect((result as Record<string, unknown>).password).toBeUndefined();
      expect(result.name).toBe(updated.name);
      expect(result.avatarUrl).toBe(updated.avatarUrl);
    });

    it('updateMe throws conflict if updating to an existing email', async () => {
      const user = makeUser();
      jest.spyOn(service, 'findById').mockResolvedValue(user);
      jest
        .spyOn(service, 'findByEmail')
        .mockResolvedValue(
          makeUser({ id: 'other-user', email: 'taken@test.com' }),
        );

      await expect(
        service.updateMe(user.id, { email: 'taken@test.com' }),
      ).rejects.toThrow(new ConflictException('Email is already in use'));
    });
  });

  describe('updatePassword', () => {
    it('updates password when user exists', async () => {
      const user = makeUser();
      jest.spyOn(service, 'findById').mockResolvedValue(user);
      userRepository.update?.mockResolvedValue({ affected: 1 });

      await service.updatePassword(user.id, 'new-hashed-password');

      expect(userRepository.update).toHaveBeenCalledWith(user.id, {
        password: 'new-hashed-password',
      });
    });

    it('throws when user does not exist', async () => {
      jest.spyOn(service, 'findById').mockResolvedValue(null);

      await expect(
        service.updatePassword('missing-user', 'new-hash'),
      ).rejects.toThrow(new NotFoundException('User not found'));
    });
  });
});
