import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CloudinaryModule } from '../cloudinary/cloudinary.module';
import { Image } from './entities/image.entity';
import { ImagesService } from './images.service';

// No controller: product photos are managed through the product endpoints
@Module({
  imports: [TypeOrmModule.forFeature([Image]), CloudinaryModule],
  providers: [ImagesService],
  exports: [ImagesService],
})
export class ImagesModule {}
