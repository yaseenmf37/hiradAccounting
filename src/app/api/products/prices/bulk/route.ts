import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

const schema = z.object({
  productIds: z.array(z.string().min(1)).min(1).max(500),
  field: z.enum(["PURCHASE", "SALE"]),
  percent: z.string().regex(/^\d{1,3}(\.\d{1,2})?$/),
});

function logStep(stage: string, data?: Record<string, unknown>) {
  if (process.env.NODE_ENV === "production") return;
  console.log(`[BULK_PRICE][${stage}]`, JSON.stringify(data ?? {}));
}

function logError(stage: string, error: unknown) {
  const err = error as Error & { code?: string; meta?: Record<string, unknown> };
  if (process.env.NODE_ENV === "production") {
    console.error(`[BULK_PRICE][${stage}][ERROR]`, JSON.stringify({
      name: err?.name ?? "Unknown",
      code: err?.code ?? undefined,
    }));
    return;
  }
  console.error(`[BULK_PRICE][${stage}][ERROR]`, JSON.stringify({
    name: err?.name ?? "Unknown",
    message: err?.message ?? String(error),
    code: err?.code ?? undefined,
    meta: err?.meta ?? undefined,
    stack: err?.stack ?? undefined,
  }));
}

export async function PATCH(request: NextRequest) {
  const requestId = crypto.randomUUID().slice(0, 8);
  logStep("START", { requestId });

  try {
    logStep("AUTH_START");
    const user = await getCurrentUser();
    if (!user || user.role !== "BUSINESS_OWNER" || !user.business?.isActive) {
      logStep("AUTH_FAILED", { hasUser: !!user, role: user?.role, businessActive: user?.business?.isActive });
      return NextResponse.json({ message: "دسترسی غیرمجاز است." }, { status: 401 });
    }
    logStep("AUTH_OK", { userId: user.id, businessId: user.business.id });

    logStep("VALIDATION_START");
    const parsed = schema.safeParse(await request.json());
    if (!parsed.success) {
      logStep("VALIDATION_FAILED", { errors: parsed.error.flatten() });
      return NextResponse.json({ message: "اطلاعات افزایش قیمت معتبر نیست." }, { status: 400 });
    }
    const { productIds, field, percent } = parsed.data;
    const basisPointsDecimal = new Prisma.Decimal(percent).mul(100);
    const basisPoints = basisPointsDecimal.toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber();
    if (!Number.isInteger(basisPoints) || basisPoints <= 0 || basisPoints > 99999) {
      logStep("BASIS_POINTS_INVALID", { basisPoints, percent });
      return NextResponse.json({ message: "درصد افزایش باید بیشتر از صفر و حداکثر ۹۹۹٫۹۹ باشد." }, { status: 400 });
    }
    logStep("VALIDATION_OK", { productCount: productIds.length, field, percent, basisPoints });

    logStep("TRANSACTION_START");
    const result = await prisma.$transaction(async (tx) => {
      logStep("BUSINESS_LOOKUP_START", { businessId: user.business!.id });
      const business = await tx.business.findUnique({
        where: { id: user.business!.id },
        select: { id: true },
      });
      if (!business) {
        logStep("BUSINESS_NOT_FOUND", { businessId: user.business!.id });
        throw new Error("BUSINESS_NOT_FOUND");
      }
      logStep("BUSINESS_OK", { businessId: business.id });

      logStep("PRODUCT_LOOKUP_START", { productIds: [...new Set(productIds)] });
      const products = await tx.product.findMany({
        where: { id: { in: [...new Set(productIds)] }, businessId: user.business!.id, isActive: true },
        select: { id: true, name: true, purchasePrice: true, salePrice: true },
      });
      if (products.length !== new Set(productIds).size) {
        logStep("PRODUCT_NOT_FOUND", { requested: productIds.length, found: products.length });
        throw new Error("PRODUCT_NOT_FOUND");
      }
      logStep("PRODUCT_LOOKUP_OK", { count: products.length });

      const updated = [];
      const historyRecords = [];
      for (const product of products) {
        logStep("PRICE_UPDATE_START", { productId: product.id, field });
        const oldPrice = field === "PURCHASE" ? product.purchasePrice : product.salePrice;
        const newPrice = (oldPrice * BigInt(10000 + basisPoints) + 5000n) / 10000n;
        if (newPrice > 9_223_372_036_854_775_807n) {
          logStep("PRICE_OVERFLOW", { productId: product.id, oldPrice: oldPrice.toString(), newPrice: newPrice.toString() });
          throw new Error("PRICE_OVERFLOW");
        }
        const changed = await tx.product.updateMany({
          where: {
            id: product.id,
            businessId: user.business!.id,
            ...(field === "PURCHASE" ? { purchasePrice: oldPrice } : { salePrice: oldPrice }),
          },
          data: field === "PURCHASE" ? { purchasePrice: newPrice } : { salePrice: newPrice },
        });
        if (changed.count !== 1) {
          logStep("PRICE_CONFLICT", { productId: product.id, changedCount: changed.count });
          throw new Error("PRICE_CONFLICT");
        }
        logStep("PRICE_UPDATE_OK", { productId: product.id, oldPrice: oldPrice.toString(), newPrice: newPrice.toString() });

        historyRecords.push({
          businessId: user.business!.id,
          productId: product.id,
          field,
          oldPrice,
          newPrice,
          increaseBasisPoints: basisPoints,
        });

        updated.push({
          id: product.id,
          name: product.name,
          oldPrice: oldPrice.toString(),
          newPrice: newPrice.toString(),
        });
      }

      logStep("HISTORY_CREATE_START", { count: historyRecords.length });
      await tx.productPriceHistory.createMany({
        data: historyRecords,
        skipDuplicates: false,
      });
      logStep("HISTORY_CREATE_OK", { count: historyRecords.length });

      logStep("TRANSACTION_COMMIT", { updatedCount: updated.length });
      return updated;
    }, {
      maxWait: 10000,
      timeout: 30000,
    });

    logStep("SUCCESS", { requestId, count: result.length });
    return NextResponse.json({ products: result });
  } catch (error) {
    logError("CATCH", error);
    if (error instanceof Error && error.message === "PRODUCT_NOT_FOUND") {
      return NextResponse.json({ message: "یک یا چند کالا پیدا نشد یا فعال نیست." }, { status: 404 });
    }
    if (error instanceof Error && error.message === "PRICE_CONFLICT") {
      return NextResponse.json({ message: "قیمت کالا هم‌زمان تغییر کرده است؛ فهرست را تازه‌سازی کنید." }, { status: 409 });
    }
    if (error instanceof Error && error.message === "PRICE_OVERFLOW") {
      return NextResponse.json({ message: "قیمت جدید از محدوده مجاز سامانه بیشتر می‌شود." }, { status: 400 });
    }
    if (error instanceof Error && error.message === "BUSINESS_NOT_FOUND") {
      return NextResponse.json({ message: "کسب‌وکار یافت نشد." }, { status: 404 });
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P40001") {
        return NextResponse.json({ message: "عملیات به‌هم‌ریختگی هم‌زمانی داشت. دوباره تلاش کنید." }, { status: 409 });
      }
      if (error.code === "P2034") {
        return NextResponse.json({ message: "قیمت کالا هم‌زمان تغییر کرده است؛ فهرست را تازه‌سازی کنید." }, { status: 409 });
      }
      if (error.code === "P2002") {
        return NextResponse.json({ message: "تاریخچه قیمت تکراری است." }, { status: 409 });
      }
      if (error.code === "P2003") {
        return NextResponse.json({ message: "ارجاع نامعتبر به کسب‌وکار یا کالا." }, { status: 400 });
      }
    }
    return NextResponse.json({ message: "افزایش گروهی قیمت انجام نشد." }, { status: 500 });
  }
}