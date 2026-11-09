import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import * as bcrypt from 'bcrypt';
import { IsNull, LessThan, QueryFailedError, Repository } from 'typeorm';
import { CloudinaryService } from '../cloudinary/cloudinary.service';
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

// The chain the service builds for select:false columns
const makeQueryBuilder = (result: User | null) => {
  const queryBuilder = {
    addSelect: jest.fn(),
    where: jest.fn(),
    getOne: jest.fn().mockResolvedValue(result),
  };
  queryBuilder.addSelect.mockReturnValue(queryBuilder);
  queryBuilder.where.mockReturnValue(queryBuilder);
  return queryBuilder;
};

const uniqueViolation = () =>
  new QueryFailedError('UPDATE "user" ...', [], {
    code: '23505',
  } as unknown as Error);

describe('UsersService', () => {
  let service: UsersService;
  let userRepository: MockedRepository<User>;
  let cloudinaryService: { uploadImage: jest.Mock };

  beforeEach(async () => {
    userRepository = {
      create: jest.fn(),
      save: jest.fn(),
      find: jest.fn(),
      findOne: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      createQueryBuilder: jest.fn(),
    };
    cloudinaryService = { uploadImage: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsersService,
        {
          provide: getRepositoryToken(User),
          useValue: userRepository,
        },
        {
          provide: CloudinaryService,
          useValue: cloudinaryService,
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

  describe('createPendingAccount', () => {
    it('creates user with hashed password when email is unique', async () => {
      const password = 'Strong1!';
      const user = makeUser();
      jest.spyOn(service, 'findByEmail').mockResolvedValue(null);
      userRepository.create?.mockReturnValue(user);
      userRepository.save?.mockResolvedValue(user);

      const result = await service.createPendingAccount(
        user.email,
        password,
        user.name,
      );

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

    it('throws conflict when a verified account has the address', async () => {
      jest
        .spyOn(service, 'findByEmail')
        .mockResolvedValue(makeUser({ emailVerifiedAt: new Date() }));

      await expect(
        service.createPendingAccount('user@test.com', 'Strong1!', 'User'),
      ).rejects.toThrow(new ConflictException('User already exists'));
      expect(userRepository.update).not.toHaveBeenCalled();
    });

    // A pending signup isn't an account yet: signing up again replaces it
    it('takes over a pending signup with the new name and password', async () => {
      const pending = makeUser({ id: 'user-1', emailVerifiedAt: null });
      jest.spyOn(service, 'findByEmail').mockResolvedValue(pending);
      userRepository.update?.mockResolvedValue({ affected: 1 });

      const result = await service.createPendingAccount(
        'user@test.com',
        'Newer1!x',
        'New Name',
      );

      const [criteria, changes] = (userRepository.update as jest.Mock).mock
        .calls[0] as [
        Record<string, unknown>,
        { name: string; password: string },
      ];
      // Conditional, so a link opened in the meantime isn't undone
      expect(criteria).toEqual({ id: 'user-1', emailVerifiedAt: IsNull() });
      expect(changes.name).toBe('New Name');
      expect(await bcrypt.compare('Newer1!x', changes.password)).toBe(true);
      expect(userRepository.save).not.toHaveBeenCalled();
      expect(result).toEqual(
        expect.objectContaining({ id: 'user-1', name: 'New Name' }),
      );
    });

    it('throws conflict when the pending signup was verified meanwhile', async () => {
      jest
        .spyOn(service, 'findByEmail')
        .mockResolvedValue(makeUser({ emailVerifiedAt: null }));
      userRepository.update?.mockResolvedValue({ affected: 0 });

      await expect(
        service.createPendingAccount('user@test.com', 'Strong1!', 'User'),
      ).rejects.toThrow(new ConflictException('User already exists'));
    });

    it('stores the address trimmed and lowercased', async () => {
      jest.spyOn(service, 'findByEmail').mockResolvedValue(null);
      userRepository.create?.mockImplementation(
        (value: Partial<User>) => value,
      );
      userRepository.save?.mockImplementation((value: User) =>
        Promise.resolve(value),
      );

      const result = await service.createPendingAccount(
        ' Mixed@Case.COM ',
        'Strong1!',
        'U',
      );

      expect(result.email).toBe('mixed@case.com');
    });

    // Two signups racing for one address both pass the lookup; the unique
    // constraint catches the second
    it('throws conflict when a concurrent signup took the address', async () => {
      jest.spyOn(service, 'findByEmail').mockResolvedValue(null);
      userRepository.create?.mockReturnValue(makeUser());
      userRepository.save?.mockRejectedValue(uniqueViolation());

      await expect(
        service.createPendingAccount('user@test.com', 'Strong1!', 'User'),
      ).rejects.toThrow(new ConflictException('User already exists'));
    });
  });

  describe('pending account cleanup', () => {
    it('deletes a pending account only while it is still pending', async () => {
      userRepository.delete?.mockResolvedValue({ affected: 1 });

      await expect(service.deletePendingAccount('user-1')).resolves.toBe(true);
      expect(userRepository.delete).toHaveBeenCalledWith({
        id: 'user-1',
        emailVerifiedAt: IsNull(),
      });

      userRepository.delete?.mockResolvedValue({ affected: 0 });
      await expect(service.deletePendingAccount('user-1')).resolves.toBe(false);
    });

    it('deletes signups last touched before the cutoff', async () => {
      const before = new Date('2026-10-18T00:00:00.000Z');
      userRepository.delete?.mockResolvedValue({ affected: 3 });

      await expect(service.deleteStalePendingAccounts(before)).resolves.toBe(3);
      expect(userRepository.delete).toHaveBeenCalledWith({
        emailVerifiedAt: IsNull(),
        updatedAt: LessThan(before),
      });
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
    it('getMe returns safe user without password, with the pending email', async () => {
      const user = makeUser({
        emailVerifiedAt: null,
        pendingEmail: 'next@test.com',
      });
      const queryBuilder = makeQueryBuilder(user);
      userRepository.createQueryBuilder?.mockReturnValue(queryBuilder);

      const result = await service.getMe(user.id);

      // pendingEmail is select:false so joined relations never carry it
      expect(queryBuilder.addSelect).toHaveBeenCalledWith('user.pendingEmail');
      expect(queryBuilder.where).toHaveBeenCalledWith('user.id = :id', {
        id: user.id,
      });
      expect((result as Record<string, unknown>).password).toBeUndefined();
      expect(result.id).toBe(user.id);
      expect(result.email).toBe(user.email);
      expect(result.emailVerifiedAt).toBeNull();
      expect(result.pendingEmail).toBe('next@test.com');
    });

    it('getMe throws when user is missing', async () => {
      userRepository.createQueryBuilder?.mockReturnValue(
        makeQueryBuilder(null),
      );

      await expect(service.getMe('missing-user')).rejects.toThrow(
        new NotFoundException('User not found'),
      );
    });

    it('updateMe updates profile fields and returns safe user', async () => {
      const user = makeUser();
      const updated = makeUser({
        name: 'Updated User',
        phone: '+669999999',
        address: {
          street: '456 New St',
          city: 'Yangon',
          state: 'Yangon',
          zipCode: '11181',
          country: 'Myanmar',
        },
      });

      jest.spyOn(service, 'findById').mockResolvedValueOnce(user);
      // The response is re-read like GET /users/me, pending email included
      userRepository.createQueryBuilder?.mockReturnValue(
        makeQueryBuilder(
          makeUser({ ...updated, pendingEmail: 'next@test.com' }),
        ),
      );
      userRepository.update?.mockResolvedValue({ affected: 1 });

      const result = await service.updateMe(user.id, {
        name: updated.name,
        // Echoing the current address back is fine; it is never written
        email: ' USER@test.com',
        phone: updated.phone,
        address: updated.address,
      });

      expect(userRepository.update).toHaveBeenCalledWith(user.id, {
        name: updated.name,
        phone: updated.phone,
        address: updated.address,
      });
      expect((result as Record<string, unknown>).password).toBeUndefined();
      expect(result.name).toBe(updated.name);
      expect(result.pendingEmail).toBe('next@test.com');
    });

    describe('updateAvatar', () => {
      const file = { buffer: Buffer.from('photo') } as Express.Multer.File;
      const newUrl =
        'https://res.cloudinary.com/test/image/upload/v2/avatars/user-1.jpg';

      it('stores the uploaded URL and returns the re-read profile', async () => {
        cloudinaryService.uploadImage.mockResolvedValue({
          secure_url: newUrl,
        });
        userRepository.createQueryBuilder?.mockReturnValue(
          makeQueryBuilder(
            makeUser({ avatarUrl: newUrl, pendingEmail: 'next@test.com' }),
          ),
        );

        const result = await service.updateAvatar('user-1', file);

        expect(userRepository.update).toHaveBeenCalledWith('user-1', {
          avatarUrl: newUrl,
        });
        expect((result as Record<string, unknown>).password).toBeUndefined();
        expect(result.avatarUrl).toBe(newUrl);
        expect(result.pendingEmail).toBe('next@test.com');
      });

      // A fixed public id is why a new photo leaves no orphan behind
      it('overwrites the user asset, keeping out other formats and metadata', async () => {
        cloudinaryService.uploadImage.mockResolvedValue({
          secure_url: newUrl,
        });
        userRepository.createQueryBuilder?.mockReturnValue(
          makeQueryBuilder(makeUser({ avatarUrl: newUrl })),
        );

        await service.updateAvatar('user-1', file);

        expect(cloudinaryService.uploadImage).toHaveBeenCalledWith(
          file,
          expect.objectContaining({
            folder: 'avatars',
            public_id: 'user-1',
            overwrite: true,
            invalidate: true,
            resource_type: 'image',
            allowed_formats: ['jpg', 'png', 'webp'],
            transformation: expect.objectContaining({
              flags: 'force_strip',
            }) as unknown,
          }),
        );
      });

      it('keeps the current photo and hides the reason when the upload fails', async () => {
        cloudinaryService.uploadImage.mockRejectedValue(
          new BadRequestException(
            'Error uploading image: connect ECONNREFUSED 10.0.0.1:443',
          ),
        );

        await expect(service.updateAvatar('user-1', file)).rejects.toThrow(
          new BadRequestException(
            'That photo could not be uploaded. Try again or choose a different image.',
          ),
        );
        expect(userRepository.update).not.toHaveBeenCalled();
      });
    });

    // Changing the address needs the password and the new inbox
    // (POST /auth/change-email); this endpoint took neither
    it('updateMe refuses to change the email', async () => {
      const user = makeUser();
      jest.spyOn(service, 'findById').mockResolvedValue(user);

      await expect(
        service.updateMe(user.id, { name: 'New', email: 'other@test.com' }),
      ).rejects.toThrow(
        new BadRequestException(
          'Email can no longer be changed here; use POST /auth/change-email',
        ),
      );
      expect(userRepository.update).not.toHaveBeenCalled();
    });
  });

  describe('email verification and change', () => {
    it('findByIdWithPassword selects the hash', async () => {
      const queryBuilder = makeQueryBuilder(makeUser());
      userRepository.createQueryBuilder?.mockReturnValue(queryBuilder);

      await service.findByIdWithPassword('user-1');

      expect(queryBuilder.addSelect).toHaveBeenCalledWith('user.password');
      expect(queryBuilder.where).toHaveBeenCalledWith('user.id = :id', {
        id: 'user-1',
      });
    });

    it('stores a verification token hash and expiry', async () => {
      const expiresAt = new Date('2026-10-24T12:00:00.000Z');

      await service.setEmailVerificationToken('user-1', 'hash-1', expiresAt);

      expect(userRepository.update).toHaveBeenCalledWith('user-1', {
        emailVerificationTokenHash: 'hash-1',
        emailVerificationExpiresAt: expiresAt,
      });
    });

    it('finds an account by verification token hash, with its expiry', async () => {
      const queryBuilder = makeQueryBuilder(makeUser());
      userRepository.createQueryBuilder?.mockReturnValue(queryBuilder);

      await service.findByEmailVerificationToken('hash-1');

      expect(queryBuilder.addSelect).toHaveBeenCalledWith(
        'user.emailVerificationExpiresAt',
      );
      expect(queryBuilder.where).toHaveBeenCalledWith(
        'user.emailVerificationTokenHash = :tokenHash',
        { tokenHash: 'hash-1' },
      );
    });

    // Matching on the hash makes the update the single-use check
    it('marks verified only while the token is still stored', async () => {
      userRepository.update?.mockResolvedValueOnce({ affected: 1 });
      userRepository.update?.mockResolvedValueOnce({ affected: 0 });

      await expect(service.markEmailVerified('user-1', 'hash-1')).resolves.toBe(
        true,
      );
      await expect(service.markEmailVerified('user-1', 'hash-1')).resolves.toBe(
        false,
      );
      expect(userRepository.update).toHaveBeenCalledWith(
        { id: 'user-1', emailVerificationTokenHash: 'hash-1' },
        {
          emailVerifiedAt: expect.any(Date) as Date,
          emailVerificationTokenHash: null,
          emailVerificationExpiresAt: null,
        },
      );
    });

    it('stores a pending change normalized', async () => {
      const expiresAt = new Date('2026-10-23T13:00:00.000Z');

      await service.setPendingEmailChange(
        'user-1',
        ' Next@Test.com',
        'hash-2',
        expiresAt,
      );

      expect(userRepository.update).toHaveBeenCalledWith('user-1', {
        pendingEmail: 'next@test.com',
        emailChangeTokenHash: 'hash-2',
        emailChangeExpiresAt: expiresAt,
      });
    });

    it('finds a pending change by token hash', async () => {
      const queryBuilder = makeQueryBuilder(makeUser());
      userRepository.createQueryBuilder?.mockReturnValue(queryBuilder);

      await service.findByEmailChangeToken('hash-2');

      expect(queryBuilder.addSelect).toHaveBeenCalledWith([
        'user.pendingEmail',
        'user.emailChangeExpiresAt',
      ]);
      expect(queryBuilder.where).toHaveBeenCalledWith(
        'user.emailChangeTokenHash = :tokenHash',
        { tokenHash: 'hash-2' },
      );
    });

    it('applies a change once, verifying the new address and killing old links', async () => {
      userRepository.update?.mockResolvedValueOnce({ affected: 1 });
      userRepository.update?.mockResolvedValueOnce({ affected: 0 });

      await expect(
        service.applyEmailChange('user-1', 'hash-2', 'next@test.com'),
      ).resolves.toBe(true);
      await expect(
        service.applyEmailChange('user-1', 'hash-2', 'next@test.com'),
      ).resolves.toBe(false);
      expect(userRepository.update).toHaveBeenCalledWith(
        { id: 'user-1', emailChangeTokenHash: 'hash-2' },
        {
          email: 'next@test.com',
          emailVerifiedAt: expect.any(Date) as Date,
          pendingEmail: null,
          emailChangeTokenHash: null,
          emailChangeExpiresAt: null,
          emailVerificationTokenHash: null,
          emailVerificationExpiresAt: null,
        },
      );
    });

    it('turns a unique violation on apply into a conflict', async () => {
      userRepository.update?.mockRejectedValue(uniqueViolation());

      await expect(
        service.applyEmailChange('user-1', 'hash-2', 'next@test.com'),
      ).rejects.toThrow(new ConflictException('Email is already in use'));
    });

    it('lets other database errors through', async () => {
      const failure = new Error('connection lost');
      userRepository.update?.mockRejectedValue(failure);

      await expect(
        service.applyEmailChange('user-1', 'hash-2', 'next@test.com'),
      ).rejects.toBe(failure);
    });

    it('clears one pending change by token, or any by user', async () => {
      await service.clearPendingEmailChange('user-1', 'hash-2');
      await service.clearPendingEmailChange('user-1');

      const cleared = {
        pendingEmail: null,
        emailChangeTokenHash: null,
        emailChangeExpiresAt: null,
      };
      expect(userRepository.update).toHaveBeenNthCalledWith(
        1,
        { id: 'user-1', emailChangeTokenHash: 'hash-2' },
        cleared,
      );
      expect(userRepository.update).toHaveBeenNthCalledWith(
        2,
        'user-1',
        cleared,
      );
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
