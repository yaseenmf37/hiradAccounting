import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { issueInvoiceInTransaction } from "@/lib/issue-invoice-transaction";

type RouteContext = {
  params: Promise<{ invoiceId: string }>;
};

function serializeInvoice(invoice: {
  id: string;
  invoiceNumber: string;
  type: string;
  status: string;
  issuedAt: Date | null;
  total: bigint;
}) {
  return { ...invoice, total: invoice.total.toString() };
}

function logStep(stage: string, data?: Record<string, unknown>) {
  if (process.env.NODE_ENV === "production") return;
  console.log(`[ISSUE_INVOICE][${stage}]`, JSON.stringify(data ?? {}));
}

function logError(stage: string, error: unknown, context?: Record<string, unknown>) {
  const err = error as Error & { code?: string; meta?: Record<string, unknown> };
  if (process.env.NODE_ENV === "production") {
    console.error(`[ISSUE_INVOICE][${stage}][ERROR]`, JSON.stringify({
      name: err?.name ?? "Unknown",
      code: err?.code ?? undefined,
    }));
    return;
  }
  console.error(`[ISSUE_INVOICE][${stage}][ERROR]`, JSON.stringify({
    ...context,
    name: err?.name ?? "Unknown",
    message: err?.message ?? String(error),
    code: err?.code ?? undefined,
    meta: err?.meta ?? undefined,
    stack: err?.stack ?? undefined,
  }));
}

export async function POST(_request: NextRequest, context: RouteContext) {
  const requestId = crypto.randomUUID().slice(0, 8);
  let businessId: string | null = null;
  let invoiceId: string | null = null;

  try {
    logStep("START", { requestId });
    const user = await getCurrentUser();
    if (!user) {
      logStep("AUTH_FAILED", { requestId, reason: "no_user" });
      return NextResponse.json(
        { message: "لطفاً وارد حساب کاربری شوید." },
        { status: 401 }
      );
    }
    const business = user.business;
    if (user.role !== "BUSINESS_OWNER" || !business?.isActive) {
      logStep("AUTH_FAILED", { requestId, reason: "not_owner_or_inactive", role: user.role, businessActive: business?.isActive });
      return NextResponse.json(
        { message: "دسترسی به این بخش مجاز نیست." },
        { status: 403 }
      );
    }

    businessId = business.id;
    const invoiceIdParam = (await context.params).invoiceId;
    if (!invoiceIdParam) {
      logStep("INVALID_PARAMS", { requestId, reason: "missing_invoice_id" });
      return NextResponse.json({ message: "شناسه فاکتور نامعتبر است." }, { status: 400 });
    }
    invoiceId = invoiceIdParam;
    logStep("AUTH_OK", { requestId, businessId, invoiceId });

    logStep("TRANSACTION_START", { requestId, businessId, invoiceId });
    const result = await prisma.$transaction(
      async (tx) => {
        logStep("ISSUE_TRANSACTION_START", { requestId, businessId, invoiceId });
        const issueResult = await issueInvoiceInTransaction(tx, business.id, invoiceId!, requestId);
        logStep("ISSUE_TRANSACTION_OK", { requestId, businessId, invoiceId });
        return issueResult;
      },
      {
        maxWait: 15000,
        timeout: 60000,
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      }
    );
    logStep("TRANSACTION_COMMIT_OK", { requestId, businessId, invoiceId, result: !!result });

    return NextResponse.json({
      message: "فاکتور با موفقیت صادر شد.",
      invoice: result ? serializeInvoice(result) : null,
    });
  } catch (error) {
    logError("CATCH", error, { requestId, businessId, invoiceId });

    if (error instanceof Error) {
      const knownErrors: Record<string, { message: string; status: number }> = {
        INVOICE_NOT_FOUND: { message: "فاکتور پیدا نشد.", status: 404 },
        INVOICE_NOT_DRAFT: { message: "این فاکتور قبلاً صادر یا لغو شده است.", status: 409 },
        INVOICE_EMPTY: { message: "فاکتور هیچ کالایی ندارد.", status: 400 },
        INVOICE_ITEM_PRICE_REQUIRED: {
          message: "برای صدور فاکتور، قیمت واحد همه کالاها باید بیشتر از صفر باشد.",
          status: 400,
        },
        PRODUCT_NOT_FOUND: { message: "یک یا چند کالا دیگر معتبر یا فعال نیستند.", status: 400 },
        INSUFFICIENT_STOCK: {
          message: "موجودی یک یا چند کالا برای صدور فاکتور کافی نیست.",
          status: 409,
        },
        PAYMENTS_NOT_EQUAL: {
          message: "مجموع روش‌های پرداخت باید دقیقاً با مبلغ فاکتور برابر باشد.",
          status: 400,
        },
        CUSTOMER_ACCOUNT_REQUIRED_FOR_DEBT: {
          message: "برای ثبت بدهی یا چک تسویه‌نشده، مشتری دارای حساب را انتخاب کنید.",
          status: 400,
        },
        INVOICE_ALREADY_ISSUED: {
          message: "این فاکتور هم‌زمان توسط درخواست دیگری صادر شده است.",
          status: 409,
        },
        INVALID_QUANTITY: { message: "مقدار یکی از اقلام فاکتور معتبر نیست.", status: 400 },
        INVALID_PURCHASE_TOTAL: {
          message: "مبلغ کل اقلام فاکتور خرید معتبر نیست.",
          status: 400,
        },
        INVALID_PURCHASE_DISCOUNT: {
          message: "تخفیف فاکتور خرید نمی‌تواند از مبلغ اقلام بیشتر باشد.",
          status: 400,
        },
        INVALID_ACQUISITION_COST: {
          message: "بهای تمام‌شده خرید نمی‌تواند منفی باشد.",
          status: 400,
        },
        INVALID_ALLOCATION: {
          message: "تقسیم هزینه بین اقلام فاکتور امکان‌پذیر نیست.",
          status: 400,
        },
        INVENTORY_VALUE_OVERFLOW: {
          message: "ارزش موجودی از محدوده مجاز سامانه بیشتر است.",
          status: 400,
        },
        STOCK_CONFLICT: {
          message: "موجودی هم‌زمان تغییر کرده است. دوباره تلاش کنید.",
          status: 409,
        },
      };
      const known = knownErrors[error.message];
      if (known) {
        logStep("DOMAIN_ERROR_MAPPED", { requestId, error: error.message, status: known.status });
        return NextResponse.json({ message: known.message }, { status: known.status });
      }
    }

    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      logStep("PRISMA_ERROR", { requestId, code: error.code, message: error.message });
      if (error.code === "P2034") {
        return NextResponse.json(
          { message: "موجودی هم‌زمان تغییر کرده است. دوباره تلاش کنید." },
          { status: 409 }
        );
      }
      if (error.code === "P40001") {
        return NextResponse.json(
          { message: "عملیات به‌هم‌ریختگی هم‌زمانی داشت. دوباره تلاش کنید." },
          { status: 409 }
        );
      }
      if (error.code === "P2028") {
        return NextResponse.json(
          { message: "تراکنش دیتابیس منقضی شد (timeout). دوباره تلاش کنید." },
          { status: 409 }
        );
      }
      if (error.code === "P2002") {
        return NextResponse.json(
          { message: "مورد تکراری یافت شد." },
          { status: 409 }
        );
      }
      if (error.code === "P2003") {
        return NextResponse.json(
          { message: "ارجاع نامعتبر به کسب‌وکار، کالا، مشتری یا پرداخت." },
          { status: 400 }
        );
      }
      if (error.code === "P2025") {
        return NextResponse.json(
          { message: "فاکتور یا کالای مرتبط پیدا نشد." },
          { status: 404 }
        );
      }
    }

    return NextResponse.json({ message: "خطا در صدور فاکتور." }, { status: 500 });
  }
}