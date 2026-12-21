import { Prisma } from "@prisma/client";
import { MAX_CURRENCY_RIAL } from "@/lib/currency";
import {
  allocateInvoiceAmount,
  calculatePurchaseItemCosts,
} from "@/lib/invoice-financials";
import { getInvoiceCreditCapacity } from "@/lib/payment-allocation";
import { addInventoryStock, reconcileNegativeStockBackorders } from "@/lib/inventory";
import { applyCustomerCreditToInvoice } from "@/lib/customer-credit";

type InvoiceItemData = {
  id: string;
  productId: string;
  quantity: Prisma.Decimal;
  unitPrice: bigint;
  total: bigint;
};

function logTxStep(
  requestId: string,
  invoiceId: string,
  stage: string,
  data?: Record<string, unknown>,
) {
  if (process.env.NODE_ENV === "production") return;
  console.log(`[ISSUE_INVOICE_TX][${requestId}][${invoiceId}][${stage}]`, JSON.stringify(data ?? {}));
}

export async function issueInvoiceInTransaction(
  tx: Prisma.TransactionClient,
  businessId: string,
  invoiceId: string,
  requestId: string
) {
  const txStart = Date.now();
  let lastStage = "TX_START";
  
  try {
    logTxStep(requestId, invoiceId, "TX_START", { elapsedMs: 0 });
    
    logTxStep(requestId, invoiceId, "INVOICE_LOOKUP_START", { invoiceId, businessId, elapsedMs: Date.now() - txStart });
    const invoice = await tx.invoice.findFirst({
      where: { id: invoiceId, businessId },
      select: {
        id: true,
        businessId: true,
        invoiceNumber: true,
        type: true,
        status: true,
        invoiceDate: true,
        total: true,
        contactId: true,
        subtotal: true,
        extraCosts: true,
        discount: true,
        paymentPlanRecorded: true,
        items: true,
        payments: {
          where: { status: { in: ["PENDING", "CONFIRMED"] } },
          select: {
            id: true,
            method: true,
            amount: true,
            discountAmount: true,
            status: true,
            checkClearedAt: true,
          },
        },
      },
    });
    lastStage = "INVOICE_LOOKUP_OK";
    logTxStep(requestId, invoiceId, "INVOICE_LOOKUP_OK", { 
      durationMs: Date.now() - txStart, 
      elapsedMs: Date.now() - txStart,
      invoiceNumber: invoice?.invoiceNumber, 
      itemCount: invoice?.items?.length ?? 0 
    });

    if (!invoice) throw new Error("INVOICE_NOT_FOUND");
    if (invoice.status !== "DRAFT") throw new Error("INVOICE_NOT_DRAFT");
    if (invoice.items.length === 0) throw new Error("INVOICE_EMPTY");
    if (invoice.items.some((item) => item.unitPrice <= 0n)) {
      throw new Error("INVOICE_ITEM_PRICE_REQUIRED");
    }
    const paymentTotal = invoice.payments.reduce((sum, payment) => sum + payment.amount, 0n);
    if (invoice.paymentPlanRecorded && paymentTotal !== invoice.total) {
      throw new Error("PAYMENTS_NOT_EQUAL");
    }
    const immediatelyPaidTotal = invoice.payments.reduce(
      (sum, payment) =>
        payment.method === "LEDGER" ||
        (payment.method === "CHECK" && payment.checkClearedAt === null)
          ? sum
          : sum + payment.amount + payment.discountAmount,
      0n
    );
    const checkTotal = invoice.payments.reduce(
      (sum, payment) => payment.method === "CHECK" ? sum + payment.amount : sum,
      0n
    );
    const pendingCheckTotal = invoice.payments.reduce(
      (sum, payment) =>
        payment.method === "CHECK" && payment.checkClearedAt === null
          ? sum + payment.amount + payment.discountAmount
          : sum,
      0n
    );
    if (
      invoice.type === "SALE" &&
      !invoice.contactId &&
      immediatelyPaidTotal < invoice.total &&
      immediatelyPaidTotal + checkTotal < invoice.total
    ) {
      throw new Error("CUSTOMER_ACCOUNT_REQUIRED_FOR_DEBT");
    }

    let customerCreditAppliedAmount = 0n;
    if (invoice.type === "SALE" && invoice.contactId) {
      const ledgerPayments = invoice.payments.filter(
        (payment) => payment.method === "LEDGER",
      );
      const creditLimit = invoice.paymentPlanRecorded
        ? ledgerPayments.reduce((sum, payment) => sum + payment.amount, 0n)
        : getInvoiceCreditCapacity(
            invoice.total,
            immediatelyPaidTotal,
            pendingCheckTotal,
          );
      customerCreditAppliedAmount = await applyCustomerCreditToInvoice(tx, {
        businessId,
        contactId: invoice.contactId,
        invoiceId: invoice.id,
        maximumAmount: creditLimit,
      });

      if (invoice.paymentPlanRecorded && customerCreditAppliedAmount > 0n) {
        let remainingCredit = customerCreditAppliedAmount;
        for (const payment of ledgerPayments) {
          if (remainingCredit === 0n) break;
          const reduction = payment.amount < remainingCredit
            ? payment.amount
            : remainingCredit;
          const amount = payment.amount - reduction;
          const updated = await tx.payment.updateMany({
            where: {
              id: payment.id,
              businessId,
              invoiceId: invoice.id,
              status: payment.status,
              amount: payment.amount,
            },
            data: {
              amount,
              ...(amount === 0n
                ? {
                    status: "CANCELLED",
                    cancelledAt: new Date(),
                    cancelReason: "تسویه با اعتبار مشتری انجام شد.",
                  }
                : {}),
            },
          });
          if (updated.count !== 1) throw new Error("PAYMENT_PLAN_CONFLICT");
          remainingCredit -= reduction;
        }
        if (remainingCredit > 0n) throw new Error("CUSTOMER_CREDIT_CONFLICT");
      }

    }

    const items = invoice.items as InvoiceItemData[];
    const groupedItems = new Map<string, { quantity: Prisma.Decimal; items: InvoiceItemData[] }>();
    for (const item of items) {
      if (!item.quantity.greaterThan(0)) throw new Error("INVALID_QUANTITY");
      const current = groupedItems.get(item.productId);
      if (current) {
        current.quantity = current.quantity.add(item.quantity);
        current.items.push(item);
      } else {
        groupedItems.set(item.productId, {
          quantity: new Prisma.Decimal(item.quantity),
          items: [item],
        });
      }
    }

    const purchaseCosts = new Map<string, bigint>();
    if (invoice.type === "PURCHASE") {
      const allocations = calculatePurchaseItemCosts(
        items,
        invoice.extraCosts,
        invoice.discount,
      );
      items.forEach((item, index) => purchaseCosts.set(item.id, allocations[index]));
    }

    logTxStep(requestId, invoiceId, "PRODUCT_LOOKUP_START", { 
      productIds: [...groupedItems.keys()],
      uniqueProductCount: groupedItems.size,
      totalLines: items.length,
      elapsedMs: Date.now() - txStart,
    });
    const productRows = await tx.product.findMany({
      where: { id: { in: [...groupedItems.keys()] }, businessId, isActive: true },
      select: { id: true, stock: true, averageCost: true, inventoryValue: true },
    });
    const productsById = new Map(productRows.map((product) => [product.id, product]));
    lastStage = "PRODUCT_LOOKUP_OK";
    logTxStep(requestId, invoiceId, "PRODUCT_LOOKUP_OK", { 
      durationMs: Date.now() - txStart, 
      elapsedMs: Date.now() - txStart,
      foundCount: productsById.size,
      requestedCount: groupedItems.size,
    });
    if (productsById.size !== groupedItems.size) throw new Error("PRODUCT_NOT_FOUND");

    // Prepare data for batch operations
    const productUpdates: Array<{
      productId: string;
      newStock: Prisma.Decimal;
      newAverageCost: Prisma.Decimal;
      newInventoryValue: bigint;
      expectedStock: Prisma.Decimal;
      expectedAverageCost: Prisma.Decimal;
      expectedInventoryValue: bigint;
    }> = [];

    const invoiceItemCostUpdates: Array<{
      id: string;
      costOfGoodsSold: bigint;
      costedQuantity: Prisma.Decimal;
    }> = [];

    const inventoryMovements: Array<{
      businessId: string;
      productId: string;
      invoiceId: string;
      type: "PURCHASE" | "SALE";
      quantity: Prisma.Decimal;
      totalCost: bigint;
      averageCost: Prisma.Decimal;
      description: string;
    }> = [];

    const backorders: Array<{
      businessId: string;
      invoiceId: string;
      invoiceItemId: string;
      productId: string;
      requested: Prisma.Decimal;
      fulfilled: Prisma.Decimal;
      outstanding: Prisma.Decimal;
      inventoryDeducted: boolean;
    }> = [];

    const purchaseReconcileData: Array<{
      movementId: string;
      productId: string;
    }> = [];

    for (const [productId, group] of groupedItems) {
      lastStage = `PRODUCT_ITERATION_START:${productId}`;
      logTxStep(requestId, invoiceId, "PRODUCT_ITERATION_START", { 
        productId, 
        elapsedMs: Date.now() - txStart,
      });
      
      const product = productsById.get(productId);
      if (!product) throw new Error("PRODUCT_NOT_FOUND");

      let newStock: Prisma.Decimal;
      let newInventoryValue: bigint;
      let newAverageCost: Prisma.Decimal;
      let totalCost: bigint;

      if (invoice.type === "PURCHASE") {
        totalCost = group.items.reduce(
          (sum, item) => sum + (purchaseCosts.get(item.id) ?? 0n),
          0n
        );
        const inventory = addInventoryStock(
          product.stock,
          product.inventoryValue,
          group.quantity,
          totalCost
        );
        newStock = inventory.stock;
        newInventoryValue = inventory.inventoryValue;
        newAverageCost = inventory.averageCost;
      } else {
        const available = product.stock.greaterThan(0)
          ? Prisma.Decimal.min(product.stock, group.quantity)
          : new Prisma.Decimal(0);
        newStock = product.stock.sub(group.quantity);
        const calculatedCost =
          available.equals(product.stock) && product.stock.greaterThan(0)
            ? product.inventoryValue
            : BigInt(product.averageCost.mul(available).toFixed(0, Prisma.Decimal.ROUND_HALF_UP));
        totalCost = calculatedCost > product.inventoryValue ? product.inventoryValue : calculatedCost;
        newInventoryValue = product.stock.greaterThan(0)
          ? product.inventoryValue - totalCost
          : 0n;
        newAverageCost = newStock.lessThanOrEqualTo(0)
          ? new Prisma.Decimal(0)
          : new Prisma.Decimal(newInventoryValue.toString()).div(newStock);

        let remainingForCost = available;
        const costedQuantities = group.items.map((item) => {
          const supplied = remainingForCost.greaterThan(0)
            ? Prisma.Decimal.min(item.quantity, remainingForCost)
            : new Prisma.Decimal(0);
          remainingForCost = remainingForCost.sub(supplied);
          return supplied;
        });
        const costWeights = costedQuantities.map((quantity) =>
          BigInt(quantity.mul(1_000_000).toFixed(0, Prisma.Decimal.ROUND_HALF_UP))
        );
        const itemCosts =
          totalCost === 0n
            ? group.items.map(() => 0n)
            : allocateInvoiceAmount(totalCost, costWeights);

        // Collect invoiceItem cost updates for batch
        for (let index = 0; index < group.items.length; index++) {
          invoiceItemCostUpdates.push({
            id: group.items[index].id,
            costOfGoodsSold: itemCosts[index],
            costedQuantity: costedQuantities[index],
          });
        }

        if (group.quantity.greaterThan(available)) {
          let remainingAvailable = available;
          for (const item of group.items) {
            const itemAvailable = remainingAvailable.greaterThan(0)
              ? Prisma.Decimal.min(item.quantity, remainingAvailable)
              : new Prisma.Decimal(0);
            remainingAvailable = remainingAvailable.sub(itemAvailable);
            const outstanding = item.quantity.sub(itemAvailable);
            if (outstanding.greaterThan(0)) {
              backorders.push({
                businessId,
                invoiceId: invoice.id,
                invoiceItemId: item.id,
                productId,
                requested: item.quantity,
                fulfilled: itemAvailable,
                outstanding,
                inventoryDeducted: true,
              });
            }
          }
        }
      }

      if (newInventoryValue > MAX_CURRENCY_RIAL || newInventoryValue < 0n) {
        throw new Error("INVENTORY_VALUE_OVERFLOW");
      }

      productUpdates.push({
        productId,
        newStock,
        newAverageCost,
        newInventoryValue,
        expectedStock: product.stock,
        expectedAverageCost: product.averageCost,
        expectedInventoryValue: product.inventoryValue,
      });

      if (group.quantity.greaterThan(0)) {
        inventoryMovements.push({
          businessId,
          productId,
          invoiceId: invoice.id,
          type: invoice.type === "PURCHASE" ? "PURCHASE" : "SALE",
          quantity: group.quantity,
          totalCost,
          averageCost: newAverageCost,
          description: `صدور فاکتور ${invoice.invoiceNumber}`,
        });
        if (invoice.type === "PURCHASE") {
          purchaseReconcileData.push({ movementId: "", productId }); // movementId will be filled after createMany
        }
      }
    }

    // Batch update invoiceItem costOfGoodsSold and costedQuantity (SALE only)
    if (invoiceItemCostUpdates.length > 0) {
      logTxStep(requestId, invoiceId, "INVOICEITEM_COST_UPDATE_START", { 
        count: invoiceItemCostUpdates.length,
        elapsedMs: Date.now() - txStart 
      });
      const updateStart = Date.now();
      
      // Build parameterized query with proper numeric casting for costedQuantity
      const caseCostOfGoodsSold = invoiceItemCostUpdates
        .map((u, idx) => `WHEN $${idx * 3 + 1} THEN $${idx * 3 + 2}`)
        .join(" ");
      const caseCostedQuantity = invoiceItemCostUpdates
        .map((u, idx) => `WHEN $${idx * 3 + 1} THEN $${idx * 3 + 3}::numeric`)
        .join(" ");
      const inClauseParams = invoiceItemCostUpdates.map((_, idx) => `$${idx * 3 + 1}`).join(", ");
      
      const sql = `
        UPDATE "InvoiceItem"
        SET 
          "costOfGoodsSold" = CASE "id" ${caseCostOfGoodsSold} END,
          "costedQuantity" = CASE "id" ${caseCostedQuantity} END
        WHERE "id" IN (${inClauseParams})
      `;
      
      const params = invoiceItemCostUpdates.flatMap(u => [u.id, u.costOfGoodsSold, u.costedQuantity.toString()]);
      
      const updateResult = await tx.$executeRawUnsafe(sql, ...params);
      
      // Verify all rows were updated
      if (Number(updateResult) !== invoiceItemCostUpdates.length) {
        throw new Error("INVOICEITEM_COST_UPDATE_COUNT_MISMATCH");
      }
      
      logTxStep(requestId, invoiceId, "INVOICEITEM_COST_UPDATE_OK", { 
        durationMs: Date.now() - updateStart,
        elapsedMs: Date.now() - txStart,
        count: invoiceItemCostUpdates.length,
      });
    }

    // Batch product updates with optimistic locking
    logTxStep(requestId, invoiceId, "PRODUCT_BATCH_UPDATE_START", { 
      count: productUpdates.length,
      elapsedMs: Date.now() - txStart 
    });
    const productUpdateStart = Date.now();
    
    for (const update of productUpdates) {
      const updated = await tx.product.updateMany({
        where: {
          id: update.productId,
          businessId,
          isActive: true,
          stock: update.expectedStock,
          averageCost: update.expectedAverageCost,
          inventoryValue: update.expectedInventoryValue,
        },
        data: { 
          stock: update.newStock, 
          averageCost: update.newAverageCost, 
          inventoryValue: update.newInventoryValue 
        },
      });
      if (updated.count !== 1) {
        const current = await tx.product.findUnique({
          where: { id: update.productId },
          select: { stock: true, averageCost: true, inventoryValue: true, isActive: true },
        });
        const expected = {
          stock: update.expectedStock.toString(),
          averageCost: update.expectedAverageCost.toString(),
          inventoryValue: update.expectedInventoryValue.toString(),
        };
        const actual = current
          ? {
              stock: current.stock.toString(),
              averageCost: current.averageCost.toString(),
              inventoryValue: current.inventoryValue.toString(),
              isActive: current.isActive,
            }
          : { reason: "product_not_found" };
        const diff = {
          stock: expected.stock !== actual.stock,
          averageCost: expected.averageCost !== actual.averageCost,
          inventoryValue: expected.inventoryValue !== actual.inventoryValue,
        };
        if (process.env.NODE_ENV !== "production") {
          console.error("[STOCK_CONFLICT][DIAG]", JSON.stringify({
            invoiceId: invoice.id,
            invoiceNumber: invoice.invoiceNumber,
            productId: update.productId,
            businessId,
            expected,
            actual,
            diff,
            newValues: {
              stock: update.newStock.toString(),
              averageCost: update.newAverageCost.toString(),
              inventoryValue: update.newInventoryValue.toString(),
            },
          }));
        }
        throw new Error("STOCK_CONFLICT");
      }
    }
    
    logTxStep(requestId, invoiceId, "PRODUCT_BATCH_UPDATE_OK", { 
      durationMs: Date.now() - productUpdateStart,
      elapsedMs: Date.now() - txStart,
      count: productUpdates.length,
    });
    lastStage = "PRODUCT_BATCH_UPDATE_OK";

    // Batch create inventory movements
    if (inventoryMovements.length > 0) {
      logTxStep(requestId, invoiceId, "MOVEMENT_BATCH_CREATE_START", { 
        count: inventoryMovements.length,
        elapsedMs: Date.now() - txStart 
      });
      const movementStart = Date.now();
      
      const createdMovements = await tx.inventoryMovement.createMany({
        data: inventoryMovements,
        skipDuplicates: false,
      });
      
      logTxStep(requestId, invoiceId, "MOVEMENT_BATCH_CREATE_OK", { 
        durationMs: Date.now() - movementStart,
        elapsedMs: Date.now() - txStart,
        count: createdMovements.count,
      });
      lastStage = "MOVEMENT_BATCH_CREATE_OK";
      
      // For PURCHASE, we need to reconcile backorders - fetch created movements to get IDs
      if (invoice.type === "PURCHASE" && purchaseReconcileData.length > 0) {
        // Fetch the created movements to get their IDs for reconciliation
        // Match by exact invoiceId, productId, type, quantity, totalCost to avoid picking up old movements
        for (const rec of purchaseReconcileData) {
          const movementData = inventoryMovements.find(m => m.productId === rec.productId);
          if (!movementData) continue;
          
          const createdMovement = await tx.inventoryMovement.findFirst({
            where: {
              invoiceId: invoice.id,
              productId: rec.productId,
              type: "PURCHASE",
              quantity: movementData.quantity,
              totalCost: movementData.totalCost,
            },
            orderBy: { createdAt: "desc" },
            select: { id: true },
          });
          
          if (createdMovement) {
            logTxStep(requestId, invoiceId, "RECONCILE_BACKORDERS_START", { 
              productId: rec.productId, 
              movementId: createdMovement.id,
              elapsedMs: Date.now() - txStart 
            });
            const reconcileStart = Date.now();
            await reconcileNegativeStockBackorders(tx, {
              id: createdMovement.id,
              businessId,
              productId: rec.productId,
              quantity: movementData.quantity,
              totalCost: movementData.totalCost,
              type: "PURCHASE",
            });
            logTxStep(requestId, invoiceId, "RECONCILE_BACKORDERS_OK", { 
              productId: rec.productId, 
              durationMs: Date.now() - reconcileStart,
              elapsedMs: Date.now() - txStart,
            });
          }
        }
      }
    }

    // Batch create backorders
    if (backorders.length > 0) {
      logTxStep(requestId, invoiceId, "BACKORDER_BATCH_CREATE_START", { 
        count: backorders.length,
        elapsedMs: Date.now() - txStart 
      });
      const backorderStart = Date.now();
      
      await tx.backorder.createMany({
        data: backorders,
        skipDuplicates: false,
      });
      
      logTxStep(requestId, invoiceId, "BACKORDER_BATCH_CREATE_OK", { 
        durationMs: Date.now() - backorderStart,
        elapsedMs: Date.now() - txStart,
        count: backorders.length,
      });
      lastStage = "BACKORDER_BATCH_CREATE_OK";
    }

    logTxStep(requestId, invoiceId, "INVOICE_STATUS_UPDATE_START", { 
      invoiceId: invoice.id, 
      elapsedMs: Date.now() - txStart 
    });
    const statusStart = Date.now();
    const issuedAt = new Date();
    const issued = await tx.invoice.updateMany({
      where: { id: invoice.id, businessId, status: "DRAFT" },
      data: { status: "ISSUED", issuedAt, costingRecordedAt: null },
    });
    logTxStep(requestId, invoiceId, "INVOICE_STATUS_UPDATE_OK", { 
      durationMs: Date.now() - statusStart,
      elapsedMs: Date.now() - txStart,
      count: issued.count,
    });
    lastStage = "INVOICE_STATUS_UPDATE_OK";
    if (issued.count !== 1) throw new Error("INVOICE_ALREADY_ISSUED");

    logTxStep(requestId, invoiceId, "PAYMENT_BATCH_ID_UPDATE_START", { 
      elapsedMs: Date.now() - txStart 
    });
    const batchStart = Date.now();
    await tx.payment.updateMany({
      where: {
        invoiceId: invoice.id,
        businessId,
        status: "PENDING",
        allocationBatchId: null,
      },
      data: { allocationBatchId: crypto.randomUUID() },
    });
    logTxStep(requestId, invoiceId, "PAYMENT_BATCH_ID_UPDATE_OK", { 
      durationMs: Date.now() - batchStart,
      elapsedMs: Date.now() - txStart,
    });
    lastStage = "PAYMENT_BATCH_ID_UPDATE_OK";

    logTxStep(requestId, invoiceId, "PAYMENT_STATUS_UPDATE_START", { 
      elapsedMs: Date.now() - txStart 
    });
    const paymentStart = Date.now();
    await tx.payment.updateMany({
      where: { invoiceId: invoice.id, businessId, status: "PENDING" },
      data: { status: "CONFIRMED" },
    });
    logTxStep(requestId, invoiceId, "PAYMENT_STATUS_UPDATE_OK", { 
      durationMs: Date.now() - paymentStart,
      elapsedMs: Date.now() - txStart,
    });
    lastStage = "PAYMENT_STATUS_UPDATE_OK";

    if (invoice.type === "SALE") {
      logTxStep(requestId, invoiceId, "COSTING_CHECK_START", { 
        elapsedMs: Date.now() - txStart 
      });
      const costingStart = Date.now();
      const issuedItems = await tx.invoiceItem.findMany({
        where: { invoiceId: invoice.id },
        select: { quantity: true, costedQuantity: true },
      });
      if (issuedItems.every((item) => item.costedQuantity.greaterThanOrEqualTo(item.quantity))) {
        await tx.invoice.updateMany({
          where: { id: invoice.id, businessId, status: "ISSUED" },
          data: { costingRecordedAt: issuedAt },
        });
      }
      logTxStep(requestId, invoiceId, "COSTING_CHECK_OK", { 
        durationMs: Date.now() - costingStart,
        elapsedMs: Date.now() - txStart,
        itemCount: issuedItems.length,
        fullyCosted: issuedItems.every((item) => item.costedQuantity.greaterThanOrEqualTo(item.quantity)),
      });
      lastStage = "COSTING_CHECK_OK";
    }

    logTxStep(requestId, invoiceId, "FINAL_INVOICE_LOOKUP_START", { 
      elapsedMs: Date.now() - txStart 
    });
    const finalStart = Date.now();
    const result = await tx.invoice.findUnique({
      where: { id: invoice.id },
      select: { id: true, invoiceNumber: true, type: true, status: true, issuedAt: true, total: true },
    });
    logTxStep(requestId, invoiceId, "FINAL_INVOICE_LOOKUP_OK", { 
      durationMs: Date.now() - finalStart,
      elapsedMs: Date.now() - txStart,
      totalDurationMs: Date.now() - txStart,
    });
    lastStage = "FINAL_INVOICE_LOOKUP_OK";

    logTxStep(requestId, invoiceId, "TX_COMPLETE", { 
      totalDurationMs: Date.now() - txStart,
      elapsedMs: Date.now() - txStart,
      invoiceNumber: result?.invoiceNumber,
      status: result?.status,
    });
    return result
      ? { ...result, customerCreditAppliedAmount }
      : null;
  } catch (error) {
    const elapsedMs = Date.now() - txStart;
    const err = error as Error & { code?: string; meta?: Record<string, unknown> };
    logTxStep(requestId, invoiceId, "TX_ERROR", {
      elapsedMs,
      lastStage,
      errorName: err?.name ?? "Unknown",
      errorMessage: err?.message ?? String(error),
      errorCode: err?.code ?? undefined,
      errorMeta: err?.meta ?? undefined,
      errorStack: err?.stack ?? undefined,
    });
    throw error;
  }
}