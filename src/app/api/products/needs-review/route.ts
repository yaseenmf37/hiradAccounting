import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

const productSelect = {
  id: true,
  name: true,
  sku: true,
  barcode: true,
  unit: true,
  purchasePrice: true,
  salePrice: true,
  averageCost: true,
  inventoryValue: true,
  stock: true,
  minStock: true,
  isActive: true,
  categoryId: true,
  category: { select: { id: true, name: true } },
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ProductSelect;

type ProductRow = Prisma.ProductGetPayload<{ select: typeof productSelect }>;

function serializeProduct(product: ProductRow) {
  return {
    id: product.id,
    name: product.name,
    sku: product.sku,
    barcode: product.barcode,
    unit: product.unit,
    purchasePrice: product.purchasePrice.toString(),
    salePrice: product.salePrice.toString(),
    averageCost: product.averageCost.toString(),
    inventoryValue: product.inventoryValue.toString(),
    stock: product.stock.toString(),
    minStock: product.minStock.toString(),
    isActive: product.isActive,
    categoryId: product.categoryId,
    category: product.category,
    createdAt: product.createdAt.toISOString(),
    updatedAt: product.updatedAt.toISOString(),
  };
}

export async function GET(request: NextRequest) {
  void request.nextUrl.searchParams;
  try {
    const user = await getCurrentUser();

    if (!user) {
      return NextResponse.json(
        { message: "لطفاً وارد حساب کاربری شوید." },
        { status: 401 }
      );
    }

    if (user.role !== "BUSINESS_OWNER" || !user.business?.isActive) {
      return NextResponse.json(
        { message: "دسترسی به این بخش مجاز نیست." },
        { status: 403 }
      );
    }

    const businessId = user.business.id;

    const [candidateRows, backorderRows] = await Promise.all([
      prisma.$queryRaw<{ id: string }[]>`
        SELECT "id"
        FROM "Product"
        WHERE "businessId" = ${businessId}
          AND ("stock" <= "minStock" OR "stock" < 0)
      `,
      prisma.backorder.findMany({
        where: {
          businessId,
          cancelledAt: null,
          outstanding: { gt: 0 },
        },
        select: {
          id: true,
          productId: true,
          invoiceId: true,
          requested: true,
          fulfilled: true,
          outstanding: true,
          createdAt: true,
          invoice: { select: { invoiceNumber: true, type: true, status: true } },
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      }),
    ]);

    const candidateIds = new Set(candidateRows.map((row) => row.id));
    for (const backorder of backorderRows) candidateIds.add(backorder.productId);

    const products = candidateIds.size
      ? await prisma.product.findMany({
          where: { businessId, id: { in: [...candidateIds] } },
          select: productSelect,
        })
      : [];
    const productsById = new Map(products.map((product) => [product.id, product]));

    const lowStock = products
      .filter((product) => product.stock.lte(product.minStock))
      .sort((a, b) =>
        b.minStock.minus(b.stock).comparedTo(a.minStock.minus(a.stock))
      )
      .map((product) => ({
        product: serializeProduct(product),
        shortage: product.minStock.minus(product.stock).toString(),
        reason:
          product.stock.lte(0)
            ? "موجودی کمتر یا مساوی حداقل موجودی و موجودی غیرمثبت است."
            : "موجودی کمتر یا مساوی حداقل موجودی است.",
      }));

    const backordersByProduct = new Map<string, typeof backorderRows>();
    for (const backorder of backorderRows) {
      const group = backordersByProduct.get(backorder.productId) ?? [];
      group.push(backorder);
      backordersByProduct.set(backorder.productId, group);
    }

    const negativeOrBackorderedIds = new Set<string>();
    for (const product of products) {
      if (product.stock.lt(0)) negativeOrBackorderedIds.add(product.id);
    }
    for (const productId of backordersByProduct.keys()) {
      negativeOrBackorderedIds.add(productId);
    }

    const backorderGroups = [...negativeOrBackorderedIds].flatMap((productId) => {
      const product = productsById.get(productId);
      if (!product) return [];
      const records = backordersByProduct.get(productId) ?? [];
      const totalOutstanding = records.reduce(
        (sum, record) => sum.plus(record.outstanding),
        new Prisma.Decimal(0)
      );
      return [{
        product: serializeProduct(product),
        totalOutstanding: totalOutstanding.toString(),
        earliestCreatedAt: records[0]?.createdAt.toISOString() ?? null,
        reason: records.length
          ? "موجودی منفی و سفارش معوق ثبت‌شده برای فاکتور فروش وجود دارد."
          : "موجودی محصول منفی است ولی معوقه ثبت‌شده‌ای برای آن یافت نشد.",
        records: records.map((record) => ({
          id: record.id,
          requested: record.requested.toString(),
          fulfilled: record.fulfilled.toString(),
          outstanding: record.outstanding.toString(),
          createdAt: record.createdAt.toISOString(),
          invoiceId: record.invoiceId,
          invoiceNumber: record.invoice.invoiceNumber,
          invoiceStatus: record.invoice.status,
        })),
      }];
    });

    const activeNeedsReview = new Set<string>();
    for (const entry of lowStock) {
      if (entry.product.isActive) activeNeedsReview.add(entry.product.id);
    }
    for (const entry of backorderGroups) {
      if (entry.product.isActive) activeNeedsReview.add(entry.product.id);
    }

    return NextResponse.json({
      lowStock,
      backorderGroups,
      counts: {
        lowStockActive: lowStock.filter((entry) => entry.product.isActive).length,
        lowStockArchived: lowStock.filter((entry) => !entry.product.isActive).length,
        backorderActive: backorderGroups.filter((entry) => entry.product.isActive).length,
        backorderArchived: backorderGroups.filter((entry) => !entry.product.isActive).length,
        needsReviewActive: activeNeedsReview.size,
      },
    });
  } catch (error) {
    console.error("GET /api/products/needs-review:", error);
    return NextResponse.json(
      { message: "دریافت فهرست نیازمند بررسی موجودی انجام نشد." },
      { status: 500 }
    );
  }
}
