import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Product } from '../../../products/entities/product.entity';
import { UserFavorite } from '../../../products/entities/user-favorite.entity';

export enum AuthProvider {
  EMAIL = 'email',
  GOOGLE = 'google',
}

export enum UserRole {
  USER = 'user',
  ADMIN = 'admin',
}

export interface UserAddress {
  street?: string;
  city?: string;
  state?: string;
  zipCode?: string;
  country?: string;
}

@Entity()
// Lookups match the trimmed, lowercased address exactly, so a row stored any
// other way can never sign in (accounts registered before normalization were
// locked out). The check also makes the unique constraint case-insensitive:
// two addresses differing only by case can't both pass it.
@Check('CHK_user_email_normalized', `"email" = lower(btrim("email"))`)
export class User {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ unique: true })
  email: string;

  // Null until the owner opens the link sent to this address. Nothing is
  // gated on it yet; the frontend shows a reminder.
  @Column({ type: 'timestamptz', nullable: true })
  emailVerifiedAt: Date | null;

  // Token and pending-change columns are select:false like the password, so
  // joined buyer/seller relations and the admin user list never carry them.
  // Tokens are stored as SHA-256 hashes: a database leak must not hand out
  // working links.
  @Index('IDX_user_email_verification_token', { unique: true })
  @Column({ type: 'varchar', nullable: true, select: false })
  emailVerificationTokenHash: string | null;

  @Column({ type: 'timestamptz', nullable: true, select: false })
  emailVerificationExpiresAt: Date | null;

  // The address an email change is waiting to move to. It stays here, and
  // the login address stays unchanged, until the link sent to it is opened.
  @Column({ type: 'varchar', nullable: true, select: false })
  pendingEmail: string | null;

  @Index('IDX_user_email_change_token', { unique: true })
  @Column({ type: 'varchar', nullable: true, select: false })
  emailChangeTokenHash: string | null;

  @Column({ type: 'timestamptz', nullable: true, select: false })
  emailChangeExpiresAt: Date | null;

  @Column({ nullable: true })
  phone: string;

  @Column({ nullable: true })
  avatarUrl: string;

  @Column({ type: 'jsonb', nullable: true })
  address: UserAddress;

  // Excluded from queries by default so joined seller/buyer relations never
  // serialize the hash; auth flows must select it explicitly.
  @Column({ nullable: true, select: false })
  password: string;

  @Column()
  name: string;

  @Column({ nullable: true })
  stripeCustomerId: string;

  @Column({ type: 'enum', enum: AuthProvider, default: AuthProvider.EMAIL })
  provider: AuthProvider;

  @Column({
    type: 'enum',
    enum: UserRole,
    default: UserRole.USER,
  })
  role: UserRole;

  @OneToMany(() => Product, (product) => product.seller)
  products: Product[];

  @OneToMany(() => UserFavorite, (favorite) => favorite.user)
  favorites: UserFavorite[];

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
