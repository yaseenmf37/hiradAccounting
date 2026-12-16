-- AlterTable: nullable historical snapshots on return items.
-- Historical rows intentionally remain NULL: their product names and SKUs
-- were never recorded, so current product metadata must not be presented as
-- an exact snapshot. Existing read paths retain their legacy fallbacks.
ALTER TABLE "PurchaseReturnItem" ADD COLUMN "productName" TEXT;
ALTER TABLE "PurchaseReturnItem" ADD COLUMN "productSku" TEXT;
ALTER TABLE "PurchaseReturnItem" ADD COLUMN "unitPrice" BIGINT;

ALTER TABLE "SalesReturnItem" ADD COLUMN "productName" TEXT;
ALTER TABLE "SalesReturnItem" ADD COLUMN "productSku" TEXT;
ALTER TABLE "SalesReturnItem" ADD COLUMN "unitPrice" BIGINT;
