import { CustomerCreditStatus, Prisma } from "@prisma/client";

type CreditAllocationInput = {
  id: string;
  availableAmount: bigint;
};

export function calculateSalesReturnCredit(
  returnAmount: bigint,
  balanceDueBeforeReturn: bigint,
  refundAmount: bigint,
) {
  if (returnAmount < 0n || refundAmount < 0n) {
    throw new Error("INVALID_CUSTOMER_CREDIT_ALLOCATION");
  }
  const outstandingBalance = balanceDueBeforeReturn > 0n
    ? balanceDueBeforeReturn
    : 0n;
  const maximumRefund = returnAmount > outstandingBalance
    ? returnAmount - outstandingBalance
    : 0n;
  if (refundAmount > maximumRefund) {
    throw new Error("REFUND_EXCEEDS_COLLECTED_RETURN");
  }
  const remainingReturnValue = returnAmount - outstandingBalance - refundAmount;
  return remainingReturnValue > 0n ? remainingReturnValue : 0n;
}

export function allocateCustomerCreditFIFO(
  credits: CreditAllocationInput[],
  requestedAmount: bigint,
) {
  if (requestedAmount < 0n || credits.some((credit) => credit.availableAmount < 0n)) {
    throw new Error("INVALID_CUSTOMER_CREDIT_ALLOCATION");
  }

  let remaining = requestedAmount;
  const allocations = credits.flatMap((credit) => {
    const amount = credit.availableAmount < remaining
      ? credit.availableAmount
      : remaining;
    remaining -= amount;
    return amount > 0n ? [{ creditId: credit.id, amount }] : [];
  });

  return {
    allocations,
    allocatedAmount: requestedAmount - remaining,
    unallocatedAmount: remaining,
  };
}

export async function lockCustomerCreditContact(
  tx: Prisma.TransactionClient,
  businessId: string,
  contactId: string,
) {
  const contacts = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id"
    FROM "Contact"
    WHERE "id" = ${contactId} AND "businessId" = ${businessId}
    FOR UPDATE
  `;
  if (!contacts[0]) throw new Error("CONTACT_NOT_FOUND");
}

export async function getAvailableCustomerCredit(
  tx: Prisma.TransactionClient,
  businessId: string,
  contactId: string,
) {
  const result = await tx.customerCredit.aggregate({
    where: {
      businessId,
      contactId,
      status: { in: [CustomerCreditStatus.ACTIVE, CustomerCreditStatus.PARTIAL] },
    },
    _sum: { availableAmount: true },
  });
  return result._sum.availableAmount ?? 0n;
}

export async function getInvoiceCreditAppliedAmount(
  tx: Prisma.TransactionClient,
  businessId: string,
  invoiceId: string,
) {
  const result = await tx.customerCreditApplication.aggregate({
    where: { businessId, invoiceId, status: "ACTIVE" },
    _sum: { amount: true },
  });
  return result._sum.amount ?? 0n;
}

export async function createCustomerCredit(
  tx: Prisma.TransactionClient,
  input: {
    businessId: string;
    contactId: string;
    sourceKey: string;
    sourceInvoiceId?: string | null;
    sourcePaymentId?: string | null;
    sourceSalesReturnId?: string | null;
    amount: bigint;
    available: boolean;
  },
) {
  if (input.amount <= 0n) return null;

  await lockCustomerCreditContact(tx, input.businessId, input.contactId);
  const sourceInvoiceId = input.sourceInvoiceId ?? null;
  const sourcePaymentId = input.sourcePaymentId ?? null;
  const sourceSalesReturnId = input.sourceSalesReturnId ?? null;
  const existing = await tx.customerCredit.findUnique({
    where: {
      businessId_sourceKey: {
        businessId: input.businessId,
        sourceKey: input.sourceKey,
      },
    },
  });
  if (existing) {
    if (
      existing.contactId !== input.contactId ||
      existing.sourceInvoiceId !== sourceInvoiceId ||
      existing.sourcePaymentId !== sourcePaymentId ||
      existing.sourceSalesReturnId !== sourceSalesReturnId ||
      existing.amount !== input.amount
    ) {
      throw new Error("CUSTOMER_CREDIT_IDEMPOTENCY_CONFLICT");
    }
    return existing;
  }

  return tx.customerCredit.create({
    data: {
      businessId: input.businessId,
      contactId: input.contactId,
      sourceKey: input.sourceKey,
      sourceInvoiceId,
      sourcePaymentId,
      sourceSalesReturnId,
      amount: input.amount,
      availableAmount: input.available ? input.amount : 0n,
      status: input.available ? "ACTIVE" : "PENDING",
    },
  });
}

export async function applyCustomerCreditToInvoice(
  tx: Prisma.TransactionClient,
  input: {
    businessId: string;
    contactId: string;
    invoiceId: string;
    maximumAmount: bigint;
  },
) {
  if (input.maximumAmount <= 0n) return 0n;
  await lockCustomerCreditContact(tx, input.businessId, input.contactId);
  const credits = await tx.customerCredit.findMany({
    where: {
      businessId: input.businessId,
      contactId: input.contactId,
      status: { in: [CustomerCreditStatus.ACTIVE, CustomerCreditStatus.PARTIAL] },
      availableAmount: { gt: 0n },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, availableAmount: true, amount: true },
  });
  const allocation = allocateCustomerCreditFIFO(credits, input.maximumAmount);
  const creditsById = new Map(credits.map((credit) => [credit.id, credit]));

  for (const row of allocation.allocations) {
    const credit = creditsById.get(row.creditId);
    if (!credit) throw new Error("CUSTOMER_CREDIT_NOT_FOUND");
    const availableAmount = credit.availableAmount - row.amount;
    const update = await tx.customerCredit.updateMany({
      where: {
        id: credit.id,
        businessId: input.businessId,
        contactId: input.contactId,
        status: { in: [CustomerCreditStatus.ACTIVE, CustomerCreditStatus.PARTIAL] },
        availableAmount: credit.availableAmount,
      },
      data: {
        availableAmount,
        status: availableAmount === 0n ? "USED" : "PARTIAL",
      },
    });
    if (update.count !== 1) throw new Error("CUSTOMER_CREDIT_CONFLICT");
    await tx.customerCreditApplication.create({
      data: {
        businessId: input.businessId,
        contactId: input.contactId,
        creditId: credit.id,
        invoiceId: input.invoiceId,
        amount: row.amount,
      },
    });
  }

  return allocation.allocatedAmount;
}

export async function activateCreditsForPayments(
  tx: Prisma.TransactionClient,
  businessId: string,
  paymentIds: string[],
) {
  if (paymentIds.length === 0) return;
  const credits = await tx.customerCredit.findMany({
    where: {
      businessId,
      sourcePaymentId: { in: paymentIds },
      status: "PENDING",
    },
  });
  const contactIds = [...new Set(credits.map((credit) => credit.contactId))].sort();
  for (const contactId of contactIds) {
    await lockCustomerCreditContact(tx, businessId, contactId);
  }
  for (const credit of credits) {
    await tx.customerCredit.updateMany({
      where: { id: credit.id, businessId, status: "PENDING" },
      data: {
        status: credit.availableAmount === 0n ? "ACTIVE" : "PARTIAL",
        availableAmount: credit.amount,
      },
    });
  }
}

async function reverseApplications(
  tx: Prisma.TransactionClient,
  applications: Array<{
    id: string;
    creditId: string;
    contactId: string;
    amount: bigint;
  }>,
  businessId: string,
  reason: string,
  reversedAt: Date,
) {
  if (applications.length === 0) return;
  const creditIds = [...new Set(applications.map((application) => application.creditId))];
  const credits = await tx.customerCredit.findMany({
    where: { businessId, id: { in: creditIds } },
  });
  const creditsById = new Map(credits.map((credit) => [credit.id, credit]));
  for (const application of applications) {
    const updated = await tx.customerCreditApplication.updateMany({
      where: { id: application.id, businessId, status: "ACTIVE" },
      data: {
        status: "REVERSED",
        reversedAt,
        reversalReason: reason,
      },
    });
    if (updated.count !== 1) throw new Error("CUSTOMER_CREDIT_APPLICATION_CONFLICT");

    const credit = creditsById.get(application.creditId);
    if (!credit || credit.status === "REVERSED") continue;
    const availableAmount = credit.availableAmount + application.amount;
    const creditUpdate = await tx.customerCredit.updateMany({
      where: {
        id: credit.id,
        businessId,
        status: { not: "REVERSED" },
        availableAmount: credit.availableAmount,
      },
      data: {
        availableAmount,
        status: availableAmount === credit.amount ? "ACTIVE" : "PARTIAL",
      },
    });
    if (creditUpdate.count !== 1) throw new Error("CUSTOMER_CREDIT_CONFLICT");
    creditsById.set(credit.id, { ...credit, availableAmount });
  }
}

export async function reverseApplicationsForInvoice(
  tx: Prisma.TransactionClient,
  businessId: string,
  invoiceId: string,
  reason: string,
) {
  const applications = await tx.customerCreditApplication.findMany({
    where: { businessId, invoiceId, status: "ACTIVE" },
    select: { id: true, creditId: true, contactId: true, amount: true },
  });
  const contactIds = [...new Set(applications.map((application) => application.contactId))].sort();
  for (const contactId of contactIds) {
    await lockCustomerCreditContact(tx, businessId, contactId);
  }
  await reverseApplications(tx, applications, businessId, reason, new Date());
}

export async function reverseCreditsForPayments(
  tx: Prisma.TransactionClient,
  businessId: string,
  paymentIds: string[],
  reason: string,
) {
  if (paymentIds.length === 0) return;
  const credits = await tx.customerCredit.findMany({
    where: {
      businessId,
      sourcePaymentId: { in: paymentIds },
      status: { not: "REVERSED" },
    },
  });
  if (credits.length === 0) return;
  const contactIds = [...new Set(credits.map((credit) => credit.contactId))].sort();
  for (const contactId of contactIds) {
    await lockCustomerCreditContact(tx, businessId, contactId);
  }
  const applications = await tx.customerCreditApplication.findMany({
    where: {
      businessId,
      creditId: { in: credits.map((credit) => credit.id) },
      status: "ACTIVE",
    },
    select: { id: true, creditId: true, contactId: true, amount: true },
  });
  const reversedAt = new Date();
  await reverseApplications(tx, applications, businessId, reason, reversedAt);
  await tx.customerCredit.updateMany({
    where: {
      businessId,
      id: { in: credits.map((credit) => credit.id) },
      status: { not: "REVERSED" },
    },
    data: {
      status: "REVERSED",
      availableAmount: 0n,
      reversedAt,
      reversalReason: reason,
    },
  });
}

export async function issueDetachedPaymentCredit(
  tx: Prisma.TransactionClient,
  input: {
    businessId: string;
    contactId: string | null;
    invoiceId: string;
    paymentId: string;
    paymentAmount: bigint;
    method: string;
    checkClearedAt: Date | null;
    existingCredits: Array<{ amount: bigint; status: string }>;
  },
) {
  if (!input.contactId || input.paymentAmount <= 0n || input.method === "LEDGER") return;
  const activeCreditAmount = input.existingCredits
    .filter((credit) => credit.status !== "REVERSED")
    .reduce((sum, credit) => sum + credit.amount, 0n);
  const additionalAmount = input.paymentAmount - activeCreditAmount;
  if (additionalAmount <= 0n) return;
  await createCustomerCredit(tx, {
    businessId: input.businessId,
    contactId: input.contactId,
    sourceKey: `${input.paymentId}:detached:${input.invoiceId}`,
    sourceInvoiceId: input.invoiceId,
    sourcePaymentId: input.paymentId,
    amount: additionalAmount,
    available: input.method !== "CHECK" || input.checkClearedAt !== null,
  });
}
