
import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  Prisma,
  PaymentMethod,
  PaymentStatus,
  PaymentType,
} from "@prisma/client";
import { getCurrentUser } from "@/lib/auth";
import { toRial } from "@/lib/currency";
import { prisma } from "@/lib/prisma";
import {
  allocatePaymentAcrossInvoices,
  calculateInvoiceBalance,
  groupPaymentRowsMatchOrder,
} from "@/lib/payment-allocation";
import { createCustomerCredit } from "@/lib/customer-credit";
import {
  getCursorPage,
  parseCursorPageParams,
} from "@/lib/cursor-pagination";

const paymentSchema = z.object({
  id: z.string().uuid().optional(),
  contactId: z.string().optional().nullable(),
  invoiceId: z.string().optional().nullable(),
  invoiceIds: z.array(z.string().min(1)).min(2).max(50).optional(),
  paymentGroupId: z.string().uuid().optional().nullable(),
  type: z.nativeEnum(PaymentType),
  method: z.nativeEnum(PaymentMethod),
  amount: z.number().int().positive().safe(),
  discountAmount: z.number().int().nonnegative().safe().optional(),
  trackingNumber: z.string().trim().max(100).optional().nullable(),
  checkNumber: z.string().trim().max(100).optional().nullable(),
  checkIssuedAt: z.string().date().optional().nullable(),
  checkDueAt: z.string().date().optional().nullable(),
  checkClearedAt: z.string().date().optional().nullable(),
  payableTo: z.string().trim().max(150).optional().nullable(),
  destinationDetails: z.string().trim().max(300).optional().nullable(),
  description: z.string().trim().max(1000).optional().nullable(),
  paidAt: z.string().datetime().optional(),
});

function deterministicGroupPaymentId(paymentGroupId: string, index: number) {
  const hash = createHash("sha256")
    .update(`${paymentGroupId}:${index}`)
    .digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function serializePayment(payment: {
  id: string;
  businessId: string;
  contactId: string | null;
  invoiceId: string | null;
  type: PaymentType;
  method: PaymentMethod;
  status: PaymentStatus;
  amount: bigint;
  discountAmount?: bigint;
  paymentGroupId?: string | null;
  paymentGroupOrder?: number | null;
  trackingNumber: string | null;
  checkNumber?: string | null;
  checkIssuedAt?: Date | null;
  checkDueAt?: Date | null;
  checkClearedAt?: Date | null;
  payableTo?: string | null;
  destinationDetails?: string | null;
  description: string | null;
  paidAt: Date;
  createdAt: Date;
  updatedAt: Date;
  cancelledAt: Date | null;
  cancelReason: string | null;
  contact?: { id: string; name: string } | null;
  invoice?: {
    id: string;
    invoiceNumber: string | null;
    type: string;
    status: string;
    total: bigint;
  } | null;
}) {
  return {
    ...payment,
    amount: payment.amount.toString(),
    discountAmount: (payment.discountAmount ?? 0n).toString(),
    paymentGroupId: payment.paymentGroupId ?? null,
    checkIssuedAt: payment.checkIssuedAt?.toISOString() ?? null,
    checkDueAt: payment.checkDueAt?.toISOString() ?? null,
    checkClearedAt: payment.checkClearedAt?.toISOString() ?? null,
    paidAt: payment.paidAt.toISOString(),
    createdAt: payment.createdAt.toISOString(),
    updatedAt: payment.updatedAt.toISOString(),
    cancelledAt: payment.cancelledAt?.toISOString() ?? null,
    invoice: payment.invoice
      ? {
          ...payment.invoice,
          total: payment.invoice.total.toString(),
        }
      : null,
  };
}

// GET /api/payments
export async function GET(request: NextRequest) {
  try {
    const user = await getCurrentUser();

    if (!user || user.role !== "BUSINESS_OWNER" || !user.business?.isActive) {
      return NextResponse.json(
        { error: "دسترسی غیرمجاز است." },
        { status: 401 },
      );
    }

    const searchParams = request.nextUrl.searchParams;
    const type = searchParams.get("type");
    const status = searchParams.get("status");
    const contactId = searchParams.get("contactId");
    const invoiceId = searchParams.get("invoiceId");
    const search = searchParams.get("search")?.trim();
    const pagination = parseCursorPageParams(searchParams);

    if (!pagination) {
      return NextResponse.json(
        { error: "محدوده صفحه‌بندی معتبر نیست." },
        { status: 400 },
      );
    }

    if (type && !Object.values(PaymentType).includes(type as PaymentType)) {
      return NextResponse.json(
        { error: "نوع تراکنش نامعتبر است." },
        { status: 400 },
      );
    }

    if (
      status &&
      !Object.values(PaymentStatus).includes(status as PaymentStatus)
    ) {
      return NextResponse.json(
        { error: "وضعیت تراکنش نامعتبر است." },
        { status: 400 },
      );
    }

    const where: Prisma.PaymentWhereInput = {
        businessId: user.business.id,
        method: { not: PaymentMethod.LEDGER },
        ...(type ? { type: type as PaymentType } : {}),
        ...(status ? { status: status as PaymentStatus } : {}),
        ...(contactId ? { contactId } : {}),
        ...(invoiceId ? { invoiceId } : {}),
        ...(search
          ? {
              OR: [
                { trackingNumber: { contains: search, mode: "insensitive" } },
                { description: { contains: search, mode: "insensitive" } },
                {
                  contact: {
                    name: { contains: search, mode: "insensitive" },
                  },
                },
                {
                  invoice: {
                    invoiceNumber: {
                      contains: search,
                      mode: "insensitive",
                    },
                  },
                },
              ],
            }
          : {}),
      };

    const [rows, standaloneTotal, groupedEntities, groupedPayments] = await prisma.$transaction([
      prisma.payment.findMany({
        where,
        include: {
          contact: { select: { id: true, name: true } },
          invoice: {
            select: {
              id: true,
              invoiceNumber: true,
              type: true,
              status: true,
              total: true,
              contactNameSnapshot: true,
            },
          },
        },
        orderBy: [{ paidAt: "desc" }, { id: "desc" }],
        take: pagination.limit + 1,
        ...(pagination.cursor
          ? { cursor: { id: pagination.cursor }, skip: 1 }
          : {}),
      }),
      prisma.payment.count({ where: { AND: [where, { paymentGroupId: null }] } }),
      prisma.payment.groupBy({
        by: ["paymentGroupId"],
        where: { AND: [where, { paymentGroupId: { not: null } }] },
        orderBy: { paymentGroupId: "asc" },
      }),
      prisma.payment.groupBy({
        by: ["type", "status", "method", "checkClearedAt"] as const,
        where,
        orderBy: [{ type: "asc" }, { status: "asc" }, { method: "asc" }],
        _sum: { amount: true, discountAmount: true },
        _count: { _all: true },
      }),
    ]);
    const page = getCursorPage(rows, pagination.limit);
    const total = standaloneTotal + groupedEntities.length;
    const stats = groupedPayments.reduce(
      (result, group) => {
        if (group.status !== PaymentStatus.CONFIRMED) return result;
        const count =
          typeof group._count === "object" && group._count
            ? group._count._all ?? 0
            : 0;
        result.confirmedCount += count;
        if (group.method === PaymentMethod.CHECK && group.checkClearedAt === null) {
          return result;
        }
        if (group.type === PaymentType.RECEIPT) {
          result.receipts += group._sum?.amount ?? 0n;
          result.discounts += group._sum?.discountAmount ?? 0n;
        } else {
          result.payments += group._sum?.amount ?? 0n;
        }
        return result;
      },
      { receipts: 0n, payments: 0n, discounts: 0n, confirmedCount: 0 },
    );
    const pageGroupIds = [
      ...new Set(
        page.items
          .map((payment) => payment.paymentGroupId)
          .filter((paymentGroupId): paymentGroupId is string => Boolean(paymentGroupId)),
      ),
    ];
    let matchingGroupRows: { id: string; paymentGroupId: string | null }[] = [];
    let allGroupRows: Awaited<ReturnType<typeof prisma.payment.findMany>> = [];
    if (pageGroupIds.length > 0) {
      [matchingGroupRows, allGroupRows] = await Promise.all([
        prisma.payment.findMany({
          where: {
            AND: [where, { paymentGroupId: { in: pageGroupIds } }],
          },
          select: { id: true, paymentGroupId: true },
          orderBy: [{ paidAt: "desc" }, { id: "desc" }],
        }),
        prisma.payment.findMany({
          where: {
            businessId: user.business.id,
            paymentGroupId: { in: pageGroupIds },
          },
          include: {
            contact: { select: { id: true, name: true } },
            invoice: {
              select: {
                id: true,
                invoiceNumber: true,
                type: true,
                status: true,
                total: true,
                contactNameSnapshot: true,
              },
            },
          },
          orderBy: [
            { paymentGroupOrder: "asc" },
            { createdAt: "asc" },
            { id: "asc" },
          ],
        }),
      ]);
    }
    const groupRepresentativeIds = new Map<string, string>();
    for (const payment of matchingGroupRows) {
      if (payment.paymentGroupId && !groupRepresentativeIds.has(payment.paymentGroupId)) {
        groupRepresentativeIds.set(payment.paymentGroupId, payment.id);
      }
    }
    const serializedGroupRows = new Map<string, ReturnType<typeof serializePayment>[]>();
    for (const payment of allGroupRows) {
      if (!payment.paymentGroupId) continue;
      const current = serializedGroupRows.get(payment.paymentGroupId) ?? [];
      current.push(serializePayment(payment));
      serializedGroupRows.set(payment.paymentGroupId, current);
    }

    return NextResponse.json({
      payments: page.items.map((payment) => {
        if (!payment.paymentGroupId) return serializePayment(payment);
        const groupRepresentativeId =
          groupRepresentativeIds.get(payment.paymentGroupId) ?? payment.id;
        return {
          ...serializePayment(payment),
          groupRepresentativeId,
          ...(payment.id === groupRepresentativeId
            ? {
                groupPayments:
                  serializedGroupRows.get(payment.paymentGroupId) ?? [],
              }
            : {}),
        };
      }),
      total,
      nextCursor: page.nextCursor,
      stats: {
        receipts: stats.receipts.toString(),
        payments: stats.payments.toString(),
        discounts: stats.discounts.toString(),
        confirmedCount: stats.confirmedCount,
      },
    });
  } catch (error) {
    console.error("GET /api/payments error:", error);
    return NextResponse.json(
      { error: "خطا در دریافت تراکنش‌ها." },
      { status: 500 },
    );
  }
}

// POST /api/payments
export async function POST(request: NextRequest) {
  try {
    const user = await getCurrentUser();

    if (!user || user.role !== "BUSINESS_OWNER" || !user.business?.isActive) {
      return NextResponse.json(
        { error: "دسترسی غیرمجاز است." },
        { status: 401 },
      );
    }

    const parsed = paymentSchema.safeParse(await request.json());

    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "اطلاعات واردشده معتبر نیست.",
          details: parsed.error.flatten(),
        },
        { status: 400 },
      );
    }

    const data = parsed.data;
    const isGroupPayment = Boolean(data.invoiceIds?.length);
    const idempotencyKey = request.headers.get("Idempotency-Key")?.trim();
    if (
      (idempotencyKey && (idempotencyKey.length < 16 || idempotencyKey.length > 128)) ||
      (idempotencyKey && !isGroupPayment && data.id !== idempotencyKey) ||
      (data.id && !idempotencyKey) ||
      (data.type === PaymentType.RECEIPT &&
        (data.invoiceId || isGroupPayment) &&
        !idempotencyKey)
    ) {
      return NextResponse.json(
        { error: "کلید تکرارناپذیری عملیات پرداخت معتبر نیست." },
        { status: 400 },
      );
    }
    if (data.method === PaymentMethod.LEDGER) {
      return NextResponse.json(
        { error: "ثبت حساب دفتری فقط از طریق برنامه پرداخت فاکتور امکان‌پذیر است." },
        { status: 400 },
      );
    }
    const paymentGroupId = data.paymentGroupId || null;
    if (isGroupPayment) {
      if (data.invoiceId) {
        return NextResponse.json(
          { error: "در پرداخت چندفاکتوری نباید فاکتور تکی ارسال شود." },
          { status: 400 },
        );
      }
      if (!paymentGroupId) {
        return NextResponse.json(
          { error: "شناسه پرداخت گروهی لازم است." },
          { status: 400 },
        );
      }
      if (data.id) {
        return NextResponse.json(
          { error: "در پرداخت گروهی فقط شناسه گروه ارسال می‌شود." },
          { status: 400 },
        );
      }
      if (idempotencyKey !== paymentGroupId) {
        return NextResponse.json(
          { error: "کلید تکرارناپذیری پرداخت گروهی معتبر نیست." },
          { status: 400 },
        );
      }
      if (new Set(data.invoiceIds).size !== data.invoiceIds!.length) {
        return NextResponse.json(
          { error: "فاکتور تکراری در فهرست پرداخت گروهی وجود دارد." },
          { status: 400 },
        );
      }
    } else if (paymentGroupId) {
      return NextResponse.json(
        { error: "شناسه پرداخت گروهی فقط در پرداخت چندفاکتوری مجاز است." },
        { status: 400 },
      );
    }
    if ((data.discountAmount ?? 0) > 0 && data.type !== PaymentType.RECEIPT) {
      return NextResponse.json(
        { error: "تخفیف پرداخت فقط هنگام دریافت از مشتری روی فاکتور فروش مجاز است." },
        { status: 400 },
      );
    }
    if (data.checkIssuedAt && data.checkDueAt && data.checkDueAt < data.checkIssuedAt) {
      return NextResponse.json(
        { error: "تاریخ سررسید چک نمی‌تواند قبل از تاریخ صدور باشد." },
        { status: 400 },
      );
    }
    if (
      data.checkClearedAt &&
      (data.method !== PaymentMethod.CHECK ||
        (data.checkIssuedAt && data.checkClearedAt < data.checkIssuedAt))
    ) {
      return NextResponse.json(
        { error: "تاریخ پاس‌شدن باید برای چک و پس از تاریخ صدور آن باشد." },
        { status: 400 },
      );
    }
    const businessId = user.business.id;

    const business = await prisma.business.findFirst({
      where: { id: businessId, isActive: true },
      select: { id: true, currencyUnit: true },
    });

    if (!business) {
      return NextResponse.json(
        { error: "کسب‌وکار فعال پیدا نشد." },
        { status: 404 },
      );
    }

    const amount = toRial(BigInt(data.amount), business.currencyUnit);
    const discountRial = toRial(
      BigInt(data.discountAmount ?? 0),
      business.currencyUnit,
    );

    if (amount <= BigInt(0)) {
      return NextResponse.json(
        { error: "مبلغ پرداخت نامعتبر است." },
        { status: 400 },
      );
    }

    const expectedPayment = {
      contactId: data.contactId || null,
      invoiceId: data.invoiceId || null,
      type: data.type,
      method: data.method,
      amount,
      discountAmount: discountRial,
      trackingNumber: data.trackingNumber || null,
      checkNumber: data.method === PaymentMethod.CHECK
        ? data.checkNumber || data.trackingNumber || null
        : null,
      checkIssuedAt: data.method === PaymentMethod.CHECK && data.checkIssuedAt
        ? new Date(`${data.checkIssuedAt}T00:00:00.000Z`).getTime()
        : null,
      checkDueAt: data.method === PaymentMethod.CHECK && data.checkDueAt
        ? new Date(`${data.checkDueAt}T00:00:00.000Z`).getTime()
        : null,
      checkClearedAt: data.method === PaymentMethod.CHECK && data.checkClearedAt
        ? new Date(`${data.checkClearedAt}T00:00:00.000Z`).getTime()
        : null,
      payableTo: data.method === PaymentMethod.CHECK ? data.payableTo || null : null,
      destinationDetails:
        data.method === PaymentMethod.CARD_TO_CARD || data.method === PaymentMethod.POS
          ? data.destinationDetails || null
          : null,
      description: data.description || null,
      paidAt: data.paidAt ? new Date(data.paidAt).getTime() : null,
    };
    const matchesRequest = (existing: {
      contactId: string | null;
      invoiceId: string | null;
      type: PaymentType;
      method: PaymentMethod;
      amount: bigint;
      discountAmount?: bigint;
      trackingNumber: string | null;
      checkNumber: string | null;
      checkIssuedAt: Date | null;
      checkDueAt: Date | null;
      checkClearedAt: Date | null;
      payableTo: string | null;
      destinationDetails: string | null;
      description: string | null;
      paidAt: Date;
    }, expectedContactId = expectedPayment.contactId) =>
      existing.contactId === expectedContactId &&
      existing.invoiceId === expectedPayment.invoiceId &&
      existing.type === expectedPayment.type &&
      existing.method === expectedPayment.method &&
      existing.amount === expectedPayment.amount &&
      (existing.discountAmount ?? 0n) === expectedPayment.discountAmount &&
      existing.trackingNumber === expectedPayment.trackingNumber &&
      existing.checkNumber === expectedPayment.checkNumber &&
      (existing.checkIssuedAt?.getTime() ?? null) === expectedPayment.checkIssuedAt &&
      (existing.checkDueAt?.getTime() ?? null) === expectedPayment.checkDueAt &&
      (existing.checkClearedAt?.getTime() ?? null) === expectedPayment.checkClearedAt &&
      existing.payableTo === expectedPayment.payableTo &&
      existing.destinationDetails === expectedPayment.destinationDetails &&
      existing.description === expectedPayment.description &&
      (expectedPayment.paidAt === null ||
        existing.paidAt.getTime() === expectedPayment.paidAt);
    const paymentInclude = {
      contact: { select: { id: true, name: true } },
      invoice: {
        select: {
          id: true,
          invoiceNumber: true,
          type: true,
          status: true,
          total: true,
        },
      },
    } as const;
    const findExistingPayment = () =>
      data.id
        ? prisma.payment.findFirst({
            where: { id: data.id, businessId },
            include: paymentInclude,
          })
        : Promise.resolve(null);

    try {
    const payment = await prisma.$transaction(async (tx) => {
      if (isGroupPayment && paymentGroupId) {
        const invoiceIds = data.invoiceIds!;
        const rowIds = invoiceIds.map((_, index) =>
          deterministicGroupPaymentId(paymentGroupId, index),
        );
        const matchesGroupRow = (existing: {
          contactId: string | null;
          type: PaymentType;
          method: PaymentMethod;
          amount: bigint;
          discountAmount?: bigint;
          trackingNumber: string | null;
          checkNumber: string | null;
          checkIssuedAt: Date | null;
          checkDueAt: Date | null;
          checkClearedAt: Date | null;
          payableTo: string | null;
          destinationDetails: string | null;
          description: string | null;
          paidAt: Date;
        }) =>
          (!data.contactId || existing.contactId === data.contactId) &&
          existing.type === expectedPayment.type &&
          existing.method === expectedPayment.method &&
          existing.trackingNumber === expectedPayment.trackingNumber &&
          existing.checkNumber === expectedPayment.checkNumber &&
          (existing.checkIssuedAt?.getTime() ?? null) === expectedPayment.checkIssuedAt &&
          (existing.checkDueAt?.getTime() ?? null) === expectedPayment.checkDueAt &&
          (existing.checkClearedAt?.getTime() ?? null) === expectedPayment.checkClearedAt &&
          existing.payableTo === expectedPayment.payableTo &&
          existing.destinationDetails === expectedPayment.destinationDetails &&
          existing.description === expectedPayment.description &&
          (expectedPayment.paidAt === null ||
            existing.paidAt.getTime() === expectedPayment.paidAt);

        const existingRows = await tx.payment.findMany({
          where: { id: { in: rowIds }, businessId },
          include: paymentInclude,
        });
        if (existingRows.length > 0) {
          const fingerprintMatches =
            existingRows.reduce((sum, row) => sum + row.amount, 0n) === amount &&
            existingRows.reduce((sum, row) => sum + (row.discountAmount ?? 0n), 0n) ===
              discountRial &&
            groupPaymentRowsMatchOrder(
              existingRows,
              paymentGroupId,
              rowIds,
              invoiceIds,
            ) &&
            existingRows.every(matchesGroupRow);
          if (!fingerprintMatches) {
            throw new Error("IDEMPOTENCY_CONFLICT");
          }
          return { __group: true as const, payments: existingRows };
        }

        const groupInvoices = await tx.invoice.findMany({
          where: { id: { in: invoiceIds }, businessId },
          include: {
            salesReturns: { select: { total: true } },
            purchaseReturns: { select: { total: true } },
            payments: {
              where: { status: PaymentStatus.CONFIRMED },
              select: {
                amount: true,
                discountAmount: true,
                method: true,
                checkClearedAt: true,
              },
            },
            creditApplications: {
              where: { status: "ACTIVE" },
              select: { amount: true },
            },
          },
        });
        if (groupInvoices.length !== invoiceIds.length) {
          throw new Error("INVOICE_NOT_FOUND");
        }
        const invoicesById = new Map(groupInvoices.map((i) => [i.id, i]));
        const orderedInvoices = invoiceIds.map((id) => invoicesById.get(id)!);

        if (orderedInvoices.some((invoice) => invoice.status !== "ISSUED")) {
          throw new Error("INVOICE_NOT_PAYABLE");
        }
        const expectedTypes = new Set(
          orderedInvoices.map((invoice) =>
            invoice.type === "SALE" ? PaymentType.RECEIPT : PaymentType.PAYMENT,
          ),
        );
        if (expectedTypes.size !== 1 || data.type !== [...expectedTypes][0]) {
          throw new Error("PAYMENT_TYPE_MISMATCH");
        }
        const contactIds = new Set(orderedInvoices.map((i) => i.contactId));
        if (contactIds.size !== 1) {
          throw new Error("GROUP_CONTACT_MISMATCH");
        }
        const commonContactId = [...contactIds][0];
        if (data.contactId && commonContactId && data.contactId !== commonContactId) {
          throw new Error("CONTACT_MISMATCH");
        }
        const resolvedContactId = data.contactId || commonContactId || null;
        if (
          discountRial > 0n &&
          !orderedInvoices.every((invoice) => invoice.type === "SALE")
        ) {
          throw new Error("PAYMENT_DISCOUNT_NOT_ALLOWED");
        }
        if (resolvedContactId) {
          const contact = await tx.contact.findFirst({
            where: { id: resolvedContactId, businessId },
            select: { id: true },
          });
          if (!contact) throw new Error("CONTACT_NOT_FOUND");
        }

        const balances = orderedInvoices.map((invoice) => {
          const returnedAmount = [
            ...invoice.salesReturns,
            ...invoice.purchaseReturns,
          ].reduce((sum, item) => sum + item.total, 0n);
          const balance = calculateInvoiceBalance(
            invoice.total,
            returnedAmount,
            invoice.payments,
            invoice.creditApplications.reduce((sum, application) => sum + application.amount, 0n),
          );
          return balance > 0n ? balance : 0n;
        });
        const allocation = allocatePaymentAcrossInvoices(
          orderedInvoices.map((invoice, index) => ({
            id: invoice.id,
            balance: balances[index],
          })),
          amount,
          discountRial,
        );
        if (
          allocation.unallocatedDiscount > 0n ||
          (allocation.unallocatedCash > 0n &&
            (data.type !== PaymentType.RECEIPT ||
              !resolvedContactId ||
              orderedInvoices.some((invoice) => invoice.type !== "SALE")))
        ) {
          throw new Error("GROUP_OVERPAYMENT");
        }

        const createdRows = [];
        const creditSourceIndex = orderedInvoices.length - 1;
        for (let index = 0; index < allocation.allocations.length; index += 1) {
          const allocationRow = allocation.allocations[index];
          const invoice = orderedInvoices[index];
          const cashShare =
            allocationRow.cashAmount +
            (index === creditSourceIndex ? allocation.unallocatedCash : 0n);
          const discountShare = allocationRow.discountAmount;
          if (cashShare + discountShare <= 0n) continue;
          createdRows.push(
            await tx.payment.create({
              data: {
                id: rowIds[index],
                businessId,
                contactId: resolvedContactId,
                invoiceId: invoice.id,
                paymentGroupId,
                paymentGroupOrder: index,
                type: data.type,
                method: data.method,
                amount: cashShare,
                discountAmount: discountShare,
                trackingNumber: data.trackingNumber || null,
                checkNumber:
                  data.method === PaymentMethod.CHECK
                    ? data.checkNumber || data.trackingNumber || null
                    : null,
                checkIssuedAt:
                  data.method === PaymentMethod.CHECK && data.checkIssuedAt
                    ? new Date(`${data.checkIssuedAt}T00:00:00.000Z`)
                    : null,
                checkDueAt:
                  data.method === PaymentMethod.CHECK && data.checkDueAt
                    ? new Date(`${data.checkDueAt}T00:00:00.000Z`)
                    : null,
                checkClearedAt:
                  data.method === PaymentMethod.CHECK && data.checkClearedAt
                    ? new Date(`${data.checkClearedAt}T00:00:00.000Z`)
                    : null,
                payableTo:
                  data.method === PaymentMethod.CHECK
                    ? data.payableTo || null
                    : null,
                destinationDetails:
                  data.method === PaymentMethod.CARD_TO_CARD ||
                  data.method === PaymentMethod.POS
                    ? data.destinationDetails || null
                    : null,
                description: data.description || null,
                paidAt: data.paidAt ? new Date(data.paidAt) : new Date(),
              },
              include: paymentInclude,
            }),
          );
        }
        if (createdRows.length === 0) {
          throw new Error("GROUP_OVERPAYMENT");
        }
        if (allocation.unallocatedCash > 0n) {
          await createCustomerCredit(tx, {
            businessId,
            contactId: resolvedContactId!,
            sourceKey: `${rowIds[creditSourceIndex]}:overpayment`,
            sourceInvoiceId: orderedInvoices[creditSourceIndex].id,
            sourcePaymentId: rowIds[creditSourceIndex],
            amount: allocation.unallocatedCash,
            available:
              data.method !== PaymentMethod.CHECK || Boolean(data.checkClearedAt),
          });
        }
        return { __group: true as const, payments: createdRows };
      }

      if (data.id) {
        const relatedInvoice = data.invoiceId
          ? await tx.invoice.findFirst({
              where: { id: data.invoiceId, businessId },
              select: { contactId: true },
            })
          : null;
        const expectedContactId = data.contactId || relatedInvoice?.contactId || null;
        const existing = await tx.payment.findFirst({
          where: { id: data.id, businessId },
          include: paymentInclude,
        });
        if (existing) {
          if (!matchesRequest(existing, expectedContactId)) {
            throw new Error("IDEMPOTENCY_CONFLICT");
          }
          return existing;
        }
      }

      let contactId = data.contactId || null;
      let customerCreditAmount = 0n;

      if (data.invoiceId) {
        const invoice = await tx.invoice.findFirst({
          where: { id: data.invoiceId, businessId },
          include: {
            contact: { select: { id: true } },
            salesReturns: { select: { total: true } },
            purchaseReturns: { select: { total: true } },
            payments: {
              where: { status: PaymentStatus.CONFIRMED },
                select: { amount: true, discountAmount: true, method: true, checkClearedAt: true },
            },
            creditApplications: {
              where: { status: "ACTIVE" },
              select: { amount: true },
            },
          },
        });

        if (!invoice) {
          throw new Error("INVOICE_NOT_FOUND");
        }

        if (invoice.status !== "ISSUED") {
          throw new Error("INVOICE_NOT_PAYABLE");
        }

        const expectedType =
          invoice.type === "SALE"
            ? PaymentType.RECEIPT
            : PaymentType.PAYMENT;

        if (data.type !== expectedType) {
          throw new Error("PAYMENT_TYPE_MISMATCH");
        }

        if (invoice.contactId) {
          if (contactId && contactId !== invoice.contactId) {
            throw new Error("CONTACT_MISMATCH");
          }

          contactId = invoice.contactId;
        }

        if (
          discountRial > 0n &&
          !(invoice.type === "SALE" && data.type === PaymentType.RECEIPT)
        ) {
          throw new Error("PAYMENT_DISCOUNT_NOT_ALLOWED");
        }

        const returnedAmount = [
          ...invoice.salesReturns,
          ...invoice.purchaseReturns,
        ].reduce((sum, item) => sum + item.total, 0n);
        const creditApplied = invoice.creditApplications.reduce(
          (sum, application) => sum + application.amount,
          0n,
        );
        const balanceBeforePayment = calculateInvoiceBalance(
          invoice.total,
          returnedAmount,
          invoice.payments,
          creditApplied,
        );
        const availableForPayment = balanceBeforePayment > 0n ? balanceBeforePayment : 0n;
        if (discountRial > availableForPayment) {
          throw new Error("OVERPAYMENT");
        }
        customerCreditAmount = amount > availableForPayment - discountRial
          ? amount - (availableForPayment - discountRial)
          : 0n;
        if (
          customerCreditAmount > 0n &&
          (invoice.type !== "SALE" ||
            data.type !== PaymentType.RECEIPT ||
            !contactId)
        ) {
          throw new Error("OVERPAYMENT");
        }
      }

      if (discountRial > 0n && !data.invoiceId) {
        throw new Error("PAYMENT_DISCOUNT_NOT_ALLOWED");
      }

      if (contactId) {
        const contact = await tx.contact.findFirst({
          where: { id: contactId, businessId },
          select: { id: true },
        });

        if (!contact) {
          throw new Error("CONTACT_NOT_FOUND");
        }
      }

      const created = await tx.payment.create({
        data: {
          ...(data.id ? { id: data.id } : {}),
          businessId,
          contactId,
          invoiceId: data.invoiceId || null,
          type: data.type,
          method: data.method,
          amount,
          discountAmount: discountRial,
          trackingNumber: data.trackingNumber || null,
          checkNumber: data.method === PaymentMethod.CHECK
            ? data.checkNumber || data.trackingNumber || null
            : null,
          checkIssuedAt: data.method === PaymentMethod.CHECK && data.checkIssuedAt
            ? new Date(`${data.checkIssuedAt}T00:00:00.000Z`)
            : null,
          checkDueAt: data.method === PaymentMethod.CHECK && data.checkDueAt
            ? new Date(`${data.checkDueAt}T00:00:00.000Z`)
            : null,
          checkClearedAt: data.method === PaymentMethod.CHECK && data.checkClearedAt
            ? new Date(`${data.checkClearedAt}T00:00:00.000Z`)
            : null,
          payableTo: data.method === PaymentMethod.CHECK ? data.payableTo || null : null,
          destinationDetails:
            data.method === PaymentMethod.CARD_TO_CARD || data.method === PaymentMethod.POS
              ? data.destinationDetails || null
              : null,
          description: data.description || null,
          paidAt: data.paidAt ? new Date(data.paidAt) : new Date(),
        },
        include: paymentInclude,
      });
      if (data.invoiceId && contactId && customerCreditAmount > 0n) {
        await createCustomerCredit(tx, {
          businessId,
          contactId,
          sourceKey: `${created.id}:overpayment`,
          sourceInvoiceId: data.invoiceId,
          sourcePaymentId: created.id,
          amount: customerCreditAmount,
          available:
            data.method !== PaymentMethod.CHECK || Boolean(data.checkClearedAt),
        });
      }
      return created;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    if ("__group" in payment) {
      return NextResponse.json(
        {
          payments: payment.payments.map((row) => serializePayment(row)),
          paymentGroupId,
          totalAmount: amount.toString(),
          totalDiscountAmount: discountRial.toString(),
        },
        { status: 201 },
      );
    }

    return NextResponse.json(
      { payment: serializePayment(payment) },
      { status: 201 },
    );
    } catch (error) {
      if (error instanceof Error && error.message === "IDEMPOTENCY_CONFLICT") {
        return NextResponse.json(
          { error: "کلید عملیات پرداخت قبلاً با اطلاعات دیگری استفاده شده است." },
          { status: 409 },
        );
      }
      if (
        paymentGroupId &&
        data.invoiceIds &&
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        const rowIds = data.invoiceIds.map((_, index) =>
          deterministicGroupPaymentId(paymentGroupId, index),
        );
        const existingRows = await prisma.payment.findMany({
          where: { id: { in: rowIds }, businessId },
          include: paymentInclude,
        });
        const fingerprintMatches =
          existingRows.length > 0 &&
          groupPaymentRowsMatchOrder(
            existingRows,
            paymentGroupId,
            rowIds,
            data.invoiceIds!,
          ) &&
          existingRows.reduce((sum, row) => sum + row.amount, 0n) === amount &&
          existingRows.reduce((sum, row) => sum + (row.discountAmount ?? 0n), 0n) ===
            discountRial &&
          existingRows.every(
            (row) =>
              row.type === expectedPayment.type &&
              row.method === expectedPayment.method &&
              row.trackingNumber === expectedPayment.trackingNumber &&
              row.checkNumber === expectedPayment.checkNumber &&
              (row.checkIssuedAt?.getTime() ?? null) ===
                expectedPayment.checkIssuedAt &&
              (row.checkDueAt?.getTime() ?? null) === expectedPayment.checkDueAt &&
              (row.checkClearedAt?.getTime() ?? null) ===
                expectedPayment.checkClearedAt &&
              row.payableTo === expectedPayment.payableTo &&
              row.destinationDetails === expectedPayment.destinationDetails &&
              row.description === expectedPayment.description &&
              (expectedPayment.paidAt === null ||
                row.paidAt.getTime() === expectedPayment.paidAt),
          );
        if (fingerprintMatches) {
          return NextResponse.json({
            payments: existingRows.map((row) => serializePayment(row)),
            paymentGroupId,
            totalAmount: amount.toString(),
            totalDiscountAmount: discountRial.toString(),
          });
        }
        return NextResponse.json(
          { error: "کلید عملیات پرداخت گروهی قبلاً با اطلاعات دیگری استفاده شده است." },
          { status: 409 },
        );
      }
      if (
        data.id &&
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        const existing = await findExistingPayment();
        const relatedInvoice = data.invoiceId
          ? await prisma.invoice.findFirst({
              where: { id: data.invoiceId, businessId },
              select: { contactId: true },
            })
          : null;
        const expectedContactId = data.contactId || relatedInvoice?.contactId || null;
        if (existing && matchesRequest(existing, expectedContactId)) {
          return NextResponse.json({ payment: serializePayment(existing) });
        }
        return NextResponse.json(
          { error: "کلید عملیات پرداخت قبلاً استفاده شده است." },
          { status: 409 },
        );
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof Error) {
      const messages: Record<string, string> = {
        INVOICE_NOT_FOUND: "فاکتور پیدا نشد.",
        INVOICE_NOT_PAYABLE: "فقط فاکتور صادرشده قابل پرداخت است.",
        PAYMENT_TYPE_MISMATCH:
          "نوع دریافت یا پرداخت با نوع فاکتور سازگار نیست.",
        CONTACT_MISMATCH:
          "طرف حساب انتخاب‌شده با طرف حساب فاکتور مطابقت ندارد.",
        CONTACT_NOT_FOUND: "طرف حساب پیدا نشد.",
        GROUP_CONTACT_MISMATCH:
          "همه فاکتورهای پرداخت گروهی باید از یک طرف حساب باشند.",
        GROUP_OVERPAYMENT:
          "مبلغ پرداخت و تخفیف از مجموع مانده فاکتورهای انتخاب‌شده بیشتر است.",
        PAYMENT_DISCOUNT_NOT_ALLOWED:
          "تخفیف پرداخت فقط برای فاکتور فروش هنگام دریافت وجه مجاز است.",
        OVERPAYMENT: "مبلغ پرداخت از مانده فاکتور بیشتر است.",
      };

      if (messages[error.message]) {
        return NextResponse.json(
          { error: messages[error.message] },
          { status: 400 },
        );
      }
    }
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2034"
    ) {
      return NextResponse.json(
        { error: "فاکتور هم‌زمان تغییر کرده؛ اطلاعات را تازه‌سازی کنید." },
        { status: 409 },
      );
    }

    console.error("POST /api/payments error:", error);
    return NextResponse.json(
      { error: "خطا در ثبت تراکنش." },
      { status: 500 },
    );
  }
}
