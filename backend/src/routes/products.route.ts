import { Router, Request, Response } from 'express';
import { prisma } from '../config/prisma.js';
import { optionalToken, verifyToken, requireAdmin } from '../middlewares/auth.middleware.js';
import { getCache, setCache, invalidateCachePrefix } from '../utils/cache.js';
import { resolveExistingUploadUrl } from '../utils/uploads.js';

export const productsRouter = Router();

const hasFourProductImages = (imageUrl: unknown, detailImages: unknown): detailImages is string[] => {
  if (
    typeof imageUrl !== 'string' ||
    !imageUrl.trim() ||
    !Array.isArray(detailImages) ||
    detailImages.length !== 3 ||
    detailImages.some((url: unknown) => typeof url !== 'string' || !url.trim())
  ) {
    return false;
  }

  return new Set([imageUrl, ...detailImages].map((url) => url.trim())).size === 4;
};

// ================================================================
// GET /api/products
// Query: ?category=sofa&minPrice=0&maxPrice=50000000&page=1&limit=12
// ================================================================
productsRouter.get('/', async (req: Request, res: Response) => {
  try {
    const cacheKey = `products:list:${req.originalUrl}`;
    const cached = getCache<any>(cacheKey);
    if (cached) {
      return res.json(cached);
    }

    const { category, minPrice, maxPrice, page = '1', limit = '12', search, material, color } = req.query;

    const pageNum  = Math.max(1, parseInt(page as string, 10));
    const limitNum = Math.min(500, parseInt(limit as string, 10));
    const skip     = (pageNum - 1) * limitNum;

    const where: any = {
      deleted_at: null,
      status: true,
    };

    if (category) {
      where.categories = { slug: category as string };
    }

    if (search) {
      const q = String(search).trim();
      where.OR = [
        { name: { contains: q } },
        { brand: { contains: q } },
        { categories: { name: { contains: q } } },
        { product_variants: { some: { material: { contains: q } } } },
      ];
    }

    const variantFilter: any = {};
    if (minPrice || maxPrice) {
      variantFilter.price = {
        ...(minPrice ? { gte: parseFloat(minPrice as string) } : {}),
        ...(maxPrice ? { lte: parseFloat(maxPrice as string) } : {}),
      };
    }
    if (material) {
      variantFilter.material = { contains: String(material).trim() };
    }
    if (color) {
      variantFilter.color = { contains: String(color).trim() };
    }

    if (Object.keys(variantFilter).length > 0) {
      where.product_variants = {
        some: variantFilter,
      };
    }

    const [products, total] = await Promise.all([
      prisma.products.findMany({
        where,
        skip,
        take: limitNum,
        orderBy: { created_at: 'desc' },
        include: {
          categories: { select: { id: true, name: true, slug: true } },
          product_variants: {
            select: { id: true, price: true, compare_at_price: true, stock_quantity: true, color: true, material: true, dimensions: true },
            take: 1,
          },
          product_images: {
            orderBy: [{ is_thumbnail: 'desc' }, { sort_order: 'asc' }],
            select: { image_url: true, is_thumbnail: true },
          },
        },
      }),
      prisma.products.count({ where }),
    ]);

    const productIds = products.map((p) => p.id);
    const reviewStats = productIds.length > 0
      ? await prisma.reviews.groupBy({
          by: ['product_id'],
          where: {
            product_id: { in: productIds },
            status: true,
          },
          _avg: { rating: true },
          _count: { id: true },
        })
      : [];

    const reviewMap = new Map<string, { rating: number; reviewCount: number }>();
    for (const stat of reviewStats) {
      const count = Number(stat._count.id || 0);
      const avg = count > 0 && stat._avg.rating !== null
        ? Number(Number(stat._avg.rating).toFixed(1))
        : 5.0;
      reviewMap.set(stat.product_id.toString(), { rating: avg, reviewCount: count });
    }

    const data = products.map((p) => {
      const rawThumb = p.product_images.find((img) => img.is_thumbnail)?.image_url ?? p.product_images[0]?.image_url ?? null;
      const allImages = p.product_images
        .map((img) => resolveExistingUploadUrl(img.image_url))
        .filter((u): u is string => Boolean(u));
      const thumbnailImg = resolveExistingUploadUrl(rawThumb) ?? allImages[0] ?? null;
      const revStat = reviewMap.get(p.id.toString());
      const reviewCount = revStat?.reviewCount ?? 0;
      const rating = reviewCount > 0 ? revStat!.rating : 5.0;

      return {
        id:          Number(p.id),
        name:        p.name,
        slug:        p.slug,
        brand:       p.brand,
        category:    p.categories.slug,
        categoryLabel: p.categories.name,
        price:       p.product_variants[0] ? Number(p.product_variants[0].price) : 0,
        comparePrice: p.product_variants[0]?.compare_at_price ? Number(p.product_variants[0].compare_at_price) : null,
        stock:       p.product_variants[0]?.stock_quantity ?? 0,
        material:    p.product_variants[0]?.material ?? '',
        color:       p.product_variants[0]?.color ?? '',
        thumbnail:   thumbnailImg,
        images:      allImages,
        warranty:    p.brand || '24 tháng',
        dimensions:  p.product_variants[0]?.dimensions || 'Kích thước tiêu chuẩn',
        shortDescription: p.short_description,
        rating,
        reviewCount,
      };
    });

    const payload = {
      success: true,
      data,
      pagination: { page: pageNum, limit: limitNum, total, totalPages: Math.ceil(total / limitNum) },
    };
    setCache(cacheKey, payload, 45);
    return res.json(payload);
  } catch (error: any) {
    console.error('Loi lay san pham:', error);
    return res.status(500).json({ success: false, message: 'Loi may chu.', error: error.message });
  }
});

// ================================================================
// GET /api/products/:slug
// ================================================================
productsRouter.get('/:slug', async (req: Request, res: Response) => {
  try {
    const { slug } = req.params;
    const cacheKey = `products:slug:${slug}`;
    const cached = getCache<any>(cacheKey);
    if (cached) {
      // Tăng lượt xem bất đồng bộ (không block response)
      prisma.products.update({
        where: { id: BigInt(cached.data.id) },
        data: { view_count: { increment: 1 } },
      }).catch(() => {});
      return res.json(cached);
    }

    const product = await prisma.products.findFirst({
      where: { slug, deleted_at: null },
      include: {
        categories: true,
        product_variants: true,
        product_images: { orderBy: { sort_order: 'asc' } },
      },
    });

    if (!product) {
      return res.status(404).json({ success: false, message: 'Khong tim thay san pham.' });
    }

    // Tăng lượt xem bất đồng bộ (không chờ thêm 1 round-trip mạng tới Supabase)
    prisma.products.update({
      where: { id: product.id },
      data: { view_count: { increment: 1 } },
    }).catch(() => {});

    const reviewAgg = await prisma.reviews.aggregate({
      where: { product_id: product.id, status: true },
      _avg: { rating: true },
      _count: { id: true },
    });
    const reviewCount = Number(reviewAgg._count.id || 0);
    const rating = reviewCount > 0 && reviewAgg._avg.rating !== null
      ? Number(Number(reviewAgg._avg.rating).toFixed(1))
      : 5.0;

    const payload = {
      success: true,
      data: {
        id:               Number(product.id),
        name:             product.name,
        slug:             product.slug,
        brand:            product.brand,
        warranty:         product.brand || '24 tháng',
        dimensions:       product.product_variants[0]?.dimensions || 'Kích thước tiêu chuẩn',
        content:          product.content,
        shortDescription: product.short_description,
        stock:            product.product_variants[0]?.stock_quantity ?? 0,
        rating,
        reviewCount,
        category:         { id: product.categories.id, name: product.categories.name, slug: product.categories.slug },
        variants: product.product_variants.map((v) => ({
          id:           Number(v.id),
          sku:          v.sku,
          color:        v.color,
          material:     v.material,
          price:        Number(v.price),
          comparePrice: v.compare_at_price ? Number(v.compare_at_price) : null,
          stock:        v.stock_quantity,
          dimensions:   v.dimensions,
        })),
        images: product.product_images
          .map((img) => ({
            id:          Number(img.id),
            url:         resolveExistingUploadUrl(img.image_url),
            isThumbnail: img.is_thumbnail,
          }))
          .filter((img): img is { id: number; url: string; isThumbnail: boolean } => Boolean(img.url)),
      },
    };
    setCache(cacheKey, payload, 45);
    return res.json(payload);
  } catch (error: any) {
    console.error('Loi lay chi tiet san pham:', error);
    return res.status(500).json({ success: false, message: 'Loi may chu.', error: error.message });
  }
});

// ================================================================
// POST /api/products  (Admin – them san pham moi)
// ================================================================
productsRouter.post('/', verifyToken, requireAdmin, async (req: Request, res: Response) => {
  try {
    const { name, slug, categoryId, shortDescription, content, brand, warranty, price, comparePrice, stock, color, material, dimensions, imageUrl, detailImages } = req.body;

    if (!name || !slug || !categoryId || !price) {
      return res.status(400).json({ success: false, message: 'Vui long dien day du ten, slug, danh muc va gia.' });
    }
    if (!hasFourProductImages(imageUrl, detailImages)) {
      return res.status(400).json({ success: false, message: 'Mỗi sản phẩm cần đúng 4 ảnh khác nhau: 1 ảnh chính và 3 ảnh chi tiết.' });
    }

    // Check slug unique
    const existing = await prisma.products.findFirst({ where: { slug } });
    if (existing) {
      return res.status(409).json({ success: false, message: 'Slug nay da ton tai.' });
    }

    const allImagesToCreate: { image_url: string; is_thumbnail: boolean; sort_order: number }[] = [];
    if (imageUrl) {
      allImagesToCreate.push({ image_url: imageUrl, is_thumbnail: true, sort_order: 0 });
    }
    if (Array.isArray(detailImages)) {
      detailImages.forEach((url: string, idx: number) => {
        if (url && url !== imageUrl && !allImagesToCreate.some((img) => img.image_url === url)) {
          allImagesToCreate.push({ image_url: url, is_thumbnail: false, sort_order: idx + 1 });
        }
      });
    }

    const product = await prisma.products.create({
      data: {
        name,
        slug,
        category_id: parseInt(categoryId),
        short_description: shortDescription || null,
        content: content || null,
        brand: (warranty !== undefined && warranty.trim() !== '') ? warranty : (brand || '24 tháng'),
        status: true,
        product_variants: {
          create: {
            sku:             slug.toUpperCase().replace(/-/g, '_') + '_001',
            price:           parseFloat(price),
            compare_at_price: comparePrice ? parseFloat(comparePrice) : null,
            stock_quantity:  parseInt(stock) || 0,
            color:           color || null,
            material:        material || null,
            dimensions:      dimensions || null,
          },
        },
        product_images: allImagesToCreate.length > 0 ? { create: allImagesToCreate } : undefined,
      },
      include: { product_variants: true, product_images: true },
    });

    invalidateCachePrefix('products:');
    invalidateCachePrefix('categories:');

    return res.status(201).json({
      success: true,
      message: 'Them san pham thanh cong!',
      data: { id: Number(product.id), name: product.name, slug: product.slug },
    });
  } catch (error: any) {
    console.error('Loi them san pham:', error);
    return res.status(500).json({ success: false, message: 'Loi may chu.', error: error.message });
  }
});

// ================================================================
// PUT /api/products/:id  (Admin – sua san pham)
// ================================================================
productsRouter.put('/:id', verifyToken, requireAdmin, async (req: Request, res: Response) => {
  try {
    const id = BigInt(req.params.id);
    const { name, slug, categoryId, shortDescription, content, brand, warranty, status, price, comparePrice, stock, material, dimensions, imageUrl, detailImages } = req.body;

    const product = await prisma.products.findFirst({ where: { id } });
    if (!product) return res.status(404).json({ success: false, message: 'Khong tim thay san pham.' });
    if (imageUrl !== undefined || detailImages !== undefined) {
      if (!hasFourProductImages(imageUrl, detailImages)) {
        return res.status(400).json({ success: false, message: 'Mỗi sản phẩm cần đúng 4 ảnh khác nhau: 1 ảnh chính và 3 ảnh chi tiết.' });
      }
    }

    await prisma.products.update({
      where: { id },
      data: {
        ...(name        ? { name }                                     : {}),
        ...(slug        ? { slug }                                     : {}),
        ...(categoryId  ? { category_id: parseInt(categoryId) }        : {}),
        ...(shortDescription !== undefined ? { short_description: shortDescription } : {}),
        ...(content     !== undefined ? { content }                    : {}),
        ...(warranty    !== undefined ? { brand: (typeof warranty === 'string' && warranty.trim() !== '' ? warranty.trim() : '24 tháng') } : (brand !== undefined ? { brand } : {})),
        ...(status      !== undefined ? { status: Boolean(status) }    : {}),
        updated_at: new Date(),
      },
    });

    // Update variant price / comparePrice / stock / dimensions / material if provided
    if (price !== undefined || comparePrice !== undefined || stock !== undefined || dimensions !== undefined || material !== undefined) {
      const variant = await prisma.product_variants.findFirst({ where: { product_id: id } });
      if (variant) {
        const variantUpdateData: any = {};
        if (price !== undefined && price !== '' && !isNaN(parseFloat(price)) && parseFloat(price) > 0) {
          variantUpdateData.price = parseFloat(price);
        }
        if (comparePrice !== undefined) {
          variantUpdateData.compare_at_price = (comparePrice && parseFloat(comparePrice) > 0) ? parseFloat(comparePrice) : null;
        }
        if (stock !== undefined && stock !== '' && !isNaN(parseInt(stock))) {
          variantUpdateData.stock_quantity = Math.max(0, parseInt(stock));
        }
        if (dimensions !== undefined) {
          variantUpdateData.dimensions = dimensions || null;
        }
        if (material !== undefined) {
          variantUpdateData.material = material || null;
        }

        if (Object.keys(variantUpdateData).length > 0) {
          await prisma.product_variants.update({
            where: { id: variant.id },
            data: variantUpdateData,
          });
        }
      } else {
        await prisma.product_variants.create({
          data: {
            product_id: id,
            sku: (product.slug || 'SKU').toUpperCase().replace(/-/g, '_') + '_001',
            price: (price && parseFloat(price) > 0) ? parseFloat(price) : 0,
            compare_at_price: (comparePrice && parseFloat(comparePrice) > 0) ? parseFloat(comparePrice) : null,
            stock_quantity: stock !== undefined ? Math.max(0, parseInt(stock)) : 0,
            dimensions: dimensions || null,
            material: material || null,
          },
        });
      }
    }

    if (imageUrl) {
      const existingImg = await prisma.product_images.findFirst({ where: { product_id: id, is_thumbnail: true } });
      if (existingImg) {
        await prisma.product_images.update({
          where: { id: existingImg.id },
          data: { image_url: imageUrl },
        });
      } else {
        await prisma.product_images.create({
          data: { product_id: id, image_url: imageUrl, is_thumbnail: true, sort_order: 0 },
        });
      }
    }

    if (Array.isArray(detailImages)) {
      await prisma.product_images.deleteMany({
        where: { product_id: id, is_thumbnail: false },
      });
      for (let i = 0; i < detailImages.length; i++) {
        const dUrl = detailImages[i];
        if (dUrl && dUrl !== imageUrl) {
          await prisma.product_images.create({
            data: { product_id: id, image_url: dUrl, is_thumbnail: false, sort_order: i + 1 },
          });
        }
      }
    }

    invalidateCachePrefix('products:');
    invalidateCachePrefix('categories:');

    return res.json({ success: true, message: 'Cap nhat san pham thanh cong!' });
  } catch (error: any) {
    console.error('Loi sua san pham:', error);
    return res.status(500).json({ success: false, message: 'Loi may chu.', error: error.message });
  }
});

// ================================================================
// DELETE /api/products/:id  (Admin – xoa mem)
// ================================================================
productsRouter.delete('/:id', verifyToken, requireAdmin, async (req: Request, res: Response) => {
  try {
    const id = BigInt(req.params.id);
    const product = await prisma.products.findFirst({ where: { id, deleted_at: null } });
    if (!product) return res.status(404).json({ success: false, message: 'Khong tim thay san pham.' });

    const productItemFilter = {
      OR: [
        { product_id: id },
        { product_variants: { product_id: id } },
      ],
    };

    // 1. Chặn xóa nếu đang có đơn hàng chờ xử lý / đang giao
    const activeOrderCount = await prisma.order_items.count({
      where: {
        ...productItemFilter,
        orders: { order_status: { in: ['pending', 'confirmed', 'shipping'] } },
      },
    });
    if (activeOrderCount > 0) {
      return res.status(400).json({
        success: false,
        message: `Không thể xóa "${product.name}" vì đang có đơn hàng chờ xử lý hoặc đang giao chứa sản phẩm này.`,
      });
    }

    // 2. Chặn xóa nếu sản phẩm đã từng được khách đặt mua (không tính đơn đã hủy)
    const purchasedOrderCount = await prisma.order_items.count({
      where: {
        ...productItemFilter,
        orders: {
          OR: [
            { order_status: null },
            { order_status: { not: 'cancelled' } },
          ],
        },
      },
    });
    if (purchasedOrderCount > 0) {
      return res.status(400).json({
        success: false,
        message: `Không thể xóa "${product.name}" vì sản phẩm đã được khách hàng đặt mua. Vui lòng chuyển sang trạng thái "Nháp" (ẩn) thay vì xóa.`,
      });
    }

    // 3. Chặn xóa nếu sản phẩm đã phát sinh phiếu nhập kho
    const importItemCount = await prisma.import_slip_items.count({
      where: productItemFilter,
    });
    if (importItemCount > 0) {
      return res.status(400).json({
        success: false,
        message: `Không thể xóa "${product.name}" vì đã phát sinh lịch sử nhập kho. Vui lòng chuyển sang trạng thái "Nháp" (ẩn) để bảo toàn chứng từ kho.`,
      });
    }

    await prisma.products.update({
      where: { id },
      data: { deleted_at: new Date(), status: false },
    });

    invalidateCachePrefix('products:');
    invalidateCachePrefix('categories:');

    return res.json({ success: true, message: 'Xoa san pham thanh cong!' });
  } catch (error: any) {
    console.error('Loi xoa san pham:', error);
    return res.status(500).json({ success: false, message: 'Loi may chu.', error: error.message });
  }
});

// ================================================================
// GET /api/products/categories/all
// ================================================================
productsRouter.get('/categories/all', async (_req: Request, res: Response) => {
  try {
    const cacheKey = 'categories:products_all';
    const cached = getCache<any[]>(cacheKey);
    if (cached) {
      return res.json({ success: true, data: cached });
    }
    const cats = await prisma.categories.findMany({
      where: { status: true },
      orderBy: { id: 'asc' },
      select: { id: true, name: true, slug: true, image_url: true },
    });
    setCache(cacheKey, cats, 60);
    return res.json({ success: true, data: cats });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: 'Loi may chu.', error: error.message });
  }
});
