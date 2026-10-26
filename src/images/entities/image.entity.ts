import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Product } from '../../products/entities/product.entity';

// A product photo hosted on Cloudinary. Images only ever belong to a
// product, so they hang off it directly and go with it on delete.
@Entity()
@Index(['productId'])
export class Image {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  url: string;

  // Cloudinary's id for the file, needed to delete it there
  @Column({ nullable: true })
  publicId: string;

  // The cover photo: shown on cards, and the one listing grids load
  @Column({ default: false })
  isMain: boolean;

  @Column({ default: 0 })
  order: number;

  @ManyToOne(() => Product, (product) => product.images, {
    onDelete: 'CASCADE',
  })
  product: Product;

  @Column()
  productId: string;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
