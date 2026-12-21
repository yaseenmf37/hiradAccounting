CREATE TYPE "CustomerCreditStatus" AS ENUM (
  'PENDING',
  'ACTIVE',
  'PARTIAL',
  'USED',
  'REVERSED'
);

CREATE TYPE "CustomerCreditApplicationStatus" AS ENUM (
  'ACTIVE',
  'REVERSED'
);

CREATE UNIQUE INDEX "Contact_id_businessId_key"
  ON "Contact"("id", "businessId");

CREATE UNIQUE INDEX "Payment_id_businessId_key"
  ON "Payment"("id", "businessId");

CREATE TABLE "CustomerCredit" (
  "id" TEXT NOT NULL,
  "businessId" TEXT NOT NULL,
  "contactId" TEXT NOT NULL,
  "sourceKey" TEXT NOT NULL,
  "sourceInvoiceId" TEXT,
  "sourcePaymentId" TEXT,
  "sourceSalesReturnId" TEXT,
  "amount" BIGINT NOT NULL,
  "availableAmount" BIGINT NOT NULL,
  "status" "CustomerCreditStatus" NOT NULL DEFAULT 'ACTIVE',
  "reversedAt" TIMESTAMP(3),
  "reversalReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "CustomerCredit_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CustomerCredit_amount_check" CHECK ("amount" > 0),
  CONSTRAINT "CustomerCredit_availableAmount_check"
    CHECK ("availableAmount" >= 0 AND "availableAmount" <= "amount")
);

CREATE TABLE "CustomerCreditApplication" (
  "id" TEXT NOT NULL,
  "businessId" TEXT NOT NULL,
  "contactId" TEXT NOT NULL,
  "creditId" TEXT NOT NULL,
  "invoiceId" TEXT NOT NULL,
  "amount" BIGINT NOT NULL,
  "status" "CustomerCreditApplicationStatus" NOT NULL DEFAULT 'ACTIVE',
  "reversedAt" TIMESTAMP(3),
  "reversalReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "CustomerCreditApplication_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CustomerCreditApplication_amount_check" CHECK ("amount" > 0)
);

CREATE UNIQUE INDEX "CustomerCredit_businessId_sourceKey_key"
  ON "CustomerCredit"("businessId", "sourceKey");
CREATE UNIQUE INDEX "CustomerCredit_id_businessId_key"
  ON "CustomerCredit"("id", "businessId");
CREATE INDEX "CustomerCredit_businessId_contactId_status_createdAt_idx"
  ON "CustomerCredit"("businessId", "contactId", "status", "createdAt");
CREATE INDEX "CustomerCredit_businessId_sourcePaymentId_idx"
  ON "CustomerCredit"("businessId", "sourcePaymentId");
CREATE INDEX "CustomerCredit_businessId_sourceInvoiceId_idx"
  ON "CustomerCredit"("businessId", "sourceInvoiceId");
CREATE INDEX "CustomerCredit_businessId_sourceSalesReturnId_idx"
  ON "CustomerCredit"("businessId", "sourceSalesReturnId");

CREATE UNIQUE INDEX "CustomerCreditApplication_businessId_creditId_invoiceId_key"
  ON "CustomerCreditApplication"("businessId", "creditId", "invoiceId");
CREATE UNIQUE INDEX "CustomerCreditApplication_id_businessId_key"
  ON "CustomerCreditApplication"("id", "businessId");
CREATE INDEX "CustomerCreditApplication_businessId_invoiceId_status_idx"
  ON "CustomerCreditApplication"("businessId", "invoiceId", "status");
CREATE INDEX "CustomerCreditApplication_businessId_contactId_status_createdAt_idx"
  ON "CustomerCreditApplication"("businessId", "contactId", "status", "createdAt");

ALTER TABLE "CustomerCredit"
  ADD CONSTRAINT "CustomerCredit_businessId_fkey"
  FOREIGN KEY ("businessId") REFERENCES "Business"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CustomerCredit"
  ADD CONSTRAINT "CustomerCredit_contactId_businessId_fkey"
  FOREIGN KEY ("contactId", "businessId") REFERENCES "Contact"("id", "businessId")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CustomerCredit"
  ADD CONSTRAINT "CustomerCredit_sourceInvoiceId_businessId_fkey"
  FOREIGN KEY ("sourceInvoiceId", "businessId") REFERENCES "Invoice"("id", "businessId")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CustomerCredit"
  ADD CONSTRAINT "CustomerCredit_sourcePaymentId_businessId_fkey"
  FOREIGN KEY ("sourcePaymentId", "businessId") REFERENCES "Payment"("id", "businessId")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CustomerCredit"
  ADD CONSTRAINT "CustomerCredit_sourceSalesReturnId_businessId_fkey"
  FOREIGN KEY ("sourceSalesReturnId", "businessId") REFERENCES "SalesReturn"("id", "businessId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CustomerCreditApplication"
  ADD CONSTRAINT "CustomerCreditApplication_businessId_fkey"
  FOREIGN KEY ("businessId") REFERENCES "Business"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CustomerCreditApplication"
  ADD CONSTRAINT "CustomerCreditApplication_contactId_businessId_fkey"
  FOREIGN KEY ("contactId", "businessId") REFERENCES "Contact"("id", "businessId")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CustomerCreditApplication"
  ADD CONSTRAINT "CustomerCreditApplication_creditId_businessId_fkey"
  FOREIGN KEY ("creditId", "businessId") REFERENCES "CustomerCredit"("id", "businessId")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CustomerCreditApplication"
  ADD CONSTRAINT "CustomerCreditApplication_invoiceId_businessId_fkey"
  FOREIGN KEY ("invoiceId", "businessId") REFERENCES "Invoice"("id", "businessId")
  ON DELETE RESTRICT ON UPDATE CASCADE;
