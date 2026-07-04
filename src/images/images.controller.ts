import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Req,
  UploadedFile,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiConsumes,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { Public } from '../auth/decorators/public.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { User, UserRole } from '../users/entities/user/user.entity';
import { CreateImageDto } from './dto/create-image.dto';
import { UpdateImageDto } from './dto/update-image.dto';
import { ImagesService } from './images.service';

interface AuthenticatedRequest extends Request {
  user: User;
}

@ApiTags('Images')
@Controller('images')
export class ImagesController {
  constructor(private readonly imagesService: ImagesService) {}

  /**
   * Upload a single image
   */
  @Post('upload')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024 } }),
  )
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Upload a single image' })
  @ApiConsumes('multipart/form-data')
  @ApiResponse({
    status: 201,
    description: 'Image uploaded successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - Seller/Admin access required',
  })
  async uploadImage(
    @UploadedFile() file: Express.Multer.File,
    @Body() createImageDto: CreateImageDto,
    @Req() req: AuthenticatedRequest,
  ) {
    await this.imagesService.assertCanManageEntityImages(
      req.user,
      createImageDto.entityType,
      createImageDto.entityId,
    );
    return this.imagesService.create(file, createImageDto);
  }

  /**
   * Upload a 3D model file (.glb/.gltf); returns its hosted URL
   */
  @Post('upload/model')
  @UseInterceptors(
    FileInterceptor('model', { limits: { fileSize: 25 * 1024 * 1024 } }),
  )
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Upload a 3D product model (.glb/.gltf)' })
  @ApiConsumes('multipart/form-data')
  @ApiResponse({ status: 201, description: 'Model uploaded successfully' })
  @ApiResponse({ status: 400, description: 'Invalid model file' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async uploadModel(@UploadedFile() file: Express.Multer.File) {
    return this.imagesService.uploadModel(file);
  }

  /**
   * Upload multiple images
   */
  @Post('upload/multiple')
  @UseInterceptors(
    FilesInterceptor('files', 10, { limits: { fileSize: 10 * 1024 * 1024 } }), // max 10 images, 10MB each
  )
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Upload multiple images' })
  @ApiConsumes('multipart/form-data')
  @ApiResponse({
    status: 201,
    description: 'Images uploaded successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - Seller/Admin access required',
  })
  async uploadMultipleImages(
    @UploadedFiles() files: Express.Multer.File[],
    @Body() createImageDto: CreateImageDto,
    @Req() req: AuthenticatedRequest,
  ) {
    await this.imagesService.assertCanManageEntityImages(
      req.user,
      createImageDto.entityType,
      createImageDto.entityId,
    );
    return this.imagesService.addMultipleImages(files, createImageDto);
  }

  /**
   * Get all images for an entity
   */
  @Get('entity/:entityType/:entityId')
  @Public()
  @ApiOperation({ summary: 'Get all images for a specific entity' })
  @ApiResponse({
    status: 200,
    description: 'Images retrieved successfully',
  })
  async findByEntity(
    @Param('entityType') entityType: string,
    @Param('entityId') entityId: string,
  ) {
    return this.imagesService.findByEntity(entityId, entityType);
  }

  /**
   * Get all images (admin only)
   */
  @Get()
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Get all images (Admin only)' })
  @ApiResponse({
    status: 200,
    description: 'Images retrieved successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - Admin access required',
  })
  async findAll() {
    return this.imagesService.findAll();
  }

  /**
   * Get a specific image
   */
  @Get(':id')
  @Public()
  @ApiOperation({ summary: 'Get a specific image by ID' })
  @ApiResponse({
    status: 200,
    description: 'Image retrieved successfully',
  })
  @ApiResponse({ status: 404, description: 'Image not found' })
  async findOne(@Param('id') id: string) {
    return this.imagesService.findOne(id);
  }

  /**
   * Update image metadata
   */
  @Patch(':id')
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Update image metadata' })
  @ApiResponse({
    status: 200,
    description: 'Image updated successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - Seller/Admin access required',
  })
  @ApiResponse({ status: 404, description: 'Image not found' })
  async update(
    @Param('id') id: string,
    @Body() updateImageDto: UpdateImageDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const image = await this.imagesService.findOne(id);
    await this.imagesService.assertCanManageEntityImages(
      req.user,
      image.entityType,
      image.entityId,
    );
    return this.imagesService.update(id, updateImageDto);
  }

  /**
   * Delete an image
   */
  @Delete(':id')
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Delete an image' })
  @ApiResponse({
    status: 200,
    description: 'Image deleted successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - Seller/Admin access required',
  })
  @ApiResponse({ status: 404, description: 'Image not found' })
  async remove(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    const image = await this.imagesService.findOne(id);
    await this.imagesService.assertCanManageEntityImages(
      req.user,
      image.entityType,
      image.entityId,
    );
    await this.imagesService.remove(id);
    return { message: 'Image successfully deleted' };
  }
}
