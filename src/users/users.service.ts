import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import * as bcrypt from 'bcrypt';
import { Repository } from 'typeorm';
import { UpdateMeDto } from './dto/update-me.dto';
import { User } from './entities/user/user.entity';

export type SafeUser = Omit<User, 'password'>;

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User)
    private userRepository: Repository<User>,
  ) {}

  async create(email: string, password: string, name: string): Promise<User> {
    const normalizedEmail = this.normalizeEmail(email);
    const existingUser = await this.findByEmail(normalizedEmail);
    if (existingUser) {
      throw new ConflictException('User already exists');
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const user = this.userRepository.create({
      email: normalizedEmail,
      password: hashedPassword,
      name,
    });
    return this.userRepository.save(user);
  }

  async getAll(): Promise<User[]> {
    return this.userRepository.find();
  }

  async getMe(userId: string): Promise<SafeUser> {
    const user = await this.findById(userId);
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

    if (updateMeDto.email && updateMeDto.email !== user.email) {
      const existing = await this.findByEmail(updateMeDto.email);
      if (existing && existing.id !== userId) {
        throw new ConflictException('Email is already in use');
      }
    }

    const updatePayload: Partial<User> = {};

    if (updateMeDto.name !== undefined) updatePayload.name = updateMeDto.name;
    if (updateMeDto.email !== undefined)
      updatePayload.email = updateMeDto.email.toLowerCase();
    if (updateMeDto.phone !== undefined)
      updatePayload.phone = updateMeDto.phone;
    if (updateMeDto.avatarUrl !== undefined)
      updatePayload.avatarUrl = updateMeDto.avatarUrl;
    if (updateMeDto.address !== undefined) {
      updatePayload.address = updateMeDto.address;
    }

    if (Object.keys(updatePayload).length > 0) {
      await this.userRepository.update(userId, updatePayload);
    }

    const updatedUser = await this.findById(userId);
    if (!updatedUser) {
      throw new NotFoundException('User not found');
    }

    return this.toSafeUser(updatedUser);
  }

  async findByEmail(email: string): Promise<User | null> {
    return this.userRepository.findOne({
      where: { email: this.normalizeEmail(email) },
    });
  }

  // Login needs the hash, which is select:false on the entity
  async findByEmailWithPassword(email: string): Promise<User | null> {
    return this.userRepository
      .createQueryBuilder('user')
      .addSelect('user.password')
      .where('user.email = :email', { email: this.normalizeEmail(email) })
      .getOne();
  }

  // Emails are stored and looked up lowercased so 'Foo@x.com' and
  // 'foo@x.com' cannot become two accounts
  private normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  async findById(id: string): Promise<User | null> {
    return this.userRepository.findOne({ where: { id } });
  }

  async updatePassword(id: string, hashedPassword: string): Promise<void> {
    const user = await this.findById(id);
    if (!user) {
      throw new NotFoundException('User not found');
    }

    await this.userRepository.update(id, { password: hashedPassword });
  }

  private toSafeUser(user: User): SafeUser {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { password, ...safeUser } = user;
    return safeUser;
  }
}
