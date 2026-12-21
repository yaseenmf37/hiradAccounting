import { NextRequest, NextResponse } from "next/server";
import {
  PaymentStatus,
  Prisma,
} from "@prisma/client";
import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { addInventoryStock, reconcileNegativeStockBackorders } from "@/lib/inventory";
import { reverseApplicationsForInvoice } from "@/lib/customer-credit";

type RouteContext = {
  params: Promise<{ invoiceId: string }>;
};

async function handleInvoiceAction(
  context: RouteContext,
  action: "cancel" | "delete",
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

    const { invoiceId } = await context.params;
    const businessId = user.business.id;

    const result = await prisma.$transaction(
      async (tx) => {
        const invoice = await tx.invoice.findFirst({
          where: {
            id: invoiceId,
            businessId,
          },
          include: {
            items: true,
            purchaseReturns: { select: { id: true } },
            salesReturns: {
              select: {
                id: true,
                items: {
                  select: {
                    invoiceItemId: true,
                    productId: true,
                    quantity: true,
                    inventoryCost: true,
                  },
                },
              },
            },
            payments: {
              where: action === "delete"
                ? { status: { in: [PaymentStatus.CONFIRMED, PaymentStatus.PENDING] } }
                : { status: PaymentStatus.CONFIRMED },
              select: {
                id: true,
                amount: true,
                method: true,
                status: true,
                allocationBatchId: true,
                description: true,
              },
            },
          },
        });

        if (!invoice) throw new Error("INVOICE_NOT_FOUND");
        if (invoice.status !== "ISSUED") {
          throw new Error("INVOICE_NOT_ISSUED");
        }
        if (invoice.items.length === 0) {
          throw new Error("INVOICE_EMPTY");
        }
        if (action === "cancel" && invoice.payments.length > 0) {
          throw new Error("INVOICE_HAS_PAYMENTS");
        }
        if (!invoice.issuedAt) {
          throw new Error("INVOICE_ISSUE_DATE_MISSING");
        }
        if (invoice.type === "PURCHASE" && invoice.purchaseReturns.length > 0) {
          throw new Error("PURCHASE_HAS_RETURNS");
        }
        const returnedByItem = new Map<string, { quantity: Prisma.Decimal; inventoryCost: bigint }>();
        for (const salesReturn of invoice.salesReturns) {
          for (const item of salesReturn.items) {
            const current = returnedByItem.get(item.invoiceItemId);
            if (current) {
              current.quantity = current.quantity.add(item.quantity);
              current.inventoryCost += item.inventoryCost;
            } else {
              returnedByItem.set(item.invoiceItemId, {
                quantity: new Prisma.Decimal(item.quantity),
                inventoryCost: item.inventoryCost,
              });
            }
          }
        }

        for (const item of invoice.items) {
          const returned = returnedByItem.get(item.id);
          if (
            returned &&
            (returned.quantity.greaterThan(item.quantity) ||
              returned.quantity.greaterThan(item.costedQuantity) ||
              returned.inventoryCost > item.costOfGoodsSold)
          ) {
            throw new Error("SALE_RETURN_HISTORY_INVALID");
          }
        }

        if (invoice.type === "SALE") {
          await tx.backorder.updateMany({
            where: {
              businessId,
              invoiceId: invoice.id,
              cancelledAt: null,
              outstanding: { gt: 0 },
            },
            data: { cancelledAt: new Date() },
          });
        }

        const groupedItems = new Map<
          string,
          {
            quantity: Prisma.Decimal;
            costOfGoodsSold: bigint;
            costedQuantity: Prisma.Decimal;
          }
        >();

        for (const item of invoice.items) {
          const current = groupedItems.get(item.productId);

          if (current) {
            current.quantity = current.quantity.add(item.quantity);
            current.costOfGoodsSold += item.costOfGoodsSold;
            current.costedQuantity = current.costedQuantity.add(item.costedQuantity);
          } else {
            groupedItems.set(item.productId, {
              quantity: new Prisma.Decimal(item.quantity),
              costOfGoodsSold: item.costOfGoodsSold,
              costedQuantity: new Prisma.Decimal(item.costedQuantity),
            });
          }
        }

        // لغو خرید فقط زمانی مجاز است که هیچ گردش بعدی روی کالاها نباشد.
        if (invoice.type === "PURCHASE") {
          const productIds = [...groupedItems.keys()];
          const firstPurchaseMovement = await tx.inventoryMovement.findFirst({
            where: {
              businessId,
              invoiceId: invoice.id,
              type: "PURCHASE",
            },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            select: { createdAt: true },
          });
          if (!firstPurchaseMovement) {
            throw new Error("ORIGINAL_MOVEMENT_NOT_FOUND");
          }

          const laterMovement = await tx.inventoryMovement.findFirst({
            where: {
              businessId,
              productId: { in: productIds },
              createdAt: { gte: firstPurchaseMovement.createdAt },
              OR: [
                { invoiceId: null },
                { invoiceId: { not: invoice.id } },
              ],
            },
            select: {
              id: true,
            },
          });

          if (laterMovement) {
            throw new Error("PURCHASE_HAS_LATER_MOVEMENTS");
          }
          const purchaseMovements = await tx.inventoryMovement.findMany({
            where: {
              businessId,
              invoiceId: invoice.id,
              type: "PURCHASE",
            },
            select: { id: true },
          });
          if (purchaseMovements.length === 0) {
            throw new Error("ORIGINAL_MOVEMENT_NOT_FOUND");
          }
          const allocatedBackorders = await tx.backorderAllocation.count({
            where: {
              inventoryMovementId: { in: purchaseMovements.map((movement) => movement.id) },
            },
          });
          if (allocatedBackorders > 0) {
            throw new Error("PURCHASE_HAS_DEPENDENT_COSTING");
          }
        }

        for (const [productId, data] of groupedItems) {
          const product = await tx.product.findFirst({
            where: {
              id: productId,
              businessId,
            },
            select: {
              id: true,
              stock: true,
              averageCost: true,
              inventoryValue: true,
            },
          });

          if (!product) {
            throw new Error("PRODUCT_NOT_FOUND");
          }

          let newStock: Prisma.Decimal;
          let newInventoryValue: bigint;
          let newAverageCost: Prisma.Decimal;
          let totalCost: bigint;

          if (invoice.type === "PURCHASE") {
            // برگشت دقیق ارزش خرید قبلی
            const originalPurchaseMovement =
              await tx.inventoryMovement.findFirst({
                where: {
                  businessId,
                  productId,
                  invoiceId: invoice.id,
                  type: "PURCHASE",
                },
                select: {
                  totalCost: true,
                  quantity: true,
                },
              });

            if (!originalPurchaseMovement) {
              throw new Error("ORIGINAL_MOVEMENT_NOT_FOUND");
            }

            if (product.stock.lessThan(data.quantity)) {
              throw new Error("INSUFFICIENT_STOCK_TO_CANCEL");
            }

            totalCost = originalPurchaseMovement.totalCost;
            newStock = product.stock.sub(data.quantity);

            if (product.inventoryValue < totalCost) {
              throw new Error("INVALID_INVENTORY_VALUE");
            }

            newInventoryValue = product.inventoryValue - totalCost;

            newAverageCost = newStock.isZero()
              ? new Prisma.Decimal(0)
              : new Prisma.Decimal(
                  newInventoryValue.toString()
                ).div(newStock);
          } else {
            const returned = [...returnedByItem.entries()]
              .filter(([itemId]) => invoice.items.some((item) => item.id === itemId && item.productId === productId))
              .reduce(
                (sum, [, value]) => ({
                  quantity: sum.quantity.add(value.quantity),
                  inventoryCost: sum.inventoryCost + value.inventoryCost,
                }),
                { quantity: new Prisma.Decimal(0), inventoryCost: 0n },
              );
            const netQuantity = data.quantity.sub(returned.quantity);
            const netCostedQuantity = data.costedQuantity.sub(returned.quantity);
            const totalNetCost = data.costOfGoodsSold - returned.inventoryCost;
            if (netQuantity.lessThan(0) || netCostedQuantity.lessThan(0) || totalNetCost < 0n) {
              throw new Error("SALE_RETURN_HISTORY_INVALID");
            }

            // Restore only the sale quantity/cost not already restored by returns.
            totalCost = totalNetCost;
            const inventoryWithoutCost = addInventoryStock(
              product.stock,
              product.inventoryValue,
              netQuantity.sub(netCostedQuantity),
              0n,
            );
            const inventory = addInventoryStock(
              inventoryWithoutCost.stock,
              inventoryWithoutCost.inventoryValue,
              netCostedQuantity,
              totalCost,
            );
            newStock = inventory.stock;
            newInventoryValue = inventory.inventoryValue;
            newAverageCost = inventory.averageCost;
          }

          const updated = await tx.product.updateMany({
            where: {
              id: productId,
              businessId,
              stock: product.stock,
              averageCost: product.averageCost,
              inventoryValue: product.inventoryValue,
            },
            data: {
              stock: newStock,
              inventoryValue: newInventoryValue,
              averageCost: newAverageCost,
            },
          });

          if (updated.count !== 1) {
            throw new Error("STOCK_CONFLICT");
          }

          if (invoice.type === "PURCHASE" && data.quantity.greaterThan(0)) {
            const movement = await tx.inventoryMovement.create({
              data: {
                businessId,
                productId,
                invoiceId: invoice.id,
                type:
                  invoice.type === "PURCHASE"
                    ? "ADJUSTMENT_OUT"
                    : "RETURN_IN",
                quantity: data.quantity,
                totalCost,
                averageCost: newAverageCost,
                description: `لغو فاکتور ${invoice.invoiceNumber}`,
              },
            });
            await reconcileNegativeStockBackorders(tx, movement);
          } else if (invoice.type === "SALE") {
            const returned = [...returnedByItem.entries()]
              .filter(([itemId]) => invoice.items.some((item) => item.id === itemId && item.productId === productId))
              .reduce(
                (sum, [, value]) => ({
                  quantity: sum.quantity.add(value.quantity),
                  inventoryCost: sum.inventoryCost + value.inventoryCost,
                }),
                { quantity: new Prisma.Decimal(0), inventoryCost: 0n },
              );
            const netQuantity = data.quantity.sub(returned.quantity);
            const netCostedQuantity = data.costedQuantity.sub(returned.quantity);
            const totalNetCost = data.costOfGoodsSold - returned.inventoryCost;
            if (netQuantity.lessThan(0) || netCostedQuantity.lessThan(0) || totalNetCost < 0n) {
              throw new Error("SALE_RETURN_HISTORY_INVALID");
            }
            if (netQuantity.greaterThan(0)) {
              const netUncostedQuantity = netQuantity.sub(netCostedQuantity);
              if (netUncostedQuantity.greaterThan(0)) {
                await tx.inventoryMovement.create({
                  data: {
                    businessId,
                    productId,
                    invoiceId: invoice.id,
                    type: "RETURN_IN",
                    quantity: netUncostedQuantity,
                    totalCost: 0n,
                    averageCost: newAverageCost,
                    description: `لغو بخش بهای‌نامشخص فاکتور ${invoice.invoiceNumber}`,
                  },
                });
              }
              if (netCostedQuantity.greaterThan(0)) {
                await tx.inventoryMovement.create({
                  data: {
                    businessId,
                    productId,
                    invoiceId: invoice.id,
                    type: "RETURN_IN",
                    quantity: netCostedQuantity,
                    totalCost: totalNetCost,
                    averageCost: newAverageCost,
                    description: `لغو فاکتور ${invoice.invoiceNumber}`,
                  },
                });
              }
            }
          }
        }

        if (action === "delete") {
          const cancelledAt = new Date();
          for (const payment of invoice.payments) {
            if (payment.status === PaymentStatus.PENDING || payment.method === "LEDGER") {
              const cancelledPayment = await tx.payment.updateMany({
                where: {
                  id: payment.id,
                  businessId,
                  invoiceId: invoice.id,
                  status: payment.status,
                },
                data: {
                  status: PaymentStatus.CANCELLED,
                  cancelledAt,
                  cancelReason: `تخصیص مالی فاکتور ${invoice.invoiceNumber} حذف شد.`,
                },
              });
              if (cancelledPayment.count !== 1) throw new Error("PAYMENT_PLAN_CONFLICT");
            } else {
              const note = `تخصیص از فاکتور حذف‌شده ${invoice.invoiceNumber}`;
              const detachedPayment = await tx.payment.updateMany({
                where: {
                  id: payment.id,
                  businessId,
                  invoiceId: invoice.id,
                  status: PaymentStatus.CONFIRMED,
                },
                data: {
                  invoiceId: null,
                  allocationBatchId: null,
                  description: payment.description
                    ? `${payment.description}؛ ${note}`
                    : note,
                },
              });
              if (detachedPayment.count !== 1) throw new Error("PAYMENT_PLAN_CONFLICT");
            }
          }
        }

        await reverseApplicationsForInvoice(
          tx,
          businessId,
          invoice.id,
          `فاکتور ${invoice.invoiceNumber} لغو شد.`,
        );

        const cancelled = await tx.invoice.updateMany({
          where: {
            id: invoice.id,
            businessId,
            status: "ISSUED",
          },
          data: {
            status: "CANCELLED",
          },
        });

        if (cancelled.count !== 1) {
          throw new Error("INVOICE_ALREADY_CANCELLED");
        }

        return tx.invoice.findFirst({
          where: {
            id: invoice.id,
            businessId,
          },
          select: {
            id: true,
            invoiceNumber: true,
            type: true,
            status: true,
            issuedAt: true,
            total: true,
          },
        });
      },
      {
        maxWait: 10000,
        timeout: 20000,
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      }
    );

    return NextResponse.json({
      message: action === "delete"
        ? "فاکتور از سوابق فعال حذف شد و آثار انبار و حسابداری آن اصلاح شد."
        : "فاکتور با موفقیت لغو شد.",
      invoice: result
        ? {
            ...result,
            total: result.total.toString(),
          }
        : null,
    });
  } catch (error) {
    if (error instanceof Error) {
      const knownErrors: Record<
        string,
        { message: string; status: number }
      > = {
        INVOICE_NOT_FOUND: {
          message: "فاکتور پیدا نشد.",
          status: 404,
        },
        INVOICE_NOT_ISSUED: {
          message: "فقط فاکتور صادرشده قابل لغو است.",
          status: 409,
        },
        INVOICE_EMPTY: {
          message: "فاکتور هیچ کالایی ندارد.",
          status: 400,
        },
        INVOICE_HAS_PAYMENTS: {
          message:
            "این فاکتور پرداخت تأییدشده دارد. ابتدا باید وضعیت مالی آن تعیین تکلیف شود.",
          status: 409,
        },
        PRODUCT_NOT_FOUND: {
          message: "یکی از کالاهای فاکتور پیدا نشد.",
          status: 404,
        },
        INSUFFICIENT_STOCK_TO_CANCEL: {
          message: "موجودی فعلی برای لغو این فاکتور خرید کافی نیست.",
          status: 409,
        },
        INVOICE_ALREADY_CANCELLED: {
          message: "این فاکتور قبلاً لغو شده است.",
          status: 409,
        },
        PURCHASE_HAS_LATER_MOVEMENTS: {
          message:
            "پس از این خرید برای یکی از کالاها گردش دیگری ثبت شده است؛ لغو خرید برای حفظ دقت بهای تمام‌شده امکان‌پذیر نیست.",
          status: 409,
        },
        PURCHASE_HAS_DEPENDENT_COSTING: {
          message:
            "این خرید برای نهایی‌کردن بهای تمام‌شده فروش‌های قبلی استفاده شده است و تا اصلاح آن سوابق، حذف خودکار امن نیست.",
          status: 409,
        },
        PURCHASE_HAS_RETURNS: {
          message: "فاکتور خرید دارای مرجوعی است؛ برای حفظ سوابق، ابتدا مرجوعی باید در مسیر اصلاحی جداگانه تعیین تکلیف شود.",
          status: 409,
        },
        SALE_RETURN_HISTORY_INVALID: {
          message: "سوابق مرجوعی فاکتور با اقلام اصلی سازگار نیست؛ عملیات برای جلوگیری از خرابی موجودی انجام نشد.",
          status: 409,
        },
        INVOICE_ISSUE_DATE_MISSING: {
          message: "تاریخ صدور فاکتور معتبر نیست.",
          status: 409,
        },
        ORIGINAL_MOVEMENT_NOT_FOUND: {
          message: "گردش اولیه خرید پیدا نشد؛ امکان لغو دقیق وجود ندارد.",
          status: 409,
        },
        INVALID_INVENTORY_VALUE: {
          message: "ارزش موجودی برای برگشت این خرید کافی نیست.",
          status: 409,
        },
        STOCK_CONFLICT: {
          message: "موجودی هم‌زمان تغییر کرده است. دوباره تلاش کنید.",
          status: 409,
        },
        PAYMENT_PLAN_CONFLICT: {
          message: "وضعیت پرداخت هم‌زمان تغییر کرده؛ دوباره تلاش کنید.",
          status: 409,
        },
      };

      const known = knownErrors[error.message];

      if (known) {
        return NextResponse.json(
          { message: known.message },
          { status: known.status }
        );
      }

      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2034"
      ) {
        return NextResponse.json(
          { message: "موجودی هم‌زمان تغییر کرده است. دوباره تلاش کنید." },
          { status: 409 }
        );
      }
    }

    console.error("Cancel invoice error:", error);

    return NextResponse.json(
      { message: action === "delete" ? "خطا در حذف فاکتور." : "خطا در لغو فاکتور." },
      { status: 500 }
    );
  }
}

export async function POST(_request: NextRequest, context: RouteContext) {
  return handleInvoiceAction(context, "cancel");
}

export async function DELETE(_request: NextRequest, context: RouteContext) {
  return handleInvoiceAction(context, "delete");
}