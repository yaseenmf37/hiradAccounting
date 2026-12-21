export type PaymentAllocationInput = {
  id: string;
  balance: bigint;
};

export type PaymentAllocation = PaymentAllocationInput & {
  cashAmount: bigint;
  discountAmount: bigint;
  balanceAfterClearance: bigint;
};

export function groupPaymentRowsMatchOrder(
  rows: Array<{
    id: string;
    invoiceId: string | null;
    paymentGroupId: string | null;
  }>,
  paymentGroupId: string,
  rowIds: string[],
  invoiceIds: string[],
) {
  return rows.every((row) => {
    const index = rowIds.indexOf(row.id);
    return (
      index >= 0 &&
      row.invoiceId === invoiceIds[index] &&
      row.paymentGroupId === paymentGroupId
    );
  });
}

export function allocatePaymentAcrossInvoices(
  invoices: PaymentAllocationInput[],
  amount: bigint,
  discountAmount: bigint,
) {
  if (amount < 0n || discountAmount < 0n || invoices.some((invoice) => invoice.balance < 0n)) {
    throw new Error("INVALID_PAYMENT_ALLOCATION");
  }

  let remainingCash = amount;
  let remainingDiscount = discountAmount;
  const allocations: PaymentAllocation[] = invoices.map((invoice) => {
    const cashAmount = invoice.balance < remainingCash ? invoice.balance : remainingCash;
    const afterCash = invoice.balance - cashAmount;
    const invoiceDiscount = afterCash < remainingDiscount ? afterCash : remainingDiscount;
    remainingCash -= cashAmount;
    remainingDiscount -= invoiceDiscount;
    return {
      ...invoice,
      cashAmount,
      discountAmount: invoiceDiscount,
      balanceAfterClearance: afterCash - invoiceDiscount,
    };
  });

  return {
    allocations,
    unallocatedCash: remainingCash,
    unallocatedDiscount: remainingDiscount,
  };
}

export function getCreditedPaymentAmount(payment: {
  amount: bigint;
  discountAmount?: bigint;
  method: string;
  checkClearedAt: Date | null;
  status?: string;
}) {
  if (
    payment.status === "CANCELLED" ||
    payment.status === "PENDING" ||
    payment.method === "LEDGER" ||
    (payment.method === "CHECK" && payment.checkClearedAt === null)
  ) {
    return 0n;
  }
  return payment.amount + (payment.discountAmount ?? 0n);
}

export function calculateInvoiceBalance(
  total: bigint,
  returnsAmount: bigint,
  payments: Array<{
    amount: bigint;
    discountAmount?: bigint;
    method: string;
    checkClearedAt: Date | null;
    status?: string;
  }>,
  creditAppliedAmount = 0n,
) {
  if (creditAppliedAmount < 0n) {
    throw new Error("INVALID_CUSTOMER_CREDIT_ALLOCATION");
  }
  return total - returnsAmount - payments.reduce(
    (sum, payment) => sum + getCreditedPaymentAmount(payment),
    0n,
  ) - creditAppliedAmount;
}

export function getInvoiceCreditCapacity(
  total: bigint,
  settledAmount: bigint,
  pendingCheckAmount: bigint,
) {
  if (total < 0n || settledAmount < 0n || pendingCheckAmount < 0n) {
    throw new Error("INVALID_CUSTOMER_CREDIT_ALLOCATION");
  }
  const capacity = total - settledAmount - pendingCheckAmount;
  return capacity > 0n ? capacity : 0n;
}

export function isCheckClearanceWithinInvoiceTotal(input: {
  total: bigint;
  returnsAmount: bigint;
  settledPaymentAmount: bigint;
  checkAmount: bigint;
  appliedCreditAmount: bigint;
  pendingCreditAmount: bigint;
}) {
  if (Object.values(input).some((amount) => amount < 0n)) {
    throw new Error("INVALID_CUSTOMER_CREDIT_ALLOCATION");
  }
  return (
    input.settledPaymentAmount +
      input.checkAmount -
      input.pendingCreditAmount +
      input.appliedCreditAmount +
      input.returnsAmount <=
    input.total
  );
}
