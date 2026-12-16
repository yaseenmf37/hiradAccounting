-- Stage 3: multi-invoice payment groups + payment discount.
-- Backward compatible: existing Payment rows keep paymentGroupId = NULL and
-- discountAmount = 0, so historical payments, balances and cashflow sums are
-- unchanged. paymentGroupId is independent from allocationBatchId, which keeps
-- its existing meaning (payment batches attached to a single invoice).

ALTER TABLE "Payment" ADD COLUMN "paymentGroupId" TEXT;
ALTER TABLE "Payment" ADD COLUMN "paymentGroupOrder" INTEGER;
ALTER TABLE "Payment" ADD COLUMN "discountAmount" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "Payment"
  ADD CONSTRAINT "Payment_discountAmount_nonnegative"
  CHECK ("discountAmount" >= 0);
ALTER TABLE "Payment"
  ADD CONSTRAINT "Payment_paymentGroupOrder_consistent"
  CHECK (
    ("paymentGroupId" IS NULL AND "paymentGroupOrder" IS NULL)
    OR (
      "paymentGroupId" IS NOT NULL
      AND "paymentGroupOrder" IS NOT NULL
      AND "paymentGroupOrder" >= 0
      AND "invoiceId" IS NOT NULL
    )
  );

CREATE UNIQUE INDEX "Payment_businessId_paymentGroupId_paymentGroupOrder_key"
  ON "Payment"("businessId", "paymentGroupId", "paymentGroupOrder");
CREATE UNIQUE INDEX "Payment_businessId_paymentGroupId_invoiceId_key"
  ON "Payment"("businessId", "paymentGroupId", "invoiceId");
