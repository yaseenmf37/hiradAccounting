
import { NextRequest, NextResponse } from "next/server";
import { PaymentStatus } from "@prisma/client";
import { z } from "zod";
import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { reverseCreditsForPayments } from "@/lib/customer-credit";

const cancelSchema = z.object({
  reason: z.string().trim().min(3).max(500),
});

type RouteContext = {
  params: Promise<{ paymentId: string }>;
};

export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const user = await getCurrentUser();

    if (!user || user.role !== "BUSINESS_OWNER" || !user.business?.isActive) {
      return NextResponse.json({ error: "دسترسی غیرمجاز است." }, { status: 401 });
    }

    const { paymentId } = await context.params;
    const parsed = cancelSchema.safeParse(await request.json());

    if (!parsed.success) {
      return NextResponse.json(
        { error: "دلیل لغو باید حداقل ۳ و حداکثر ۵۰۰ کاراکتر باشد." },
        { status: 400 },
      );
    }

    const result = await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.findFirst({
        where: {
          id: paymentId,
          businessId: user.business!.id,
        },
        select: {
          id: true,
          status: true,
          paymentGroupId: true,
        },
      });

      if (!payment) {
        throw new Error("PAYMENT_NOT_FOUND");
      }

      if (payment.status !== PaymentStatus.CONFIRMED) {
        throw new Error("PAYMENT_ALREADY_CANCELLED");
      }

      if (payment.paymentGroupId) {
        const updatedGroup = await tx.payment.updateMany({
          where: {
            paymentGroupId: payment.paymentGroupId,
            businessId: user.business!.id,
            status: PaymentStatus.CONFIRMED,
          },
          data: {
            status: PaymentStatus.CANCELLED,
            cancelledAt: new Date(),
            cancelReason: parsed.data.reason,
          },
        });
        if (updatedGroup.count === 0) {
          throw new Error("PAYMENT_ALREADY_CANCELLED");
        }
        const cancelledPayments = await tx.payment.findMany({
          where: {
            paymentGroupId: payment.paymentGroupId,
            businessId: user.business!.id,
            status: PaymentStatus.CANCELLED,
            cancelledAt: { not: null },
          },
          select: { id: true },
        });
        await reverseCreditsForPayments(
          tx,
          user.business!.id,
          cancelledPayments.map((item) => item.id),
          parsed.data.reason,
        );
        const groupResult = await tx.payment.findFirstOrThrow({
          where: {
            id: paymentId,
            businessId: user.business!.id,
          },
        });
        return { payment: groupResult, cancelledCount: updatedGroup.count };
      }

      const updated = await tx.payment.updateMany({
        where: {
          id: paymentId,
          businessId: user.business!.id,
          status: PaymentStatus.CONFIRMED,
        },
        data: {
          status: PaymentStatus.CANCELLED,
          cancelledAt: new Date(),
          cancelReason: parsed.data.reason,
        },
      });

      if (updated.count !== 1) {
        throw new Error("PAYMENT_ALREADY_CANCELLED");
      }
      await reverseCreditsForPayments(
        tx,
        user.business!.id,
        [paymentId],
        parsed.data.reason,
      );

      return tx.payment.findFirstOrThrow({
        where: {
          id: paymentId,
          businessId: user.business!.id,
        },
      });
    });

    const cancelledPayment = "cancelledCount" in result ? result.payment : result;
    const cancelledCount = "cancelledCount" in result ? result.cancelledCount : 1;

    return NextResponse.json({
      message: "تراکنش با موفقیت لغو شد.",
      cancelledCount,
      payment: {
        ...cancelledPayment,
        amount: cancelledPayment.amount.toString(),
        discountAmount: (cancelledPayment.discountAmount ?? 0n).toString(),
        paymentGroupId: cancelledPayment.paymentGroupId ?? null,
        paidAt: cancelledPayment.paidAt.toISOString(),
        createdAt: cancelledPayment.createdAt.toISOString(),
        updatedAt: cancelledPayment.updatedAt.toISOString(),
        cancelledAt: cancelledPayment.cancelledAt?.toISOString() ?? null,
      },
    });
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === "PAYMENT_NOT_FOUND") {
        return NextResponse.json({ error: "تراکنش پیدا نشد." }, { status: 404 });
      }

      if (error.message === "PAYMENT_ALREADY_CANCELLED") {
        return NextResponse.json({ error: "این تراکنش قبلاً لغو شده است." }, { status: 409 });
      }
    }

    console.error("POST /api/payments/[paymentId]/cancel error:", error);
    return NextResponse.json({ error: "خطا در لغو تراکنش." }, { status: 500 });
  }
}

