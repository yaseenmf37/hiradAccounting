import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { resolveReturnItemSnapshot } from "@/lib/return-snapshot";

const invoiceSelect = {
  id: true,
  invoiceNumber: true,
  type: true,
  invoiceDate: true,
  contactId: true,
  contactNameSnapshot: true,
  contactPhoneSnapshot: true,
  contactAddressSnapshot: true,
  contact: { select: { name: true, phone: true, address: true } },
};

const itemInclude = {
  include: {
    product: { select: { name: true, sku: true, unit: true } },
  },
  orderBy: { id: "asc" as const },
};

const paymentSelect = {
  id: true,
  method: true,
  amount: true,
  status: true,
  description: true,
  paidAt: true,
  checkNumber: true,
  checkIssuedAt: true,
  checkDueAt: true,
  checkClearedAt: true,
  payableTo: true,
  destinationDetails: true,
};

function serializeItems(
  items: {
    id: string;
    productId: string;
    productName: string | null;
    productSku: string | null;
    unitPrice: bigint | null;
    quantity: { toString(): string };
    amount: bigint;
    product: { name: string; sku: string | null; unit: string } | null;
  }[]
) {
  return items.map((item) => {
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
  });
}

function serializePayments(
  payments: {
    id: string;
    method: string;
    amount: bigint;
    status: string;
    description: string | null;
    paidAt: Date;
    checkNumber: string | null;
    checkIssuedAt: Date | null;
    checkDueAt: Date | null;
    checkClearedAt: Date | null;
    payableTo: string | null;
    destinationDetails: string | null;
  }[]
) {
  return payments.map((payment) => ({
    id: payment.id,
    method: payment.method,
    amount: payment.amount.toString(),
    status: payment.status,
    description: payment.description,
    paidAt: payment.paidAt.toISOString(),
    checkNumber: payment.checkNumber,
    checkIssuedAt: payment.checkIssuedAt?.toISOString() ?? null,
    checkDueAt: payment.checkDueAt?.toISOString() ?? null,
    checkClearedAt: payment.checkClearedAt?.toISOString() ?? null,
    payableTo: payment.payableTo,
    destinationDetails: payment.destinationDetails,
  }));
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ returnId: string }> }
) {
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
    const { returnId } = await context.params;
    const typeParam = request.nextUrl.searchParams.get("type");

    const salesWhere = { id: returnId, businessId };
    const purchaseWhere = { id: returnId, businessId };

    if (typeParam === "SALE" || typeParam === null) {
      const salesReturn = await prisma.salesReturn.findFirst({
        where: salesWhere,
        include: {
          invoice: { select: invoiceSelect },
          items: itemInclude,
          payments: { select: paymentSelect, orderBy: { paidAt: "asc" as const } },
        },
      });
      if (salesReturn) {
        return NextResponse.json({
          return: {
            id: salesReturn.id,
            type: "SALE" as const,
            returnNumber: salesReturn.returnNumber,
            createdAt: salesReturn.createdAt.toISOString(),
            total: salesReturn.total.toString(),
            description: salesReturn.description,
            invoiceId: salesReturn.invoiceId,
            invoiceNumber: salesReturn.invoice.invoiceNumber,
            invoiceType: salesReturn.invoice.type,
            invoiceDate: salesReturn.invoice.invoiceDate.toISOString(),
            contactName:
              salesReturn.invoice.contactNameSnapshot ??
              salesReturn.invoice.contact?.name ??
              "بدون طرف حساب",
            contactPhone:
              salesReturn.invoice.contactPhoneSnapshot ??
              salesReturn.invoice.contact?.phone ??
              null,
            contactAddress:
              salesReturn.invoice.contactAddressSnapshot ??
              salesReturn.invoice.contact?.address ??
              null,
            items: serializeItems(salesReturn.items),
            payments: serializePayments(salesReturn.payments),
          },
        });
      }
      if (typeParam === "SALE") {
        return NextResponse.json({ message: "مرجوعی یافت نشد." }, { status: 404 });
      }
    }

    const purchaseReturn = await prisma.purchaseReturn.findFirst({
      where: purchaseWhere,
      include: {
        invoice: { select: invoiceSelect },
        items: itemInclude,
        payments: { select: paymentSelect, orderBy: { paidAt: "asc" as const } },
      },
    });

    if (!purchaseReturn) {
      return NextResponse.json({ message: "مرجوعی یافت نشد." }, { status: 404 });
    }

    return NextResponse.json({
      return: {
        id: purchaseReturn.id,
        type: "PURCHASE" as const,
        returnNumber: purchaseReturn.returnNumber,
        createdAt: purchaseReturn.createdAt.toISOString(),
        total: purchaseReturn.total.toString(),
        description: purchaseReturn.description,
        invoiceId: purchaseReturn.invoiceId,
        invoiceNumber: purchaseReturn.invoice.invoiceNumber,
        invoiceType: purchaseReturn.invoice.type,
        invoiceDate: purchaseReturn.invoice.invoiceDate.toISOString(),
        contactName:
          purchaseReturn.invoice.contactNameSnapshot ??
          purchaseReturn.invoice.contact?.name ??
          "بدون طرف حساب",
        contactPhone:
          purchaseReturn.invoice.contactPhoneSnapshot ??
          purchaseReturn.invoice.contact?.phone ??
          null,
        contactAddress:
          purchaseReturn.invoice.contactAddressSnapshot ??
          purchaseReturn.invoice.contact?.address ??
          null,
        items: serializeItems(purchaseReturn.items),
        payments: serializePayments(purchaseReturn.payments),
      },
    });
  } catch (error) {
    console.error("GET /api/returns/[returnId]:", error);
    return NextResponse.json(
      { message: "دریافت جزئیات مرجوعی انجام نشد." },
      { status: 500 }
    );
  }
}
