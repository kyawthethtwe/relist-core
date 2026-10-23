import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
  ValidationPipe,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiConsumes,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { OptionalJwtAuthGuard } from 'src/auth/guards/optional-jwt-auth.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CreateProductDto } from './dto/create-product.dto';
import { ProductQueryDto } from './dto/product-query.dto';
import { ProductSearchDto } from './dto/product-search.dto';
import { UpdateProductDto } from './dto/update-product.dto';
import { ProductStatus } from './entities/product.entity';
import { ProductsService } from './products.service';
// import { Roles } from 'src/auth/decorators/roles.decorator';
// import { UserRole } from 'src/users/entities/user/user.entity';
import { User } from 'src/users/entities/user/user.entity';
import { Public } from '../auth/decorators/public.decorator';
import { Product } from './entities/product.entity';
import { ProductFilterOptions } from './interfaces/product-filter.interface';
interface AuthenticatedRequest extends Request {
  user: User;
}

@ApiTags('Products')
@Controller('products')
export class ProductsController {
  constructor(private readonly productsService: ProductsService) {}

  // Create a new product
  @Post()
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(
    FilesInterceptor('images', 10, { limits: { fileSize: 10 * 1024 * 1024 } }), // up to 10 images, 10MB each
  )
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Create a new product' })
  @ApiConsumes('multipart/form-data')
  @ApiResponse({
    status: 201,
    description: 'Product created successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async create(
    @Body(ValidationPipe) createProductDto: CreateProductDto,
    @UploadedFiles() files: Express.Multer.File[],
    @Req() req: AuthenticatedRequest,
  ) {
    console.log('Creating product for user:', req.user.id);
    console.log('Number of uploaded files:', files?.length || 0);
    return this.productsService.create(createProductDto, req.user.id, files);
  }

  // Get all products with optional filtering
  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @Get()
  @ApiOperation({ summary: 'Get all products with filtering' })
  @ApiResponse({
    status: 200,
    description: 'Products retrieved successfully',
  })
  async findAll(
    @Query(ValidationPipe) queryDto: ProductQueryDto,
    @Req() req?: AuthenticatedRequest,
  ) {
    // Public lists only ever show active listings, whatever the query says
    const options: ProductFilterOptions = {
      ...queryDto,
      status: ProductStatus.ACTIVE,
    };
    // Add userId if user is authenticated to decorate with favorite status
    if (req?.user?.id) {
      options.userId = req.user.id;
    }
    return this.productsService.findAll(options);
  }

  // Advanced search for products
  @Public()
  @Get('search')
  @ApiOperation({ summary: 'Advanced search for products' })
  @ApiResponse({
    status: 200,
    description: 'Search results retrieved successfully',
  })
  async search(@Query(ValidationPipe) searchDto: ProductSearchDto) {
    return this.productsService.advancedSearch(searchDto);
  }

  // Get featured products
  @Public()
  @Get('featured')
  @ApiOperation({ summary: 'Get featured products' })
  @ApiResponse({
    status: 200,
    description: 'Featured products retrieved successfully',
  })
  async getFeatured(@Query('limit') limit?: string) {
    // limit=0 used to mean no limit at all, and negative or non-numeric
    // values reached the query and failed with a 500
    const parsed = parseInt(limit ?? '', 10);
    const take = Number.isNaN(parsed) ? 10 : Math.min(Math.max(parsed, 1), 50);
    return this.productsService.getFeaturedProducts(take);
  }

  // Get current user's products
  @Get('my-products')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: "Get current user's products, in every status",
  })
  @ApiResponse({
    status: 200,
    description: 'User products retrieved successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async getMyProducts(@Req() req: AuthenticatedRequest) {
    return this.productsService.getMyProducts(req.user.id);
  }

  // The seller's edit page loads its listing here rather than through the
  // public GET /products/:id, so an expired token is refreshed instead of a
  // hidden listing coming back as 404
  @Get('my-products/:id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: "Get one of the current user's products" })
  @ApiResponse({ status: 200, description: 'Product in any status' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Not found or not yours' })
  async getMyProduct(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.productsService.findOwn(id, req.user);
  }

  @Get('statistics')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: "Get user's product statistics" })
  @ApiResponse({
    status: 200,
    description: 'Statistics retrieved successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async getProductStatistics(@Req() req: AuthenticatedRequest) {
    // This could be enhanced to return seller-specific statistics
    const productsResult = await this.productsService.getMyProducts(
      req.user.id,
    );
    const products = Array.isArray(productsResult) ? productsResult : [];

    const totalViews = products.reduce((sum: number, p: Product) => {
      return sum + (p.viewCount || 0);
    }, 0);

    const totalFavorites = products.reduce((sum: number, p: Product) => {
      return sum + (p.favoriteCount || 0);
    }, 0);

    return {
      totalProducts: products.length,
      activeProducts: products.filter((p) => p.status === ProductStatus.ACTIVE)
        .length,
      soldProducts: products.filter((p) => p.status === ProductStatus.SOLD)
        .length,
      totalViews,
      totalFavorites,
    };
  }

  @Public()
  @Get('seller/:sellerId')
  @ApiOperation({
    summary: "Get a seller's active, reserved and sold products",
  })
  @ApiResponse({
    status: 200,
    description: 'Seller products retrieved successfully',
  })
  @ApiResponse({ status: 404, description: 'Seller not found' })
  async getSellerProducts(@Param('sellerId', ParseUUIDPipe) sellerId: string) {
    return this.productsService.getSellerProducts(sellerId);
  }

  @Public()
  @Get('nearby')
  @ApiOperation({ summary: 'Get nearby products based on location' })
  @ApiResponse({
    status: 200,
    description: 'Nearby products retrieved successfully',
  })
  async getNearbyProducts(
    @Query('latitude') latitude: string,
    @Query('longitude') longitude: string,
    @Query('radius') radius: string = '10', // Default 10km radius
    @Query('limit') limit: string = '20',
  ) {
    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
    ) {
      throw new BadRequestException(
        'latitude and longitude must be valid coordinates',
      );
    }

    const radiusKm = Math.min(Math.max(parseFloat(radius) || 10, 1), 500);
    const take = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
    return this.productsService.findNearby(lat, lng, radiusKm, take);
  }

  @Public()
  @Get(':id')
  @ApiOperation({ summary: 'Get a specific product by ID' })
  @ApiResponse({
    status: 200,
    description:
      'Product retrieved successfully; isFavorited is set when signed in',
  })
  @ApiResponse({
    status: 404,
    description:
      'Product not found, or hidden, pending review or expired and the ' +
      'requester is neither its seller nor an admin',
  })
  async findOne(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req?: AuthenticatedRequest,
  ) {
    // The global OptionalJwtAuthGuard sets req.user on public routes when
    // the request carries a valid token
    return this.productsService.findOne(id, req?.user);
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(
    FilesInterceptor('images', 10, { limits: { fileSize: 10 * 1024 * 1024 } }), // up to 10 images, 10MB each
  )
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Update a product' })
  @ApiConsumes('multipart/form-data')
  @ApiResponse({
    status: 200,
    description: 'Product updated successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden - Not product owner' })
  @ApiResponse({ status: 404, description: 'Product not found' })
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(ValidationPipe) updateProductDto: UpdateProductDto,
    @UploadedFiles() files: Express.Multer.File[],
    @Req() req: AuthenticatedRequest,
  ) {
    return this.productsService.update(
      id,
      updateProductDto,
      req.user.id,
      false,
      files,
    );
  }

  @Patch(':id/mark-sold')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Mark a product as sold' })
  @ApiResponse({
    status: 200,
    description: 'Product marked as sold successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden - Not product owner' })
  @ApiResponse({ status: 404, description: 'Product not found' })
  async markAsSold(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.productsService.markAsSold(id, req.user.id);
  }

  @Put(':id/favorite')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Add a product to favorites (idempotent)' })
  @ApiResponse({
    status: 200,
    description:
      'Product is in favorites: { isFavorited, favoriteCount, message }',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Product not found' })
  @ApiResponse({ status: 400, description: 'Product not available' })
  async addFavorite(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.productsService.addFavorite(req.user.id, id);
  }

  @Delete(':id/favorite')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Remove a product from favorites (idempotent)' })
  @ApiResponse({
    status: 200,
    description:
      'Product is not in favorites: { isFavorited, favoriteCount, message }',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Product not found' })
  async removeFavorite(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.productsService.removeFavorite(req.user.id, id);
  }

  @Patch(':id/favorite')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Toggle favorite status for a product (prefer PUT / DELETE)',
  })
  @ApiResponse({
    status: 200,
    description: 'Favorite status toggled successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Product not found' })
  @ApiResponse({ status: 400, description: 'Product not available' })
  async toggleFavorite(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.productsService.toggleFavorite(req.user.id, id);
  }

  @Get('favorites/my')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: "Get current user's favorite products" })
  @ApiResponse({
    status: 200,
    description: 'User favorites retrieved successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async getMyFavorites(
    @Query(ValidationPipe) queryDto: ProductQueryDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.productsService.getUserFavorites(req.user.id, queryDto);
  }

  @Get('favorites/count')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: "Get current user's favorite count" })
  @ApiResponse({
    status: 200,
    description: 'Favorite count retrieved successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async getFavoriteCount(@Req() req: AuthenticatedRequest) {
    const count = await this.productsService.getFavoriteCount(req.user.id);
    return { count };
  }

  @Delete('favorites/clear')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: "Clear all user's favorites" })
  @ApiResponse({
    status: 200,
    description: 'All favorites cleared successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async clearAllFavorites(@Req() req: AuthenticatedRequest) {
    return this.productsService.clearAllFavorites(req.user.id);
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Delete a product' })
  @ApiResponse({
    status: 200,
    description: 'Product deleted successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden - Not product owner' })
  @ApiResponse({ status: 404, description: 'Product not found' })
  async remove(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.productsService.remove(id, req.user.id);
  }
}
