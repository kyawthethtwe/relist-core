import { Image } from '../../images/entities/image.entity';
import { User } from '../../users/entities/user/user.entity';
import {
  Product,
  ProductCondition,
  ProductStatus,
} from '../entities/product.entity';

export interface ProductWithImages extends Product {
  images?: Image[];
  // Only on responses to a signed-in user
  isFavorited?: boolean;
}

// The signed-in user behind a request, as JwtStrategy sets req.user
export type ProductViewer = Pick<User, 'id'> & Partial<Pick<User, 'role'>>;

// Response of PUT, DELETE and PATCH /products/:id/favorite
export interface FavoriteResult {
  isFavorited: boolean;
  favoriteCount: number;
  message: string;
}

export interface ProductFilterOptions {
  page?: number;
  limit?: number;
  search?: string;
  categoryId?: string;
  categorySlug?: string[];
  condition?: ProductCondition[];
  minPrice?: number;
  maxPrice?: number;
  location?: string;
  sellerId?: string;
  // Not a public filter: the controller pins public lists to active
  status?: ProductStatus;
  sortBy?: 'price' | 'createdAt' | 'viewCount' | 'relevance';
  sortOrder?: 'ASC' | 'DESC';
  includeImages?: boolean;
  favorited?: boolean;
  userId?: string;
}

export interface ProductListResponse {
  products: (Product | ProductWithImages)[];
  total: number;
  page: number;
  totalPages: number;
}

export type ProductFacetFilters = Pick<
  ProductFilterOptions,
  'search' | 'categorySlug' | 'condition' | 'minPrice' | 'maxPrice'
>;

// Response of GET /products/facets. A category or condition with no listings
// is left out rather than sent with a count of 0.
export interface ProductFacets {
  price: {
    // null when nothing matches
    min: number | null;
    max: number | null;
    ranges: { min?: number; max?: number; count: number }[];
  };
  categories: { slug: string; count: number }[];
  conditions: { value: ProductCondition; count: number }[];
}
