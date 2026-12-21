import { connection, NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { resolveReturnItemSnapshot } from "@/lib/return-snapshot";

const itemInclude = {
  include: {
    product: { select: { name: true, sku: true, unit: true } },
  },
  orderBy: { id: "asc" as const },
};

const invoiceSelect = {
  id: true,
  invoiceNumber: true,
  type: true,
  contactId: true,
  contactNameSnapshot: true,
  contact: { select: { name: true } },
};

const paymentSelect = {
  id: true,
  method: true,
  amount: true,
  status: true,
  checkClearedAt: true,
};

function parseLimit(raw: string | null): number {
  const parsed = Number.parseInt(raw ?? "50", 10);
  if (!Number.isFinite(parsed)) return 50;
  return Math.min(100, Math.max(1, parsed));
}

function parseDayStart(raw: string | null): Date | null {
  if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const date = new Date(`${raw}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseReturnCursor(raw: string | null): {
  createdAt: Date;
  id: string;
  type: "SALE" | "PURCHASE";
} | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as {
      createdAt?: unknown;
      id?: unknown;
      type?: unknown;
    };
    if (
      typeof parsed.createdAt !== "string" ||
      typeof parsed.id !== "string" ||
      (parsed.type !== "SALE" && parsed.type !== "PURCHASE")
    ) {
      return null;
    }
    const createdAt = new Date(parsed.createdAt);
    if (Number.isNaN(createdAt.getTime())) return null;
    return { createdAt, id: parsed.id, type: parsed.type };
  } catch {
    return null;
  }
}

function createReturnCursor(returnItem: {
  id: string;
  createdAt: Date;
  type: "SALE" | "PURCHASE";
}) {
  return Buffer.from(
    JSON.stringify({
      createdAt: returnItem.createdAt.toISOString(),
      id: returnItem.id,
      type: returnItem.type,
    }),
  ).toString("base64url");
}

export async function GET(request: NextRequest) {
  await connection();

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
    const params = request.nextUrl.searchParams;
    const typeParam = params.get("type") ?? "ALL";
    const search = params.get("search")?.trim() ?? "";
    const contactId = params.get("contactId")?.trim() || null;
    const from = parseDayStart(params.get("from"));
    const toStart = parseDayStart(params.get("to"));
    const toExclusive = toStart ? new Date(toStart.getTime() + 24 * 60 * 60 * 1000) : null;
    const limit = parseLimit(params.get("limit"));
    const cursor = parseReturnCursor(params.get("cursor"));
    if (params.has("cursor") && !cursor) {
      return NextResponse.json(
        { message: "موقعیت صفحه‌بندی مرجوعی‌ها معتبر نیست." },
        { status: 400 },
      );
    }

    const cursorFilter: Prisma.SalesReturnWhereInput | null = cursor
      ? {
          OR: [
            { createdAt: { lt: cursor.createdAt } },
            { createdAt: cursor.createdAt, id: { lt: cursor.id } },
          ],
        }
      : null;

    const createdAtFilter: Prisma.DateTimeFilter | undefined =
      from || toExclusive
        ? {
            ...(from ? { gte: from } : {}),
            ...(toExclusive ? { lt: toExclusive } : {}),
          }
        : undefined;

    const invoiceFilter: Prisma.InvoiceWhereInput = {
      ...(contactId ? { contactId } : {}),
      ...(search
        ? {
            OR: [
              { invoiceNumber: { contains: search, mode: "insensitive" } },
              { contactNameSnapshot: { contains: search, mode: "insensitive" } },
              { contact: { is: { name: { contains: search, mode: "insensitive" } } } },
            ],
          }
        : {}),
    };

    const returnNumberFilter =
      search.length >= 2
        ? { returnNumber: { contains: search, mode: "insensitive" as const } }
        : {};

    const fetchSales = typeParam === "ALL" || typeParam === "SALE";
    const fetchPurchases = typeParam === "ALL" || typeParam === "PURCHASE";

    const [salesReturns, purchaseReturns] = await Promise.all([
      fetchSales
        ? prisma.salesReturn.findMany({
            where: {
              businessId,
              ...(cursorFilter ?? {}),
              ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
              invoice: { is: invoiceFilter },
              ...(search ? { OR: [returnNumberFilter, { invoice: { is: invoiceFilter } }] } : {}),
            },
            include: {
              invoice: { select: invoiceSelect },
              items: itemInclude,
              payments: { select: paymentSelect, orderBy: { paidAt: "asc" as const } },
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: limit + 1,
          })
        : Promise.resolve([]),
      fetchPurchases
        ? prisma.purchaseReturn.findMany({
            where: {
              businessId,
              ...(cursorFilter as Prisma.PurchaseReturnWhereInput | undefined),
              ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
              invoice: { is: invoiceFilter },
              ...(search ? { OR: [returnNumberFilter, { invoice: { is: invoiceFilter } }] } : {}),
            },
            include: {
              invoice: { select: invoiceSelect },
              items: itemInclude,
              payments: { select: paymentSelect, orderBy: { paidAt: "asc" as const } },
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: limit + 1,
          })
        : Promise.resolve([]),
    ]);

    type SerializedReturn = ReturnType<typeof serializeReturn>;
    function serializeReturn(
      entry: (typeof salesReturns)[number] | (typeof purchaseReturns)[number],
      entryType: "SALE" | "PURCHASE"
    ) {
      return {
        id: entry.id,
        type: entryType,
        returnNumber: entry.returnNumber,
        invoiceId: entry.invoiceId,
        invoiceNumber: entry.invoice.invoiceNumber,
        contactName:
          entry.invoice.contactNameSnapshot ?? entry.invoice.contact?.name ?? "بدون طرف حساب",
        contactId: entry.invoice.contactId,
        createdAt: entry.createdAt.toISOString(),
        total: entry.total.toString(),
        description: entry.description,
        itemCount: entry.items.length,
        items: entry.items.map((item) => {
          const snapshot = resolveReturnItemSnapshot({
            productName: item.productName,
            productSku: item.productSku,
            unitPrice: item.unitPrice,
            quantity: item.quantity.toString(),
            amount: item.amount,
            product: item.product,
          });
          return {
            id: item.id,
            productId: item.productId,
            productName: snapshot.productName,
            productSku: snapshot.productSku,
            productUnit: snapshot.productUnit,
            quantity: item.quantity.toString(),
            amount: item.amount.toString(),
            unitPrice: snapshot.unitPrice,
          };
        }),
        payments: entry.payments.map((payment) => ({
          id: payment.id,
          method: payment.method,
          amount: payment.amount.toString(),
          status: payment.status,
          checkClearedAt: payment.checkClearedAt?.toISOString() ?? null,
        })),
      };
    }

    const merged: SerializedReturn[] = [
      ...salesReturns.map((entry) => serializeReturn(entry, "SALE")),
      ...purchaseReturns.map((entry) => serializeReturn(entry, "PURCHASE")),
    ].sort((a, b) => {
      const byDate = b.createdAt.localeCompare(a.createdAt);
      return byDate !== 0 ? byDate : b.id.localeCompare(a.id);
    });

    const pageItems = merged.slice(0, limit);
    const lastItem = pageItems.at(-1);
    const nextCursor =
      merged.length > limit && lastItem
        ? createReturnCursor({
            id: lastItem.id,
            createdAt: new Date(lastItem.createdAt),
            type: lastItem.type,
          })
        : null;
    return NextResponse.json({
      returns: pageItems,
      hasNextPage: nextCursor !== null,
      nextCursor,
    });
  } catch (error) {
    console.error("GET /api/returns:", error);
    return NextResponse.json(
      { message: "دریافت تاریخچه مرجوعی‌ها انجام نشد." },
      { status: 500 }
    );
  }
}
