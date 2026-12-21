import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { PaymentMethod, PaymentStatus, Prisma } from "@prisma/client";
import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  getCreditedPaymentAmount,
  isCheckClearanceWithinInvoiceTotal,
} from "@/lib/payment-allocation";
import { activateCreditsForPayments } from "@/lib/customer-credit";

type RouteContext = {
  params: Promise<{ paymentId: string }>;
};

const bodySchema = z.object({
  checkClearedAt: z.string().date(),
});

export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const user = await getCurrentUser();

    if (!user || user.role !== "BUSINESS_OWNER" || !user.business || !user.business.isActive) {
      return NextResponse.json({ error: "دسترسی غیرمجاز است." }, { status: 401 });
    }
    const businessId = user.business.id;

    const parsed = bodySchema.safeParse(await request.json());
    if (!parsed.success) {
      return NextResponse.json({ error: "تاریخ پاس‌شدن چک معتبر نیست." }, { status: 400 });
    }

    const { paymentId } = await context.params;
    const checkClearedAt = new Date(`${parsed.data.checkClearedAt}T00:00:00.000Z`);
    let clearedCount = 1;
    let clearedGroupId: string | null = null;
    await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.findFirst({
        where: { id: paymentId, businessId },
        select: {
          method: true,
          status: true,
          amount: true,
          discountAmount: true,
          paymentGroupId: true,
          invoiceId: true,
          checkIssuedAt: true,
          checkClearedAt: true,
          invoice: {
            select: {
              total: true,
              salesReturns: { select: { total: true } },
              purchaseReturns: { select: { total: true } },
              payments: {
                where: { status: PaymentStatus.CONFIRMED },
                select: { id: true, amount: true, discountAmount: true, method: true, checkClearedAt: true },
              },
              creditApplications: {
                where: { status: "ACTIVE" },
                select: { amount: true },
              },
            },
          },
        },
      });

      if (!payment) throw new Error("PAYMENT_NOT_FOUND");
      if (payment.method !== PaymentMethod.CHECK || payment.status !== PaymentStatus.CONFIRMED) {
        throw new Error("CHECK_NOT_CLEARABLE");
      }
      if (payment.checkClearedAt) throw new Error("CHECK_ALREADY_CLEARED");
      if (payment.checkIssuedAt && checkClearedAt < payment.checkIssuedAt) {
        throw new Error("CLEAR_DATE_BEFORE_ISSUE");
      }

      if (payment.paymentGroupId) {
        const siblings = await tx.payment.findMany({
          where: {
            paymentGroupId: payment.paymentGroupId,
            businessId,
            method: PaymentMethod.CHECK,
          },
          select: {
            id: true,
            status: true,
            amount: true,
            discountAmount: true,
            checkClearedAt: true,
            invoiceId: true,
            invoice: {
              select: {
                total: true,
                salesReturns: { select: { total: true } },
                purchaseReturns: { select: { total: true } },
                payments: {
                  where: { status: PaymentStatus.CONFIRMED },
                  select: { id: true, amount: true, discountAmount: true, method: true, checkClearedAt: true },
                },
                creditApplications: {
                  where: { status: "ACTIVE" },
                  select: { amount: true },
                },
              },
            },
          },
        });
        const pendingSiblings = siblings.filter(
          (sibling) =>
            sibling.status === PaymentStatus.CONFIRMED && !sibling.checkClearedAt,
        );
        if (pendingSiblings.length === 0) throw new Error("CHECK_ALREADY_CLEARED");

        const pendingCredits = await tx.customerCredit.findMany({
          where: {
            businessId,
            sourcePaymentId: { in: pendingSiblings.map((sibling) => sibling.id) },
            status: "PENDING",
          },
          select: { sourcePaymentId: true, amount: true },
        });
        const pendingCreditByPaymentId = new Map<string, bigint>();
        for (const credit of pendingCredits) {
          if (!credit.sourcePaymentId) continue;
          pendingCreditByPaymentId.set(
            credit.sourcePaymentId,
            (pendingCreditByPaymentId.get(credit.sourcePaymentId) ?? 0n) +
              credit.amount,
          );
        }

        for (const sibling of pendingSiblings) {
          if (!sibling.invoiceId || !sibling.invoice) continue;
          const alreadyPaid = sibling.invoice.payments.reduce(
            (sum, item) =>
              item.id === sibling.id ? sum : sum + getCreditedPaymentAmount(item),
            0n,
          );
          const returnedAmount = [
            ...sibling.invoice.salesReturns,
            ...sibling.invoice.purchaseReturns,
          ].reduce((sum, item) => sum + item.total, 0n);
          const creditApplied = sibling.invoice.creditApplications.reduce(
            (sum, application) => sum + application.amount,
            0n,
          );
          if (!isCheckClearanceWithinInvoiceTotal({
            total: sibling.invoice.total,
            returnsAmount: returnedAmount,
            settledPaymentAmount: alreadyPaid,
            checkAmount: sibling.amount + sibling.discountAmount,
            appliedCreditAmount: creditApplied,
            pendingCreditAmount: pendingCreditByPaymentId.get(sibling.id) ?? 0n,
          })) {
            throw new Error("CHECK_EXCEEDS_BALANCE");
          }
        }

        const updatedGroup = await tx.payment.updateMany({
          where: {
            paymentGroupId: payment.paymentGroupId,
            businessId,
            method: PaymentMethod.CHECK,
            status: PaymentStatus.CONFIRMED,
            checkClearedAt: null,
          },
          data: { checkClearedAt },
        });
        if (updatedGroup.count !== pendingSiblings.length) {
          throw new Error("CHECK_ALREADY_CLEARED");
        }
        await activateCreditsForPayments(
          tx,
          businessId,
          pendingSiblings.map((sibling) => sibling.id),
        );
        clearedCount = updatedGroup.count;
        clearedGroupId = payment.paymentGroupId;
        return;
      }

      if (payment.invoiceId && payment.invoice) {
        const pendingCredits = await tx.customerCredit.aggregate({
          where: {
            businessId,
            sourcePaymentId: paymentId,
            status: "PENDING",
          },
          _sum: { amount: true },
        });
        const alreadyPaid = payment.invoice.payments.reduce(
          (sum, item) =>
            item.id === paymentId ? sum : sum + getCreditedPaymentAmount(item),
          0n,
        );
        const returnedAmount = [
          ...payment.invoice.salesReturns,
          ...payment.invoice.purchaseReturns,
        ].reduce((sum, item) => sum + item.total, 0n);
        const creditApplied = payment.invoice.creditApplications.reduce(
          (sum, application) => sum + application.amount,
          0n,
        );
        if (!isCheckClearanceWithinInvoiceTotal({
          total: payment.invoice.total,
          returnsAmount: returnedAmount,
          settledPaymentAmount: alreadyPaid,
          checkAmount: payment.amount + payment.discountAmount,
          appliedCreditAmount: creditApplied,
          pendingCreditAmount: pendingCredits._sum.amount ?? 0n,
        })) {
          throw new Error("CHECK_EXCEEDS_BALANCE");
        }
      }

      const updated = await tx.payment.updateMany({
        where: {
          id: paymentId,
          businessId,
          method: PaymentMethod.CHECK,
          status: PaymentStatus.CONFIRMED,
          checkClearedAt: null,
        },
        data: { checkClearedAt },
      });
      if (updated.count !== 1) throw new Error("CHECK_ALREADY_CLEARED");
      await activateCreditsForPayments(tx, businessId, [paymentId]);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    return NextResponse.json({
      checkClearedAt: checkClearedAt.toISOString(),
      ...(clearedGroupId ? { paymentGroupId: clearedGroupId, clearedCount } : {}),
    });
  } catch (error) {
    if (error instanceof Error) {
      const errors: Record<string, { message: string; status: number }> = {
        PAYMENT_NOT_FOUND: { message: "تراکنش پیدا نشد.", status: 404 },
        CHECK_NOT_CLEARABLE: { message: "فقط چک تأییدشده قابل ثبت به‌عنوان پاس‌شده است.", status: 400 },
        CHECK_ALREADY_CLEARED: { message: "تاریخ پاس‌شدن این چک قبلاً ثبت شده است.", status: 409 },
        CLEAR_DATE_BEFORE_ISSUE: { message: "تاریخ پاس‌شدن نمی‌تواند قبل از صدور چک باشد.", status: 400 },
        CHECK_EXCEEDS_BALANCE: { message: "پاس‌شدن چک باعث بیشترشدن پرداخت از مانده فاکتور می‌شود.", status: 409 },
      };
      const known = errors[error.message];
      if (known) return NextResponse.json({ error: known.message }, { status: known.status });
    }
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2034"
    ) {
      return NextResponse.json({ error: "تراکنش هم‌زمان تغییر کرده است؛ وضعیت را تازه‌سازی کنید." }, { status: 409 });
    }
    console.error("POST /api/payments/[paymentId]/clear-check error:", error);
    return NextResponse.json({ error: "خطا در ثبت پاس‌شدن چک." }, { status: 500 });
  }
}
