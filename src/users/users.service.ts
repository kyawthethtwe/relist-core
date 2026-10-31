import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import * as bcrypt from 'bcrypt';
import { IsNull, LessThan, QueryFailedError, Repository } from 'typeorm';
import { CloudinaryService } from '../cloudinary/cloudinary.service';
import { UpdateMeDto } from './dto/update-me.dto';
import { User } from './entities/user/user.entity';
import { normalizeEmail } from './normalize-email';

export type SafeUser = Omit<User, 'password'>;

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User)
    private userRepository: Repository<User>,
    private readonly cloudinaryService: CloudinaryService,
  ) {}

  // Signing up only reserves the address: the account stays pending (no
  // emailVerifiedAt) until its emailed link is opened, and a pending account
  // counts as non-existent everywhere else. So signing up again with a
  // pending address takes it over with the new name and password; the caller
  // then sends a fresh link, which retires the old one.
  async createPendingAccount(
    email: string,
    password: string,
    name: string,
  ): Promise<User> {
    const normalizedEmail = normalizeEmail(email);
    const existingUser = await this.findByEmail(normalizedEmail);
    if (existingUser?.emailVerifiedAt) {
      throw new ConflictException('User already exists');
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    if (existingUser) {
      // Conditional, so a link opened in the meantime isn't undone
      const result = await this.userRepository.update(
        { id: existingUser.id, emailVerifiedAt: IsNull() },
        { name, password: hashedPassword },
      );
      if (result.affected !== 1) {
        throw new ConflictException('User already exists');
      }
      return { ...existingUser, name };
    }

    const user = this.userRepository.create({
      email: normalizedEmail,
      password: hashedPassword,
      name,
    });
    try {
      return await this.userRepository.save(user);
    } catch (error) {
      // Two signups racing for one address both pass the check above
      if (this.isUniqueViolation(error)) {
        throw new ConflictException('User already exists');
      }
      throw error;
    }
  }

  async getAll(): Promise<User[]> {
    return this.userRepository.find();
  }

  // The owner's own view, so it adds the pending email change, which is
  // select:false to keep it out of joined buyer/seller relations
  async getMe(userId: string): Promise<SafeUser> {
    const user = await this.userRepository
      .createQueryBuilder('user')
      .addSelect('user.pendingEmail')
      .where('user.id = :id', { id: userId })
      .getOne();
    if (!user) {
      throw new NotFoundException('User not found');
    }

    return this.toSafeUser(user);
  }

  async updateMe(userId: string, updateMeDto: UpdateMeDto): Promise<SafeUser> {
    const user = await this.findById(userId);
    if (!user) {
      throw new NotFoundException('User not found');
    }

    // Changing the address needs the current password and a link opened in
    // the new inbox (POST /auth/change-email). Clients that echo the current
    // address back with the rest of the profile still work.
    if (
      updateMeDto.email !== undefined &&
      normalizeEmail(updateMeDto.email) !== user.email
    ) {
      throw new BadRequestException(
        'Email can no longer be changed here; use POST /auth/change-email',
      );
    }

    const updatePayload: Partial<User> = {};

    if (updateMeDto.name !== undefined) updatePayload.name = updateMeDto.name;
    if (updateMeDto.phone !== undefined)
      updatePayload.phone = updateMeDto.phone;
    if (updateMeDto.address !== undefined) {
      updatePayload.address = updateMeDto.address;
    }

    if (Object.keys(updatePayload).length > 0) {
      await this.userRepository.update(userId, updatePayload);
    }

    // Same shape as GET /users/me, pending email included, so the client
    // can replace its copy of the profile with this
    return this.getMe(userId);
  }

  // Every upload overwrites the user's one Cloudinary asset, so a new photo
  // leaves nothing behind and no public id needs storing. The version in the
  // returned URL changes each time, which is what makes browsers load it.
  async updateAvatar(
    userId: string,
    file: Express.Multer.File,
  ): Promise<SafeUser> {
    const upload = await this.cloudinaryService
      .uploadImage(file, {
        folder: 'avatars',
        public_id: userId,
        overwrite: true,
        invalidate: true,
        resource_type: 'image',
        // The controller's type check trusts what the client declared; this
        // is checked against the file itself, and keeps out SVG
        allowed_formats: ['jpg', 'png', 'webp'],
        // Avatars are public, and a phone photo's metadata can hold where it
        // was taken, so what gets stored is a stripped square copy
        transformation: {
          width: 512,
          height: 512,
          crop: 'fill',
          gravity: 'auto',
          flags: 'force_strip',
        },
      })
      .catch(() => {
        // uploadImage has logged the reason. Its message isn't shown because
        // it can carry connection details.
        throw new BadRequestException(
          'That photo could not be uploaded. Try again or choose a different image.',
        );
      });

    await this.userRepository.update(userId, { avatarUrl: upload.secure_url });
    return this.getMe(userId);
  }

  async findByEmail(email: string): Promise<User | null> {
    return this.userRepository.findOne({
      where: { email: normalizeEmail(email) },
    });
  }

  // Login needs the hash, which is select:false on the entity
  async findByEmailWithPassword(email: string): Promise<User | null> {
    return this.userRepository
      .createQueryBuilder('user')
      .addSelect('user.password')
      .where('user.email = :email', { email: normalizeEmail(email) })
      .getOne();
  }

  async findById(id: string): Promise<User | null> {
    return this.userRepository.findOne({ where: { id } });
  }

  // Changing the email re-checks the password, which is select:false
  async findByIdWithPassword(id: string): Promise<User | null> {
    return this.userRepository
      .createQueryBuilder('user')
      .addSelect('user.password')
      .where('user.id = :id', { id })
      .getOne();
  }

  // A pending signup holding an address someone else is moving to gives way.
  // False when the account was verified in the meantime.
  async deletePendingAccount(userId: string): Promise<boolean> {
    const result = await this.userRepository.delete({
      id: userId,
      emailVerifiedAt: IsNull(),
    });
    return result.affected === 1;
  }

  // Signups never completed since `before`. A pending account can't sign
  // in, so it owns no listings, orders or favourites that would block this.
  async deleteStalePendingAccounts(before: Date): Promise<number> {
    const result = await this.userRepository.delete({
      emailVerifiedAt: IsNull(),
      updatedAt: LessThan(before),
    });
    return result.affected ?? 0;
  }

  // Replaces any earlier token, so only the most recent link works
  async setEmailVerificationToken(
    userId: string,
    tokenHash: string,
    expiresAt: Date,
  ): Promise<void> {
    await this.userRepository.update(userId, {
      emailVerificationTokenHash: tokenHash,
      emailVerificationExpiresAt: expiresAt,
    });
  }

  async findByEmailVerificationToken(tokenHash: string): Promise<User | null> {
    return this.userRepository
      .createQueryBuilder('user')
      .addSelect('user.emailVerificationExpiresAt')
      .where('user.emailVerificationTokenHash = :tokenHash', { tokenHash })
      .getOne();
  }

  // Conditional on the token still being stored, so two requests racing with
  // one link can't both succeed. False means it was already used.
  async markEmailVerified(userId: string, tokenHash: string): Promise<boolean> {
    const result = await this.userRepository.update(
      { id: userId, emailVerificationTokenHash: tokenHash },
      {
        emailVerifiedAt: new Date(),
        emailVerificationTokenHash: null,
        emailVerificationExpiresAt: null,
      },
    );
    return result.affected === 1;
  }

  // Replaces any change already waiting, along with its link
  async setPendingEmailChange(
    userId: string,
    pendingEmail: string,
    tokenHash: string,
    expiresAt: Date,
  ): Promise<void> {
    await this.userRepository.update(userId, {
      pendingEmail: normalizeEmail(pendingEmail),
      emailChangeTokenHash: tokenHash,
      emailChangeExpiresAt: expiresAt,
    });
  }

  async findByEmailChangeToken(tokenHash: string): Promise<User | null> {
    return this.userRepository
      .createQueryBuilder('user')
      .addSelect(['user.pendingEmail', 'user.emailChangeExpiresAt'])
      .where('user.emailChangeTokenHash = :tokenHash', { tokenHash })
      .getOne();
  }

  // Moves the account to its pending address. Opening the link proved the
  // new inbox is the owner's, so it counts as verified, and any verification
  // link still out for the old address dies with it. Conditional on the
  // token like markEmailVerified; false means the link was already used.
  async applyEmailChange(
    userId: string,
    tokenHash: string,
    newEmail: string,
  ): Promise<boolean> {
    try {
      const result = await this.userRepository.update(
        { id: userId, emailChangeTokenHash: tokenHash },
        {
          email: normalizeEmail(newEmail),
          emailVerifiedAt: new Date(),
          pendingEmail: null,
          emailChangeTokenHash: null,
          emailChangeExpiresAt: null,
          emailVerificationTokenHash: null,
          emailVerificationExpiresAt: null,
        },
      );
      return result.affected === 1;
    } catch (error) {
      // Another account took the address between the caller's check and
      // this write
      if (this.isUniqueViolation(error)) {
        throw new ConflictException('Email is already in use');
      }
      throw error;
    }
  }

  // With a token hash, only that change is dropped, never a newer one the
  // user started in the meantime
  async clearPendingEmailChange(
    userId: string,
    tokenHash?: string,
  ): Promise<void> {
    await this.userRepository.update(
      tokenHash ? { id: userId, emailChangeTokenHash: tokenHash } : userId,
      {
        pendingEmail: null,
        emailChangeTokenHash: null,
        emailChangeExpiresAt: null,
      },
    );
  }

  async updatePassword(id: string, hashedPassword: string): Promise<void> {
    const user = await this.findById(id);
    if (!user) {
      throw new NotFoundException('User not found');
    }

    await this.userRepository.update(id, { password: hashedPassword });
  }

  private isUniqueViolation(error: unknown): boolean {
    return (
      error instanceof QueryFailedError &&
      (error.driverError as { code?: string } | undefined)?.code === '23505'
    );
  }

  private toSafeUser(user: User): SafeUser {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { password, ...safeUser } = user;
    return safeUser;
  }
}
