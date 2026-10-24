import 'reflect-metadata';
import * as bcrypt from 'bcrypt';
import { v2 as cloudinary } from 'cloudinary';
import dataSource from '../../data-source';
import { Category } from '../category/entities/category.entity';
import { Image, ImageType } from '../images/entities/image.entity';
import {
  Product,
  ProductCondition,
  ProductStatus,
} from '../products/entities/product.entity';
import {
  AuthProvider,
  User,
  UserAddress,
  UserRole,
} from '../users/entities/user/user.entity';
import { assertSafeToSeed } from './seed-guard';

type SeedUser = {
  email: string;
  name: string;
  role: UserRole;
  phone: string;
  avatarUrl: string;
  address: UserAddress;
};

type SeedCategory = {
  name: string;
  slug: string;
  description: string;
};

type SeedProduct = {
  title: string;
  description: string;
  price: number;
  condition: ProductCondition;
  quantity: number;
  categorySlug: string;
  sellerEmail: string;
  isNegotiable: boolean;
  brand: string;
  model?: string;
  yearOfPurchase?: number;
  reasonForSelling: string;
  imageUrls: string[];
};

type UploadedImageInfo = {
  url: string;
  publicId?: string;
  width?: number;
  height?: number;
  format?: string;
};

const seedUsers: SeedUser[] = [
  {
    email: 'admin@revibe.dev',
    name: 'ReVibe Admin',
    role: UserRole.ADMIN,
    phone: '+6600000001',
    avatarUrl: 'https://picsum.photos/id/1005/300/300',
    address: {
      street: '1 Admin Road',
      city: 'Bangkok',
      state: 'Bangkok',
      zipCode: '10110',
      country: 'Thailand',
    },
  },
  {
    email: 'buyer@revibe.dev',
    name: 'Demo Buyer',
    role: UserRole.USER,
    phone: '+6600000002',
    avatarUrl: 'https://picsum.photos/id/1027/300/300',
    address: {
      street: '2 Buyer Lane',
      city: 'Bangkok',
      state: 'Bangkok',
      zipCode: '10200',
      country: 'Thailand',
    },
  },
  {
    email: 'seller1@revibe.dev',
    name: 'Seller One',
    role: UserRole.USER,
    phone: '+6600000003',
    avatarUrl: 'https://picsum.photos/id/1011/300/300',
    address: {
      street: '11 Market Street',
      city: 'Bangkok',
      state: 'Bangkok',
      zipCode: '10300',
      country: 'Thailand',
    },
  },
  {
    email: 'seller2@revibe.dev',
    name: 'Seller Two',
    role: UserRole.USER,
    phone: '+6600000004',
    avatarUrl: 'https://picsum.photos/id/1012/300/300',
    address: {
      street: '22 Trade Avenue',
      city: 'Chiang Mai',
      state: 'Chiang Mai',
      zipCode: '50000',
      country: 'Thailand',
    },
  },
  {
    email: 'seller3@revibe.dev',
    name: 'Seller Three',
    role: UserRole.USER,
    phone: '+6600000005',
    avatarUrl: 'https://picsum.photos/id/1013/300/300',
    address: {
      street: '33 Vintage Road',
      city: 'Phuket',
      state: 'Phuket',
      zipCode: '83000',
      country: 'Thailand',
    },
  },
];

const seedCategories: SeedCategory[] = [
  {
    name: 'Electronics',
    slug: 'electronics',
    description: 'Phones, tablets, laptops, and gadgets.',
  },
  {
    name: 'Fashion',
    slug: 'fashion',
    description: 'Clothing, shoes, and accessories.',
  },
  {
    name: 'Home & Living',
    slug: 'home-living',
    description: 'Furniture and home essentials.',
  },
  {
    name: 'Sports',
    slug: 'sports',
    description: 'Sports and outdoor equipment.',
  },
  {
    name: 'Books',
    slug: 'books',
    description: 'Books, magazines, and study materials.',
  },
  {
    name: 'Collectibles',
    slug: 'collectibles',
    description: 'Rare and collectible items.',
  },
];

const seedProducts: SeedProduct[] = [
  {
    title: '[Seed] iPhone 13 128GB Midnight',
    description:
      'Well-maintained iPhone 13 with minor wear. Battery health at 88%.',
    price: 16900,
    condition: ProductCondition.GOOD,
    quantity: 2,
    categorySlug: 'electronics',
    sellerEmail: 'seller1@revibe.dev',
    isNegotiable: true,
    brand: 'Apple',
    model: 'iPhone 13',
    yearOfPurchase: 2023,
    reasonForSelling: 'Upgraded to newer model',
    imageUrls: [
      'https://picsum.photos/id/160/1200/900',
      'https://picsum.photos/id/250/1200/900',
    ],
  },
  {
    title: '[Seed] Sony WH-1000XM4 Headphones',
    description: 'Noise-cancelling headphones with case and charging cable.',
    price: 6500,
    condition: ProductCondition.LIKE_NEW,
    quantity: 4,
    categorySlug: 'electronics',
    sellerEmail: 'seller1@revibe.dev',
    isNegotiable: false,
    brand: 'Sony',
    model: 'WH-1000XM4',
    yearOfPurchase: 2024,
    reasonForSelling: 'Unused extra pair',
    imageUrls: ['https://picsum.photos/id/1080/1200/900'],
  },
  {
    title: '[Seed] Nike Running Shoes Size 42',
    description: 'Comfortable running shoes, used for about 3 months.',
    price: 1800,
    condition: ProductCondition.GOOD,
    quantity: 3,
    categorySlug: 'fashion',
    sellerEmail: 'seller2@revibe.dev',
    isNegotiable: true,
    brand: 'Nike',
    model: 'Pegasus',
    yearOfPurchase: 2024,
    reasonForSelling: 'Wrong size after recovery',
    imageUrls: ['https://picsum.photos/id/21/1200/900'],
  },
  {
    title: '[Seed] Leather Tote Bag',
    description: 'Minimal leather tote bag in excellent condition.',
    price: 1200,
    condition: ProductCondition.LIKE_NEW,
    quantity: 2,
    categorySlug: 'fashion',
    sellerEmail: 'seller2@revibe.dev',
    isNegotiable: false,
    brand: 'Generic',
    yearOfPurchase: 2024,
    reasonForSelling: 'Changing style',
    imageUrls: ['https://picsum.photos/id/1062/1200/900'],
  },
  {
    title: '[Seed] Mid-Century Wooden Chair',
    description: 'Solid wood chair, sturdy and recently polished.',
    price: 2400,
    condition: ProductCondition.GOOD,
    quantity: 1,
    categorySlug: 'home-living',
    sellerEmail: 'seller3@revibe.dev',
    isNegotiable: true,
    brand: 'HomeCraft',
    reasonForSelling: 'Moving to a smaller apartment',
    imageUrls: [
      'https://picsum.photos/id/204/1200/900',
      'https://picsum.photos/id/29/1200/900',
    ],
  },
  {
    title: '[Seed] Table Lamp Warm Light',
    description: 'Modern table lamp with warm white bulb included.',
    price: 650,
    condition: ProductCondition.LIKE_NEW,
    quantity: 5,
    categorySlug: 'home-living',
    sellerEmail: 'seller3@revibe.dev',
    isNegotiable: false,
    brand: 'Lumio',
    reasonForSelling: 'Overstock from cafe renovation',
    imageUrls: ['https://picsum.photos/id/96/1200/900'],
  },
  {
    title: '[Seed] Mountain Bike Helmet',
    description: 'Lightweight helmet with adjustable fit.',
    price: 900,
    condition: ProductCondition.GOOD,
    quantity: 3,
    categorySlug: 'sports',
    sellerEmail: 'seller2@revibe.dev',
    isNegotiable: true,
    brand: 'Giro',
    yearOfPurchase: 2023,
    reasonForSelling: 'Stopped cycling',
    imageUrls: ['https://picsum.photos/id/217/1200/900'],
  },
  {
    title: '[Seed] Yoga Mat Pro 6mm',
    description: 'Non-slip yoga mat, easy to roll and carry.',
    price: 500,
    condition: ProductCondition.LIKE_NEW,
    quantity: 8,
    categorySlug: 'sports',
    sellerEmail: 'seller2@revibe.dev',
    isNegotiable: false,
    brand: 'Manduka',
    reasonForSelling: 'Studio stock rotation',
    imageUrls: ['https://picsum.photos/id/433/1200/900'],
  },
  {
    title: '[Seed] Clean Code (Paperback)',
    description: 'Classic software engineering book, highlighted lightly.',
    price: 300,
    condition: ProductCondition.GOOD,
    quantity: 4,
    categorySlug: 'books',
    sellerEmail: 'seller1@revibe.dev',
    isNegotiable: true,
    brand: 'Prentice Hall',
    yearOfPurchase: 2022,
    reasonForSelling: 'Finished reading',
    imageUrls: ['https://picsum.photos/id/24/1200/900'],
  },
  {
    title: '[Seed] Data Structures Notes Set',
    description: 'University notes bundle for algorithms and data structures.',
    price: 200,
    condition: ProductCondition.FAIR,
    quantity: 6,
    categorySlug: 'books',
    sellerEmail: 'seller1@revibe.dev',
    isNegotiable: true,
    brand: 'Academic',
    reasonForSelling: 'Graduated',
    imageUrls: ['https://picsum.photos/id/28/1200/900'],
  },
  {
    title: '[Seed] Vintage Vinyl Record Collection',
    description: 'Set of 10 classic vinyl records in protective sleeves.',
    price: 3200,
    condition: ProductCondition.GOOD,
    quantity: 1,
    categorySlug: 'collectibles',
    sellerEmail: 'seller3@revibe.dev',
    isNegotiable: true,
    brand: 'Mixed',
    reasonForSelling: 'Downsizing collection',
    imageUrls: ['https://picsum.photos/id/39/1200/900'],
  },
  {
    title: '[Seed] Analog Film Camera',
    description: 'Fully functional analog camera with strap.',
    price: 4500,
    condition: ProductCondition.GOOD,
    quantity: 2,
    categorySlug: 'collectibles',
    sellerEmail: 'seller3@revibe.dev',
    isNegotiable: true,
    brand: 'Canon',
    model: 'AE-1',
    yearOfPurchase: 2021,
    reasonForSelling: 'Switching to digital only',
    imageUrls: ['https://picsum.photos/id/250/1200/900'],
  },
];

function configureCloudinary(): boolean {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;
  const enabledByEnv = process.env.SEED_USE_CLOUDINARY !== 'false';

  if (!enabledByEnv || !cloudName || !apiKey || !apiSecret) {
    return false;
  }

  cloudinary.config({
    cloud_name: cloudName,
    api_key: apiKey,
    api_secret: apiSecret,
  });

  return true;
}

async function uploadOrUseSourceUrl(
  sourceUrl: string,
  folder: string,
  useCloudinary: boolean,
): Promise<UploadedImageInfo> {
  if (!useCloudinary) {
    return { url: sourceUrl };
  }

  try {
    const result = await cloudinary.uploader.upload(sourceUrl, {
      folder,
      resource_type: 'image',
      overwrite: false,
      unique_filename: true,
    });

    return {
      url: result.secure_url,
      publicId: result.public_id,
      width: result.width,
      height: result.height,
      format: result.format,
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.warn(
      `Cloudinary upload failed for ${sourceUrl}. Using source URL directly. Error: ${message}`,
    );
    return { url: sourceUrl };
  }
}

async function seedUsersAndGetMap(
  passwordHash: string,
): Promise<Map<string, User>> {
  const userRepository = dataSource.getRepository(User);
  const usersByEmail = new Map<string, User>();

  for (const userSeed of seedUsers) {
    let user = await userRepository.findOne({
      where: { email: userSeed.email },
    });

    if (!user) {
      user = userRepository.create({
        email: userSeed.email,
        name: userSeed.name,
        role: userSeed.role,
        phone: userSeed.phone,
        avatarUrl: userSeed.avatarUrl,
        address: userSeed.address,
        provider: AuthProvider.EMAIL,
        password: passwordHash,
      });
    } else {
      user.name = userSeed.name;
      user.role = userSeed.role;
      user.phone = userSeed.phone;
      user.avatarUrl = userSeed.avatarUrl;
      user.address = userSeed.address;
      user.provider = AuthProvider.EMAIL;
      user.password = passwordHash;
    }
    // Seeded addresses can't receive mail, and these are the demo-login
    // accounts, so they start verified instead of showing the reminder
    user.emailVerifiedAt ??= new Date();

    const saved = await userRepository.save(user);
    usersByEmail.set(saved.email, saved);
  }

  return usersByEmail;
}

async function seedCategoriesAndGetMap(): Promise<Map<string, Category>> {
  const categoryRepository = dataSource.getRepository(Category);
  const categoriesBySlug = new Map<string, Category>();

  for (const categorySeed of seedCategories) {
    let category = await categoryRepository.findOne({
      where: { slug: categorySeed.slug },
    });

    if (!category) {
      category = categoryRepository.create(categorySeed);
    } else {
      category.name = categorySeed.name;
      category.description = categorySeed.description;
    }

    const saved = await categoryRepository.save(category);
    categoriesBySlug.set(saved.slug, saved);
  }

  return categoriesBySlug;
}

async function seedProductsWithImages(
  usersByEmail: Map<string, User>,
  categoriesBySlug: Map<string, Category>,
  useCloudinary: boolean,
): Promise<void> {
  const productRepository = dataSource.getRepository(Product);
  const imageRepository = dataSource.getRepository(Image);

  for (const productSeed of seedProducts) {
    const seller = usersByEmail.get(productSeed.sellerEmail);
    const category = categoriesBySlug.get(productSeed.categorySlug);

    if (!seller) {
      throw new Error(`Missing seller for email: ${productSeed.sellerEmail}`);
    }
    if (!category) {
      throw new Error(`Missing category for slug: ${productSeed.categorySlug}`);
    }

    let product = await productRepository.findOne({
      where: {
        title: productSeed.title,
        sellerId: seller.id,
      },
    });

    if (!product) {
      product = productRepository.create({
        title: productSeed.title,
        description: productSeed.description,
        price: productSeed.price,
        condition: productSeed.condition,
        status: ProductStatus.ACTIVE,
        quantity: productSeed.quantity,
        sellerId: seller.id,
        categoryId: category.id,
        isNegotiable: productSeed.isNegotiable,
        isAvailable: true,
        brand: productSeed.brand,
        model: productSeed.model,
        yearOfPurchase: productSeed.yearOfPurchase,
        reasonForSelling: productSeed.reasonForSelling,
        attributes: {
          seeded: true,
          seededAt: new Date().toISOString(),
        },
      });
    } else {
      product.description = productSeed.description;
      product.price = productSeed.price;
      product.condition = productSeed.condition;
      product.status = ProductStatus.ACTIVE;
      product.quantity = productSeed.quantity;
      product.categoryId = category.id;
      product.isNegotiable = productSeed.isNegotiable;
      product.isAvailable = true;
      product.brand = productSeed.brand;
      product.model = productSeed.model || product.model;
      product.yearOfPurchase =
        productSeed.yearOfPurchase || product.yearOfPurchase;
      product.reasonForSelling = productSeed.reasonForSelling;
      product.attributes = {
        ...(product.attributes || {}),
        seeded: true,
        seededAt: new Date().toISOString(),
      };
    }

    const savedProduct = await productRepository.save(product);

    await imageRepository.delete({ productId: savedProduct.id });

    const imagesToSave: Image[] = [];
    for (let index = 0; index < productSeed.imageUrls.length; index += 1) {
      const sourceUrl = productSeed.imageUrls[index];
      const uploaded = await uploadOrUseSourceUrl(
        sourceUrl,
        `products/${savedProduct.id}/seed`,
        useCloudinary,
      );

      imagesToSave.push(
        imageRepository.create({
          url: uploaded.url,
          publicId: uploaded.publicId,
          alt: `${savedProduct.title} image ${index + 1}`,
          isMain: index === 0,
          order: index,
          width: uploaded.width,
          height: uploaded.height,
          format: uploaded.format,
          type: ImageType.PRODUCT,
          entityId: savedProduct.id,
          entityType: 'product',
          productId: savedProduct.id,
        }),
      );
    }

    if (imagesToSave.length) {
      await imageRepository.save(imagesToSave);
    }
  }
}

async function runSeed() {
  // Checked before connecting: see seed-guard.ts
  const { password, databaseHost } = assertSafeToSeed(process.env);
  const useCloudinary = configureCloudinary();
  const passwordHash = await bcrypt.hash(password, 10);

  await dataSource.initialize();

  try {
    console.log(`Starting dev seed against ${databaseHost}...`);
    console.log(`Cloudinary upload enabled: ${useCloudinary ? 'yes' : 'no'}`);

    const usersByEmail = await seedUsersAndGetMap(passwordHash);
    const categoriesBySlug = await seedCategoriesAndGetMap();
    await seedProductsWithImages(usersByEmail, categoriesBySlug, useCloudinary);

    console.log('Seed completed successfully.');
    console.log('Demo accounts (password is shared):');
    for (const user of seedUsers) {
      console.log(`- ${user.email} (${user.role})`);
    }
    console.log('Shared password: the SEED_PASSWORD you set for this run');
  } finally {
    await dataSource.destroy();
  }
}

runSeed().catch((error) => {
  console.error('Seed failed:', error);
  process.exit(1);
});
