import { NextRequest, NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { currencyInputToRial, MAX_CURRENCY_RIAL } from "@/lib/currency";
import { calculatePercentageDiscount } from "@/lib/invoice-financials";
import {
  getCursorPage,
  parseCursorPageParams,
} from "@/lib/cursor-pagination";
import { issueInvoiceInTransaction } from "@/lib/issue-invoice-transaction";

function normalizeAmountInput(value: unknown) {
  if (value === null || value === undefined || value === "") return "0";
  if (typeof value !== "string") return value;
  return value
    .replace(/[۰-۹]/g, (digit) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)))
    .replace(/[٠-٩]/g, (digit) => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)))
    .replace(/[٫،]/g, ".")
    .replace(/[\s,٬]/g, "");
}

const amountSchema = z.preprocess(normalizeAmountInput, z.string().regex(/^\d{1,18}(\.\d)?$/));
const paymentSchema = z.preprocess((value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const payment = value as Record<string, unknown>;
  return {
    ...payment,
    amount: normalizeAmountInput(payment.amount),
    description: payment.description || null,
    checkNumber: payment.checkNumber || null,
    checkIssuedAt: payment.checkIssuedAt || null,
    checkDueAt: payment.checkDueAt || null,
    payableTo: payment.payableTo || null,
    destinationDetails: payment.destinationDetails || null,
  };
}, z.object({
  method: z.enum(["CASH", "CHECK", "CARD_TO_CARD", "POS", "LEDGER"]),
  amount: amountSchema,
  description: z.string().trim().max(1000).nullable().optional(),
  checkNumber: z.string().trim().max(100).nullable().optional(),
  checkIssuedAt: z.string().date().nullable().optional(),
  checkDueAt: z.string().date().nullable().optional(),
  payableTo: z.string().trim().max(150).nullable().optional(),
  destinationDetails: z.string().trim().max(300).nullable().optional(),
}));

const invoiceSchema = z.object({
  type: z.enum(["PURCHASE", "SALE"]),
  issueImmediately: z.boolean().optional().default(false),
  invoiceDate: z.string().date().optional(),
  contactId: z.string().nullable().optional(),
  contactSnapshot: z.object({
    name: z.string().trim().min(2).max(150),
    phone: z.string().trim().max(30).nullable().optional(),
    address: z.string().trim().max(1000).nullable().optional(),
  }).nullable().optional(),
  description: z.string().trim().max(1000).nullable().optional(),
  reference: z.string().trim().max(150).nullable().optional(),
  referenceNumber: z.string().trim().max(100).nullable().optional(),
  extraCosts: amountSchema.default("0"),
  discount: amountSchema.default("0"),
  discountPercent: z.string().regex(/^\d{1,3}(\.\d{1,2})?$/).nullable().optional(),
  payments: z.array(paymentSchema).max(5).default([]),
  items: z.array(
    z.object({
      productId: z.string().min(1),
      quantity: z.string().regex(/^\d{1,12}(\.\d{1,3})?$/),
      unitPrice: amountSchema,
    })
  ).min(1).max(100),
});
const expectedPaymentMethods = ["CASH", "CHECK", "CARD_TO_CARD", "POS"] as const;

function authorize(user: Awaited<ReturnType<typeof getCurrentUser>>) {
  if (!user) {
    return {
      error: NextResponse.json(
        { message: "لطفاً وارد حساب کاربری شوید." },
        { status: 401 }
      ),
    };
  }

  if (user.role !== "BUSINESS_OWNER" || !user.business?.isActive) {
    return {
      error: NextResponse.json(
        { message: "دسترسی به این بخش مجاز نیست." },
        { status: 403 }
      ),
    };
  }

  return { businessId: user.business.id };
}


type InvoiceBalanceAggregates = {
  paidCreditedAmount: bigint;
  creditedDiscountAmount: bigint;
  returnsAmount: bigint;
  pendingCheckAmount: bigint;
  creditAppliedAmount: bigint;
};

const emptyBalanceAggregates: InvoiceBalanceAggregates = {
  paidCreditedAmount: 0n,
  creditedDiscountAmount: 0n,
  returnsAmount: 0n,
  pendingCheckAmount: 0n,
  creditAppliedAmount: 0n,
};

function toAggregateBigInt(value: unknown): bigint {
  return value == null ? 0n : BigInt(String(value));
}

async function fetchInvoiceBalanceAggregates(
  businessId: string,
  invoiceIds: string[]
): Promise<Map<string, InvoiceBalanceAggregates>> {
  const aggregates = new Map<string, InvoiceBalanceAggregates>();
  if (invoiceIds.length === 0) return aggregates;
  for (const invoiceId of invoiceIds) {
    aggregates.set(invoiceId, { ...emptyBalanceAggregates });
  }

  const [paymentRows, returnRows, creditRows] = await Promise.all([
    prisma.$queryRaw<{
      invoiceId: string;
      paidCreditedAmount: unknown;
      creditedDiscountAmount: unknown;
      pendingCheckAmount: unknown;
    }[]>`
      SELECT
        p."invoiceId" AS "invoiceId",
        COALESCE(SUM(p."amount") FILTER (
          WHERE p."status" = 'CONFIRMED'
            AND p."method" <> 'LEDGER'
            AND (p."method" <> 'CHECK' OR p."checkClearedAt" IS NOT NULL)
        ), 0) AS "paidCreditedAmount",
        COALESCE(SUM(p."discountAmount") FILTER (
          WHERE p."status" = 'CONFIRMED'
            AND p."method" <> 'LEDGER'
            AND (p."method" <> 'CHECK' OR p."checkClearedAt" IS NOT NULL)
        ), 0) AS "creditedDiscountAmount",
        COALESCE(SUM(p."amount") FILTER (
          WHERE p."status" = 'CONFIRMED'
            AND p."method" = 'CHECK'
            AND p."checkClearedAt" IS NULL
        ), 0) AS "pendingCheckAmount"
      FROM "Payment" p
      WHERE p."businessId" = ${businessId}
        AND p."invoiceId" IN (${Prisma.join(invoiceIds)})
      GROUP BY p."invoiceId"
    `,
    prisma.$queryRaw<{ invoiceId: string; returnsAmount: unknown }[]>`
      SELECT "invoiceId", SUM(amount) AS "returnsAmount"
      FROM (
        SELECT "invoiceId", "total" AS amount
        FROM "SalesReturn"
        WHERE "businessId" = ${businessId}
          AND "invoiceId" IN (${Prisma.join(invoiceIds)})
        UNION ALL
        SELECT "invoiceId", "total" AS amount
        FROM "PurchaseReturn"
        WHERE "businessId" = ${businessId}
          AND "invoiceId" IN (${Prisma.join(invoiceIds)})
      ) return_rows
      GROUP BY "invoiceId"
    `,
    prisma.$queryRaw<{ invoiceId: string; creditAppliedAmount: unknown }[]>`
      SELECT "invoiceId", SUM("amount") AS "creditAppliedAmount"
      FROM "CustomerCreditApplication"
      WHERE "businessId" = ${businessId}
        AND "status" = 'ACTIVE'
        AND "invoiceId" IN (${Prisma.join(invoiceIds)})
      GROUP BY "invoiceId"
    `,
  ]);

  for (const row of paymentRows) {
    aggregates.set(row.invoiceId, {
      paidCreditedAmount: toAggregateBigInt(row.paidCreditedAmount),
      creditedDiscountAmount: toAggregateBigInt(row.creditedDiscountAmount),
      returnsAmount: 0n,
      pendingCheckAmount: toAggregateBigInt(row.pendingCheckAmount),
      creditAppliedAmount: 0n,
    });
  }
  for (const row of returnRows) {
    const current = aggregates.get(row.invoiceId) ?? { ...emptyBalanceAggregates };
    current.returnsAmount = toAggregateBigInt(row.returnsAmount);
    aggregates.set(row.invoiceId, current);
  }
  for (const row of creditRows) {
    const current = aggregates.get(row.invoiceId) ?? { ...emptyBalanceAggregates };
    current.creditAppliedAmount = toAggregateBigInt(row.creditAppliedAmount);
    aggregates.set(row.invoiceId, current);
  }

  return aggregates;
}

function serializeInvoice(invoice: {
  id: string;
  invoiceNumber: string;
  type: string;
  status: string;
  subtotal: bigint;
  extraCosts: bigint;
  discount: bigint;
  discountPercent: Prisma.Decimal | null;
  reference: string | null;
  referenceNumber: string | null;
  total: bigint;
  description: string | null;
  issuedAt: Date | null;
  createdAt: Date;
  contact: { id: string; name: string } | null;
  contactNameSnapshot?: string | null;
  contactPhoneSnapshot?: string | null;
  contactAddressSnapshot?: string | null;
  items: {
    id: string;
    productId: string;
    quantity: Prisma.Decimal;
    unitPrice: bigint;
    total: bigint;
    costOfGoodsSold: bigint;
    product: { name: string; unit: string };
  }[];
}, aggregates?: InvoiceBalanceAggregates) {
  const netAmount = aggregates
    ? invoice.total - aggregates.returnsAmount
    : null;
  const balanceDue = aggregates && netAmount !== null
    ? netAmount -
      aggregates.paidCreditedAmount -
      aggregates.creditedDiscountAmount -
      aggregates.creditAppliedAmount
    : null;
  return {
    ...invoice,
    subtotal: invoice.subtotal.toString(),
    extraCosts: invoice.extraCosts.toString(),
    discount: invoice.discount.toString(),
    discountPercent: invoice.discountPercent?.toString() ?? null,
    total: invoice.total.toString(),
    ...(aggregates && netAmount !== null
      ? {
          paidCreditedAmount: aggregates.paidCreditedAmount.toString(),
          creditedDiscountAmount: aggregates.creditedDiscountAmount.toString(),
          creditAppliedAmount: aggregates.creditAppliedAmount.toString(),
          returnsAmount: aggregates.returnsAmount.toString(),
          netAmount: netAmount.toString(),
          balanceDue: (balanceDue! > 0n ? balanceDue! : 0n).toString(),
          pendingCheckAmount: aggregates.pendingCheckAmount.toString(),
        }
      : {}),
    items: invoice.items.map((item) => ({
      ...item,
      quantity: item.quantity.toString(),
      unitPrice: item.unitPrice.toString(),
      total: item.total.toString(),
      costOfGoodsSold: item.costOfGoodsSold.toString(),
    })),
  };
}

function logStep(stage: string, data?: Record<string, unknown>) {
  if (process.env.NODE_ENV === "production") return;
  console.log(`[CREATE_INVOICE][${stage}]`, JSON.stringify(data ?? {}));
}

function logError(stage: string, error: unknown, context?: Record<string, unknown>) {
  const err = error as Error & { code?: string; meta?: Record<string, unknown> };
  if (process.env.NODE_ENV === "production") {
    console.error(`[CREATE_INVOICE][${stage}][ERROR]`, JSON.stringify({
      name: err?.name ?? "Unknown",
      code: err?.code ?? undefined,
    }));
    return;
  }
  console.error(`[CREATE_INVOICE][${stage}][ERROR]`, JSON.stringify({
    ...context,
    name: err?.name ?? "Unknown",
    message: err?.message ?? String(error),
    code: err?.code ?? undefined,
    meta: err?.meta ?? undefined,
    stack: err?.stack ?? undefined,
  }));
}

function safeLogStock(stage: string, productId: string, expected: Prisma.Decimal, actual: Prisma.Decimal) {
  if (process.env.NODE_ENV === "production") return;
  console.log(`[CREATE_INVOICE][${stage}]`, JSON.stringify({
    productId,
    expectedStock: expected.toString(),
    actualStock: actual.toString(),
  }));
}


// دریافت فهرست فاکتورها
export async function GET(request: NextRequest) {
  try {
    const user = await getCurrentUser();
    const auth = authorize(user);

    if ("error" in auth) return auth.error;

    const params = request.nextUrl.searchParams;
    const type = params.get("type");
    const status = params.get("status");
    const settlement = params.get("settlement") ?? "all";
    const search = params.get("search")?.trim();
    const startDate = params.get("startDate");
    const endDate = params.get("endDate");
    const pagination = parseCursorPageParams(params);

    if (!pagination) {
      return NextResponse.json(
        { message: "محدوده صفحه‌بندی معتبر نیست." },
        { status: 400 }
      );
    }
    const isValidDate = (value: string | null) => {
      if (!value) return true;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const date = new Date(`${value}T00:00:00.000Z`);
      return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
    };
    if (
      !isValidDate(startDate) ||
      !isValidDate(endDate) ||
      (startDate && endDate && startDate > endDate) ||
      !["all", "settled", "outstanding"].includes(settlement)
    ) {
      return NextResponse.json(
        { message: "بازه تاریخی فاکتور معتبر نیست." },
        { status: 400 },
      );
    }

    const where: Prisma.InvoiceWhereInput = {
        businessId: auth.businessId,
        ...(type === "PURCHASE" || type === "SALE" ? { type } : {}),
        ...(status === "DRAFT" || status === "ISSUED" || status === "CANCELLED"
          ? { status }
          : {}),
        ...(search
          ? {
              OR: [
                { invoiceNumber: { contains: search, mode: "insensitive" } },
                { reference: { contains: search, mode: "insensitive" } },
                { referenceNumber: { contains: search, mode: "insensitive" } },
                { contact: { name: { contains: search, mode: "insensitive" } } },
                { contactNameSnapshot: { contains: search, mode: "insensitive" } },
              ],
            }
          : {}),
        ...(startDate || endDate
          ? {
              invoiceDate: {
                ...(startDate
                  ? { gte: new Date(`${startDate}T00:00:00.000Z`) }
                  : {}),
                ...(endDate
                  ? {
                      lt: new Date(
                        new Date(`${endDate}T00:00:00.000Z`).getTime() +
                          24 * 60 * 60 * 1000,
                      ),
                    }
                  : {}),
              },
            }
          : {}),
      };

    if (settlement !== "all") {
      const filters: Prisma.Sql[] = [Prisma.sql`i."businessId" = ${auth.businessId}`];
      if (type === "PURCHASE" || type === "SALE") {
        filters.push(Prisma.sql`i."type" = ${type}::"InvoiceType"`);
      }
      if (settlement !== "all") {
        filters.push(Prisma.sql`i."status" = 'ISSUED'::"InvoiceStatus"`);
      } else if (status === "DRAFT" || status === "ISSUED" || status === "CANCELLED") {
        filters.push(Prisma.sql`i."status" = ${status}::"InvoiceStatus"`);
      }
      if (search) {
        const searchPattern = `%${search}%`;
        filters.push(Prisma.sql`(
          i."invoiceNumber" ILIKE ${searchPattern}
          OR COALESCE(c."name", i."contactNameSnapshot", '') ILIKE ${searchPattern}
          OR COALESCE(i."reference", '') ILIKE ${searchPattern}
          OR COALESCE(i."referenceNumber", '') ILIKE ${searchPattern}
        )`);
      }
      if (startDate) {
        filters.push(Prisma.sql`i."invoiceDate" >= ${new Date(`${startDate}T00:00:00.000Z`)}`);
      }
      if (endDate) {
        filters.push(Prisma.sql`i."invoiceDate" < ${new Date(
          new Date(`${endDate}T00:00:00.000Z`).getTime() + 86400000,
        )}`);
      }
      const invoiceFilter = Prisma.join(filters, " AND ");
      const dueFilter = settlement === "settled"
        ? Prisma.sql`balance."amount" <= 0`
        : Prisma.sql`balance."amount" > 0`;
      const cursorFilter = pagination.cursor
        ? Prisma.sql`(i."invoiceDate", i."id") < (
            SELECT cursor_invoice."invoiceDate", cursor_invoice."id"
            FROM "Invoice" cursor_invoice
            WHERE cursor_invoice."id" = ${pagination.cursor}
              AND cursor_invoice."businessId" = ${auth.businessId}
          )`
        : Prisma.sql`TRUE`;
      const balanceCtes = Prisma.sql`
        WITH paid AS (
          SELECT
            p."invoiceId",
            SUM(p."amount" + p."discountAmount") FILTER (
              WHERE p."status" = 'CONFIRMED'
                AND p."method" <> 'LEDGER'
                AND (p."method" <> 'CHECK' OR p."checkClearedAt" IS NOT NULL)
            ) AS amount
          FROM "Payment" p
          WHERE p."businessId" = ${auth.businessId}
            AND p."invoiceId" IS NOT NULL
          GROUP BY p."invoiceId"
        ),
        returns AS (
          SELECT "invoiceId", SUM(amount) AS amount
          FROM (
            SELECT "invoiceId", "total" AS amount
            FROM "SalesReturn"
            WHERE "businessId" = ${auth.businessId}
            UNION ALL
            SELECT "invoiceId", "total" AS amount
            FROM "PurchaseReturn"
            WHERE "businessId" = ${auth.businessId}
          ) return_rows
          GROUP BY "invoiceId"
        ),
        credit_applications AS (
          SELECT "invoiceId", SUM("amount") AS amount
          FROM "CustomerCreditApplication"
          WHERE "businessId" = ${auth.businessId}
            AND "status" = 'ACTIVE'
          GROUP BY "invoiceId"
        ),
        invoice_balances AS (
          SELECT
            i."id",
            i."invoiceDate",
            i."total" - COALESCE(paid.amount, 0) - COALESCE(returns.amount, 0)
              - COALESCE(credit_applications.amount, 0) AS amount
          FROM "Invoice" i
          LEFT JOIN paid ON paid."invoiceId" = i."id"
          LEFT JOIN returns ON returns."invoiceId" = i."id"
          LEFT JOIN credit_applications ON credit_applications."invoiceId" = i."id"
          LEFT JOIN "Contact" c ON c."id" = i."contactId" AND c."businessId" = i."businessId"
          WHERE ${invoiceFilter}
        )
      `;
      const [filteredRows, countRows] = await prisma.$transaction([
        prisma.$queryRaw<{ id: string }[]>`
          ${balanceCtes}
          SELECT i."id"
          FROM invoice_balances balance
          JOIN "Invoice" i ON i."id" = balance."id"
          WHERE ${dueFilter}
            AND ${cursorFilter}
          ORDER BY balance."invoiceDate" DESC, balance."id" DESC
          LIMIT ${pagination.limit + 1}
        `,
        prisma.$queryRaw<{ total: bigint }[]>`
          ${balanceCtes}
          SELECT COUNT(*) AS total
          FROM invoice_balances balance
          WHERE ${dueFilter}
        `,
      ]);
      const hasMore = filteredRows.length > pagination.limit;
      const pageIds = filteredRows.slice(0, pagination.limit).map((row) => row.id);
      const pageRows = pageIds.length
        ? await prisma.invoice.findMany({
            where: { id: { in: pageIds }, businessId: auth.businessId },
            include: {
              contact: { select: { id: true, name: true } },
              items: { include: { product: { select: { name: true, unit: true } } } },
            },
          })
        : [];
      const invoicesById = new Map(pageRows.map((invoice) => [invoice.id, invoice]));
      const balanceAggregates = await fetchInvoiceBalanceAggregates(
        auth.businessId,
        pageIds
      );
      return NextResponse.json({
        invoices: pageIds.flatMap((id) => {
          const invoice = invoicesById.get(id);
          return invoice
            ? [serializeInvoice(invoice, balanceAggregates.get(id) ?? emptyBalanceAggregates)]
            : [];
        }),
        total: Number(countRows[0]?.total ?? 0n),
        nextCursor: hasMore ? pageIds.at(-1) ?? null : null,
      });
    }

    const [rows, total] = await prisma.$transaction([
      prisma.invoice.findMany({
        where,
        include: {
          contact: { select: { id: true, name: true } },
          items: {
            include: {
              product: { select: { name: true, unit: true } },
            },
          },
        },
        orderBy: [{ invoiceDate: "desc" }, { id: "desc" }],
        take: pagination.limit + 1,
        ...(pagination.cursor
          ? { cursor: { id: pagination.cursor }, skip: 1 }
          : {}),
      }),
      prisma.invoice.count({ where }),
    ]);
    const page = getCursorPage(rows, pagination.limit);
    const balanceAggregates = await fetchInvoiceBalanceAggregates(
      auth.businessId,
      page.items.map((invoice) => invoice.id)
    );

    return NextResponse.json({
      invoices: page.items.map((invoice) =>
        serializeInvoice(invoice, balanceAggregates.get(invoice.id) ?? emptyBalanceAggregates)
      ),
      total,
      nextCursor: page.nextCursor,
    });
  } catch (error) {
    console.error("Get invoices error:", error);

    return NextResponse.json(
      { message: "خطا در دریافت فاکتورها." },
      { status: 500 }
    );
  }
}
// ایجاد پیش‌نویس فاکتور
export async function POST(request: NextRequest) {
  let requestBusinessId: string | null = null;
  let idempotencyKey: string | null = null;
  let idempotencyRequestHash: string | null = null;
  const requestId = crypto.randomUUID().slice(0, 8);
  try {
    logStep("START", { requestId });
    const user = await getCurrentUser();
    const auth = authorize(user);

    if ("error" in auth) {
      logStep("AUTH_FAILED", { requestId, hasUser: !!user });
      return auth.error;
    }

    requestBusinessId = auth.businessId;
    logStep("AUTH_OK", { requestId, businessId: auth.businessId });

    const body = await request.json();
    const validation = invoiceSchema.safeParse(body);

    if (!validation.success) {
      logStep("VALIDATION_FAILED", { requestId, errors: validation.error.flatten() });
      return NextResponse.json(
        {
          message: "اطلاعات فاکتور معتبر نیست.",
          errors: validation.error.flatten().fieldErrors,
        },
        { status: 400 }
      );
    }
    logStep("VALIDATION_OK", { requestId });

    const data = validation.data;
    idempotencyKey = request.headers.get("Idempotency-Key")?.trim() || null;
    if (idempotencyKey && (idempotencyKey.length < 16 || idempotencyKey.length > 128)) {
      return NextResponse.json(
        { message: "کلید جلوگیری از ثبت تکراری معتبر نیست." },
        { status: 400 }
      );
    }
    if (idempotencyKey) {
      idempotencyRequestHash = createHash("sha256")
        .update(JSON.stringify(data))
        .digest("hex");
      const existing = await prisma.invoice.findUnique({
        where: {
          businessId_idempotencyKey: {
            businessId: auth.businessId,
            idempotencyKey,
          },
        },
        include: {
          contact: { select: { id: true, name: true } },
          items: { include: { product: { select: { name: true, unit: true } } } },
        },
      });
      if (existing) {
        if (existing.idempotencyRequestHash !== idempotencyRequestHash) {
          return NextResponse.json(
            { message: "این کلید ثبت قبلاً برای اطلاعات دیگری استفاده شده است." },
            { status: 409 }
          );
        }
        logStep("IDEMPOTENCY_RETURN_EXISTING", { requestId, invoiceId: existing.id });
        return NextResponse.json(
          {
            message: "این فاکتور قبلاً ثبت شده است.",
            invoice: serializeInvoice(existing),
          },
          { status: 200 }
        );
      }
    }
    if (
      data.payments.length < expectedPaymentMethods.length ||
      data.payments.length > expectedPaymentMethods.length + 1 ||
      new Set(data.payments.map((payment) => payment.method)).size !== data.payments.length ||
      !expectedPaymentMethods.every((method) => data.payments.some((payment) => payment.method === method))
    ) {
      return NextResponse.json({ message: "چهار روش پرداخت واقعی باید با مبلغ مشخص ارسال شوند و روش حساب دفتری اختیاری است." }, { status: 400 });
    }
    const businessId = auth.businessId;
    requestBusinessId = businessId;

    logStep("BUSINESS_LOOKUP_START", { requestId, businessId });
    const business = await prisma.business.findUnique({
      where: { id: businessId },
      select: { currencyUnit: true },
    });

    if (!business) {
      logStep("BUSINESS_NOT_FOUND", { requestId, businessId });
      return NextResponse.json(
        { message: "کسب‌وکار پیدا نشد." },
        { status: 404 }
      );
    }
    logStep("BUSINESS_OK", { requestId, businessId });

    const productIds = [...new Set(data.items.map((item) => item.productId))];

    logStep("PRODUCT_LOOKUP_START", { requestId, businessId, productCount: productIds.length });
    const products = await prisma.product.findMany({
      where: {
        id: { in: productIds },
        businessId,
        isActive: true,
      },
      select: { id: true },
    });

    if (products.length !== productIds.length) {
      logStep("PRODUCT_NOT_FOUND", { requestId, businessId, requested: productIds.length, found: products.length });
      return NextResponse.json(
        { message: "یک یا چند کالا معتبر نیستند یا متعلق به این کسب‌وکار نیستند." },
        { status: 400 }
      );
    }
    logStep("PRODUCT_LOOKUP_OK", { requestId, count: products.length });

    if (data.contactId) {
      logStep("CONTACT_LOOKUP_START", { requestId, contactId: data.contactId });
      const contact = await prisma.contact.findFirst({
        where: {
          id: data.contactId,
          businessId,
          isActive: true,
            ...(data.type === "SALE"
              ? { type: { in: ["CUSTOMER", "BOTH"] } }
              : { type: { in: ["SUPPLIER", "BOTH"] } }),
        },
        select: { id: true },
      });

      if (!contact) {
        logStep("CONTACT_NOT_FOUND", { requestId, contactId: data.contactId });
        return NextResponse.json(
          { message: "طرف حساب انتخاب‌شده معتبر نیست." },
          { status: 400 }
        );
      }
      logStep("CONTACT_OK", { requestId, contactId: data.contactId });
    }
    const extraCosts = currencyInputToRial(data.extraCosts, business.currencyUnit);
    const discountPercent = data.discountPercent === undefined || data.discountPercent === null
      ? null
      : new Prisma.Decimal(data.discountPercent);
    if (discountPercent && (discountPercent.lessThan(0) || discountPercent.greaterThan(100))) {
      return NextResponse.json({ message: "درصد تخفیف باید بین صفر تا صد باشد." }, { status: 400 });
    }

    const items = data.items.map((item) => {
      const quantity = new Prisma.Decimal(item.quantity);
      const unitPrice = currencyInputToRial(item.unitPrice, business.currencyUnit);

      const total = BigInt(
        quantity
          .mul(unitPrice.toString())
          .toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP)
          .toFixed(0)
      );
      if (total > MAX_CURRENCY_RIAL) {
        throw new Error("AMOUNT_OVERFLOW");
      }

      if (quantity.lessThanOrEqualTo(0)) {
        throw new Error("INVALID_QUANTITY");
      }

      return {
        productId: item.productId,
        quantity,
        unitPrice,
        total,
      };
    });
    if (data.type === "PURCHASE" && items.some((item) => item.unitPrice <= 0n)) {
      return NextResponse.json(
        { message: "قیمت واحد هر کالا در فاکتور خرید باید بیشتر از صفر باشد." },
        { status: 400 }
      );
    }

    const subtotal = items.reduce(
      (sum, item) => sum + item.total,
      BigInt(0)
    );
    if (subtotal > MAX_CURRENCY_RIAL || subtotal + extraCosts > MAX_CURRENCY_RIAL) {
      return NextResponse.json(
        { message: "مبلغ فاکتور از محدوده مجاز سامانه بیشتر است." },
        { status: 400 }
      );
    }

    const discountBase = subtotal;
    const discount = discountPercent
      ? calculatePercentageDiscount(discountBase, discountPercent.toString())
      : currencyInputToRial(data.discount, business.currencyUnit);

    if (discount > discountBase) {
      return NextResponse.json(
        { message: "تخفیف نمی‌تواند از مجموع مبلغ فاکتور بیشتر باشد." },
        { status: 400 }
      );
    }

    const total = subtotal + extraCosts - discount;
    const paymentTotal = data.payments.reduce(
      (sum, payment) => payment.method === "LEDGER"
        ? sum
        : sum + currencyInputToRial(payment.amount, business.currencyUnit),
      0n,
    );

    if (paymentTotal > total) {
      return NextResponse.json(
        { message: "مجموع پرداخت‌های واقعی نمی‌تواند از مبلغ فاکتور بیشتر باشد." },
        { status: 400 }
      );
    }
    const ledgerAmount = total - paymentTotal;
    const contactSnapshot = data.contactId
      ? await prisma.contact.findFirst({
          where: { id: data.contactId, businessId },
          select: { name: true, phone: true, address: true },
        })
      : data.contactSnapshot;

    const allocationBatchId = crypto.randomUUID();
    logStep("TRANSACTION_START", { requestId, businessId, type: data.type, issueImmediately: data.issueImmediately, itemCount: items.length, paymentCount: data.payments.length });

    const invoice = await prisma.$transaction(async (tx) => {
      logStep("SEQUENCE_START", { requestId, businessId });
      const sequence = await tx.$queryRaw<{ invoiceNumber: bigint }[]>`
        UPDATE "Business"
        SET "nextInvoiceNumber" = "nextInvoiceNumber" + 1
        WHERE "id" = ${businessId}
          AND "nextInvoiceNumber" < ${MAX_CURRENCY_RIAL}
        RETURNING "nextInvoiceNumber" - 1 AS "invoiceNumber"
      `;
      if (!sequence[0]) {
        logStep("SEQUENCE_OVERFLOW", { requestId, businessId });
        throw new Error("INVOICE_NUMBER_OVERFLOW");
      }
      const invoiceNumber = String(sequence[0].invoiceNumber);
      logStep("SEQUENCE_OK", { requestId, invoiceNumber });

      logStep("INVOICE_CREATE_START", { requestId, businessId, invoiceNumber });
      const created = await tx.invoice.create({
        data: {
        businessId,
        ...(idempotencyKey ? { idempotencyKey, idempotencyRequestHash } : {}),
        contactId: data.contactId || null,
        contactNameSnapshot: contactSnapshot?.name ?? null,
        contactPhoneSnapshot: contactSnapshot?.phone ?? null,
        contactAddressSnapshot: contactSnapshot?.address ?? null,
        paymentPlanRecorded: true,
        type: data.type,
        status: "DRAFT",
        invoiceNumber,
        invoiceDate: data.invoiceDate
          ? new Date(`${data.invoiceDate}T00:00:00.000Z`)
          : new Date(),
        subtotal,
        extraCosts,
        discount,
        discountPercent,
        reference: data.type === "SALE" ? data.reference || null : null,
        referenceNumber: data.type === "SALE" ? data.referenceNumber || null : null,
        total,
        description: data.description || null,
        items: {
          create: items,
        },
        payments: {
          create: data.payments.filter((payment) =>
            payment.method === "LEDGER"
              ? ledgerAmount > 0n
              : currencyInputToRial(payment.amount, business.currencyUnit) > 0n
          ).map((payment) => ({
            businessId,
            contactId: data.contactId || null,
            type: data.type === "SALE" ? "RECEIPT" : "PAYMENT",
            method: payment.method,
            amount: payment.method === "LEDGER"
              ? ledgerAmount
              : currencyInputToRial(payment.amount, business.currencyUnit),
            status: "PENDING",
            allocationBatchId,
            description: payment.description || null,
            trackingNumber: payment.checkNumber || null,
            checkNumber: payment.checkNumber || null,
            checkIssuedAt: payment.checkIssuedAt ? new Date(`${payment.checkIssuedAt}T00:00:00.000Z`) : null,
            checkDueAt: payment.checkDueAt ? new Date(`${payment.checkDueAt}T00:00:00.000Z`) : null,
            payableTo: payment.payableTo || null,
            destinationDetails: payment.destinationDetails || null,
          })),
        },
        },
        include: {
          contact: { select: { id: true, name: true } },
          items: {
            include: {
              product: { select: { name: true, unit: true } },
            },
          },
        },
      });
      logStep("INVOICE_CREATE_OK", { requestId, invoiceId: created.id, invoiceNumber });

      if (data.type === "PURCHASE" || data.issueImmediately) {
        logStep("ISSUE_START", { requestId, invoiceId: created.id, type: data.type });
        await issueInvoiceInTransaction(tx, businessId, created.id, requestId);
        logStep("ISSUE_OK", { requestId, invoiceId: created.id });
      }

      logStep("FINAL_FETCH_START", { requestId, invoiceId: created.id });
      return tx.invoice.findFirstOrThrow({
        where: { id: created.id, businessId },
        include: {
          contact: { select: { id: true, name: true } },
          items: { include: { product: { select: { name: true, unit: true } } } },
        },
      });
    }, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      maxWait: 10000,
      timeout: 20000,
    });

    logStep("TRANSACTION_COMMIT_OK", { requestId, invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber });
    return NextResponse.json(
      {
        message: data.type === "PURCHASE"
          ? "فاکتور خرید با موفقیت صادر شد."
          : data.issueImmediately
            ? "فاکتور فروش با موفقیت صادر شد."
            : "پیش‌نویس فاکتور با موفقیت ایجاد شد.",
        invoice: serializeInvoice(invoice),
      },
      { status: 201 }
    );
  } catch (error) {
    logError("CATCH", error, { requestId, businessId: requestBusinessId });

    // Domain errors from issue-invoice-transaction
    if (error instanceof Error) {
      const issuanceErrors: Record<string, { message: string; status: number }> = {
        INVOICE_NOT_FOUND: { message: "فاکتور پیدا نشد.", status: 404 },
        INVOICE_NOT_DRAFT: { message: "این فاکتور قبلاً صادر یا لغو شده است.", status: 409 },
        INVOICE_EMPTY: { message: "فاکتور هیچ کالایی ندارد.", status: 400 },
        INVOICE_ITEM_PRICE_REQUIRED: {
          message: "برای صدور فاکتور، قیمت واحد همه کالاها باید بیشتر از صفر باشد.",
          status: 400,
        },
        INVOICE_ALREADY_ISSUED: { message: "این فاکتور هم‌زمان توسط درخواست دیگری صادر شده است.", status: 409 },
        PRODUCT_NOT_FOUND: {
          message: "یک یا چند کالا دیگر معتبر یا فعال نیستند.",
          status: 400,
        },
        PAYMENTS_NOT_EQUAL: {
          message: "مجموع روش‌های پرداخت باید دقیقاً با مبلغ فاکتور برابر باشد.",
          status: 400,
        },
        CUSTOMER_ACCOUNT_REQUIRED_FOR_DEBT: {
          message: "برای ثبت بدهی یا چک تسویه‌نشده، مشتری دارای حساب را انتخاب کنید.",
          status: 400,
        },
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
      const known = issuanceErrors[error.message];
      if (known) {
        logStep("DOMAIN_ERROR_MAPPED", { requestId, error: error.message, status: known.status });
        return NextResponse.json({ message: known.message }, { status: known.status });
      }
    }

    // Idempotency race handling
    if (
      idempotencyKey &&
      requestBusinessId &&
      error instanceof Prisma.PrismaClientKnownRequestError &&
      (error.code === "P2002" || error.code === "P2034")
    ) {
      logStep("IDEMPOTENCY_RACE", { requestId, code: error.code, businessId: requestBusinessId });
      const existing = await prisma.invoice.findUnique({
        where: {
          businessId_idempotencyKey: {
            businessId: requestBusinessId,
            idempotencyKey,
          },
        },
        include: {
          contact: { select: { id: true, name: true } },
          items: { include: { product: { select: { name: true, unit: true } } } },
        },
      });
      if (existing && existing.idempotencyRequestHash === idempotencyRequestHash) {
        logStep("IDEMPOTENCY_RETURN_EXISTING_AFTER_RACE", { requestId, invoiceId: existing.id });
        return NextResponse.json(
          {
            message: "این فاکتور قبلاً ثبت شده است.",
            invoice: serializeInvoice(existing),
          },
          { status: 200 }
        );
      }
      if (existing) {
        return NextResponse.json(
          { message: "این کلید ثبت قبلاً برای اطلاعات دیگری استفاده شده است." },
          { status: 409 }
        );
      }
      if (error.code === "P2034") {
        return NextResponse.json(
          { message: "تداخل هم‌زمان رخ داد؛ همین عملیات را با همان کلید دوباره ارسال کنید." },
          { status: 503, headers: { "Retry-After": "2" } }
        );
      }
    }

    // Validation errors thrown during item processing
    if (error instanceof Error && error.message === "INVALID_QUANTITY") {
      return NextResponse.json(
        { message: "تعداد کالا باید بیشتر از صفر باشد." },
        { status: 400 }
      );
    }
    if (error instanceof Error && error.message === "INVALID_CURRENCY_AMOUNT") {
      return NextResponse.json(
        { message: "مبلغ واردشده با واحد پول کسب‌وکار سازگار نیست." },
        { status: 400 }
      );
    }
    if (error instanceof Error && error.message === "AMOUNT_OVERFLOW") {
      return NextResponse.json(
        { message: "مبلغ یکی از اقلام از محدوده مجاز سامانه بیشتر است." },
        { status: 400 }
      );
    }
    if (error instanceof Error && error.message === "INVOICE_NUMBER_OVERFLOW") {
      return NextResponse.json(
        { message: "ظرفیت شماره‌گذاری فاکتور کسب‌وکار به پایان رسیده است." },
        { status: 409 }
      );
    }
    if (error instanceof Error && error.message === "INVENTORY_VALUE_OVERFLOW") {
      return NextResponse.json(
        { message: "ارزش موجودی از محدوده مجاز سامانه بیشتر است." },
        { status: 400 }
      );
    }

    // Prisma error codes
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      logStep("PRISMA_ERROR", { requestId, code: error.code, message: error.message });
      if (error.code === "P40001") {
        return NextResponse.json(
          { message: "عملیات به‌هم‌ریختگی هم‌زمانی داشت. دوباره تلاش کنید." },
          { status: 409 }
        );
      }
      if (error.code === "P2034") {
        return NextResponse.json(
          { message: "تداخل هم‌زمان در شماره‌گذاری فاکتور یا موجودی رخ داد؛ دوباره تلاش کنید." },
          { status: 409 }
        );
      }
      if (error.code === "P2002") {
        return NextResponse.json(
          { message: "مورد تکراری یافت شد (شماره فاکتور یا کلید ایدئمپوتنسی)." },
          { status: 409 }
        );
      }
      if (error.code === "P2003") {
        return NextResponse.json(
          { message: "ارجاع نامعتبر به کسب‌وکار، کالا یا طرف حساب." },
          { status: 400 }
        );
      }
      if (error.code === "P2025") {
        return NextResponse.json(
          { message: "فاکتور ایجاد شده اما قابل بازیابی نیست." },
          { status: 409 }
        );
      }
      if (error.code === "P2028") {
        return NextResponse.json(
          { message: "تراکنش دیتابیس منقضی شد (timeout). دوباره تلاش کنید." },
          { status: 409 }
        );
      }
    }

    return NextResponse.json(
      { message: "خطا در ایجاد پیش‌نویس فاکتور." },
      { status: 500 }
    );
  }
}