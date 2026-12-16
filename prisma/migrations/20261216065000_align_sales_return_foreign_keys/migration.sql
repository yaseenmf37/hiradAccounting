ALTER TABLE "InventoryMovement"
  RENAME CONSTRAINT "InventoryMovement_salesReturnId_fkey"
  TO "InventoryMovement_salesReturnId_businessId_fkey";

ALTER TABLE "Payment"
  RENAME CONSTRAINT "Payment_salesReturnId_fkey"
  TO "Payment_salesReturnId_businessId_fkey";

ALTER TABLE "SalesReturn"
  RENAME CONSTRAINT "SalesReturn_invoiceId_fkey"
  TO "SalesReturn_invoiceId_businessId_fkey";

ALTER TABLE "SalesReturnItem"
  RENAME CONSTRAINT "SalesReturnItem_invoiceItemId_fkey"
  TO "SalesReturnItem_invoiceItemId_invoiceId_productId_fkey";

ALTER TABLE "SalesReturnItem"
  RENAME CONSTRAINT "SalesReturnItem_productId_fkey"
  TO "SalesReturnItem_productId_businessId_fkey";

ALTER TABLE "SalesReturnItem"
  RENAME CONSTRAINT "SalesReturnItem_salesReturnId_fkey"
  TO "SalesReturnItem_salesReturnId_businessId_invoiceId_fkey";
