import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { User } from '../users/entities/user/user.entity';
import { UserRole } from '../users/entities/user/user.entity';
import { CancelReasonDto } from './dto/cancel-reason.dto';
import { CreateTransactionDto } from './dto/create-transaction.dto';
import { CreatePaymentIntentDto } from './dto/payment-intent.dto';
import { TransactionQueryDto } from './dto/transaction-query.dto';
import { UpdateTransactionItemDto } from './dto/update-transaction-item.dto';
import { UpdateTransactionDto } from './dto/update-transaction.dto';
import { TransactionService } from './transaction.service';

interface AuthenticatedRequest extends Request {
  user: User;
}

@ApiTags('Transactions')
@Controller('transaction')
export class TransactionController {
  constructor(private readonly transactionService: TransactionService) {}

  // Create transaction (buyer only)
  // POST /transaction
  //
  // Checkout holds stock for 30 minutes before any money moves, so an
  // unbounded loop here empties a seller's listings. This caps the rate;
  // MAX_PENDING_TRANSACTIONS in the service caps how many can be held at once.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post()
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Create a new transaction' })
  @ApiResponse({ status: 201, description: 'Transaction created successfully' })
  @ApiResponse({ status: 400, description: 'Invalid input data' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Product not found' })
  createTransaction(
    @Body(ValidationPipe) createTransactionDto: CreateTransactionDto,
    @Req() req: AuthenticatedRequest,
  ) {
    // Use authenticated user ID as buyer
    return this.transactionService.createTransaction(
      req.user.id,
      createTransactionDto,
    );
  }

  // Get all transactions (admin only)
  // GET /transaction
  @Get()
  @UseGuards(JwtAuthGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Get all transactions (admin only)' })
  @ApiResponse({
    status: 200,
    description: 'Transactions retrieved successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  findAll(
    @Query(ValidationPipe) query: TransactionQueryDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.transactionService.findAll(query, req.user.id, req.user.role);
  }

  // Get current user's purchases
  // GET /transaction/my-purchases
  @Get('my-purchases')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: "Get current user's purchases" })
  @ApiResponse({
    status: 200,
    description: 'Purchases retrieved successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  getMyPurchases(
    @Query(ValidationPipe) query: TransactionQueryDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.transactionService.findAll(
      { ...query, buyerId: req.user.id },
      req.user.id,
      req.user.role,
    );
  }

  // Get current user's sales
  // GET /transaction/my-sales
  @Get('my-sales')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: "Get current user's sales" })
  @ApiResponse({
    status: 200,
    description: 'Sales retrieved successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  getMySales(
    @Query(ValidationPipe) query: TransactionQueryDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.transactionService.findAll(
      { ...query, sellerId: req.user.id },
      req.user.id,
      req.user.role,
    );
  }

  // Get current user's transaction items (as seller)
  // GET /transaction/my-sales-items
  @Get('my-sales-items')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: "Get current user's transaction items" })
  @ApiResponse({
    status: 200,
    description: 'Transaction items retrieved successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  getMySalesItems(
    @Query(ValidationPipe) query: TransactionQueryDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.transactionService.getSaleItems(req.user.id, query);
  }

  // Get current user's transaction statistics
  // GET /transaction/my-stats
  @Get('my-stats')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: "Get current user's transaction statistics" })
  @ApiResponse({
    status: 200,
    description: 'Statistics retrieved successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  getMyStats(@Req() req: AuthenticatedRequest) {
    // Return both buyer and seller stats for current user
    return Promise.all([
      this.transactionService.getBuyerStats(req.user.id),
      this.transactionService.getSellerStats(req.user.id),
    ]).then(([buyerStats, sellerStats]) => ({
      buyer: buyerStats,
      seller: sellerStats,
    }));
  }

  // Get transaction by ID
  // GET /transaction/:id
  @Get(':id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Get transaction by ID' })
  @ApiResponse({
    status: 200,
    description: 'Transaction retrieved successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Transaction not found' })
  findOne(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    return this.transactionService.findOne(id, req.user.id, req.user.role);
  }

  // Update transaction
  // PATCH /transaction/:id
  @Patch(':id')
  @UseGuards(JwtAuthGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Update transaction (admin only)' })
  @ApiResponse({
    status: 200,
    description: 'Transaction updated successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Transaction not found' })
  updateTransaction(
    @Param('id') id: string,
    @Body(ValidationPipe) updateTransactionDto: UpdateTransactionDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.transactionService.updateTransaction(
      id,
      updateTransactionDto,
      req.user.id,
      req.user.role,
    );
  }

  // Cancel transaction
  // DELETE /transaction/:id
  @Delete(':id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Cancel transaction' })
  @ApiResponse({
    status: 200,
    description: 'Transaction cancelled successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Transaction not found' })
  cancelTransaction(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
    @Body(ValidationPipe) body?: CancelReasonDto,
  ) {
    // Use authenticated user ID - only buyer can cancel
    return this.transactionService.cancelTransaction(
      id,
      req.user.id,
      body?.reason,
    );
  }

  // Cancel one item of a paid order before it ships (buyer only); refunds
  // that item. Unpaid orders are cancelled whole via DELETE /transaction/:id.
  // DELETE /transaction/item/:itemId
  @Delete('item/:itemId')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Cancel and refund one unshipped item (buyer)' })
  @ApiResponse({
    status: 200,
    description: 'Item cancelled and refunded; returns the order',
  })
  @ApiResponse({ status: 400, description: 'Item cannot be cancelled' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not the buyer' })
  @ApiResponse({ status: 404, description: 'Transaction item not found' })
  @ApiResponse({
    status: 502,
    description: 'Refund sent to Stripe but not confirmed',
  })
  cancelTransactionItem(
    @Param('itemId') itemId: string,
    @Req() req: AuthenticatedRequest,
    @Body(ValidationPipe) body?: CancelReasonDto,
  ) {
    return this.transactionService.cancelTransactionItem(
      itemId,
      req.user.id,
      body?.reason,
    );
  }

  // Refund one item at any stage (admin only)
  // POST /transaction/item/:itemId/refund
  @Post('item/:itemId/refund')
  @UseGuards(JwtAuthGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Refund one item (admin only)' })
  @ApiResponse({
    status: 201,
    description: 'Item refunded; returns the order',
  })
  @ApiResponse({ status: 400, description: 'Item cannot be refunded' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Transaction item not found' })
  @ApiResponse({
    status: 502,
    description: 'Refund sent to Stripe but not confirmed',
  })
  refundTransactionItem(
    @Param('itemId') itemId: string,
    @Req() req: AuthenticatedRequest,
    @Body(ValidationPipe) body?: CancelReasonDto,
  ) {
    return this.transactionService.refundTransactionItem(
      itemId,
      req.user.id,
      body?.reason,
    );
  }

  // Update transaction item status
  // PATCH /transaction/item/:itemId
  @Patch('item/:itemId')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Update transaction item status' })
  @ApiResponse({
    status: 200,
    description: 'Transaction item updated successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Transaction item not found' })
  updateTransactionItem(
    @Param('itemId') itemId: string,
    @Body(ValidationPipe) updateItemDto: UpdateTransactionItemDto,
    @Req() req: AuthenticatedRequest,
  ) {
    // Use authenticated user ID - only seller can update their items
    return this.transactionService.updateTransactionItem(
      itemId,
      req.user.id,
      updateItemDto,
    );
  }

  // Payment integration routes
  // POST /transaction/payment-intent
  @Post('payment-intent')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Create payment intent' })
  @ApiResponse({
    status: 201,
    description: 'Payment intent created successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Transaction not found' })
  createPaymentIntent(
    @Body(ValidationPipe) createPaymentIntentDto: CreatePaymentIntentDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.transactionService.createPaymentIntent(
      createPaymentIntentDto,
      req.user.id,
    );
  }

  // POST /transaction/confirm-payment/:transactionId
  @Post('confirm-payment/:transactionId')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Confirm payment for transaction' })
  @ApiResponse({
    status: 200,
    description: 'Payment confirmed successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Transaction not found' })
  confirmPayment(
    @Param('transactionId') transactionId: string,
    @Body('paymentIntentId') paymentIntentId: string,
    @Req() req: AuthenticatedRequest,
    // @Body('paymentMetadata') paymentMetadata?: any,
  ) {
    return this.transactionService.confirmPayment(
      transactionId,
      paymentIntentId,
      req.user.id,
      // paymentMetadata,
    );
  }
}
