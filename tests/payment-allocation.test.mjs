import assert from "node:assert/strict";
import { test } from "node:test";
import {
  allocatePaymentAcrossInvoices,
  calculateInvoiceBalance,
  groupPaymentRowsMatchOrder,
} from "../src/lib/payment-allocation.ts";

const invoiceBalances = [
  { id: "invoice-a", balance: 80n },
  { id: "invoice-b", balance: 130n },
  { id: "invoice-c", balance: 40n },
];

test("payment allocation follows selected order and leaves later invoices outstanding", () => {
  const result = allocatePaymentAcrossInvoices(invoiceBalances, 100n, 0n);

  assert.deepEqual(
    result.allocations.map(({ cashAmount, balanceAfterClearance }) => [
      cashAmount,
      balanceAfterClearance,
    ]),
    [[80n, 0n], [20n, 110n], [0n, 40n]],
  );
  assert.equal(result.unallocatedCash, 0n);
});

test("payment and discount allocation exactly settle balances in order", () => {
  const result = allocatePaymentAcrossInvoices(invoiceBalances, 200n, 50n);

  assert.deepEqual(
    result.allocations.map(({ cashAmount, discountAmount, balanceAfterClearance }) => [
      cashAmount,
      discountAmount,
      balanceAfterClearance,
    ]),
    [[80n, 0n, 0n], [120n, 10n, 0n], [0n, 40n, 0n]],
  );
  assert.equal(result.unallocatedCash, 0n);
  assert.equal(result.unallocatedDiscount, 0n);
});

test("overpayment is returned as unallocated instead of being silently assigned", () => {
  const result = allocatePaymentAcrossInvoices(invoiceBalances, 260n, 0n);

  assert.equal(
    result.allocations.reduce((sum, allocation) => sum + allocation.cashAmount, 0n),
    250n,
  );
  assert.equal(result.unallocatedCash, 10n);
});

test("discount exceeding the remaining invoice balance stays explicitly unallocated", () => {
  const result = allocatePaymentAcrossInvoices(
    [{ id: "invoice-a", balance: 100n }],
    20n,
    90n,
  );

  assert.equal(result.allocations[0].discountAmount, 80n);
  assert.equal(result.allocations[0].balanceAfterClearance, 0n);
  assert.equal(result.unallocatedDiscount, 10n);
});

test("invoice balance includes only confirmed cleared payments and discounts", () => {
  const clearedAt = new Date("2026-12-15T00:00:00.000Z");
  const balance = calculateInvoiceBalance(1_000n, 100n, [
    {
      amount: 400n,
      discountAmount: 50n,
      method: "CASH",
      checkClearedAt: null,
      status: "CONFIRMED",
    },
    {
      amount: 300n,
      discountAmount: 40n,
      method: "CHECK",
      checkClearedAt: null,
      status: "CONFIRMED",
    },
    {
      amount: 100n,
      discountAmount: 10n,
      method: "CHECK",
      checkClearedAt: clearedAt,
      status: "CONFIRMED",
    },
    {
      amount: 20n,
      discountAmount: 5n,
      method: "CASH",
      checkClearedAt: null,
      status: "CANCELLED",
    },
    {
      amount: 10n,
      discountAmount: 2n,
      method: "LEDGER",
      checkClearedAt: null,
      status: "CONFIRMED",
    },
  ]);

  assert.equal(balance, 340n);
});

test("invalid negative allocations are rejected", () => {
  assert.throws(
    () => allocatePaymentAcrossInvoices(invoiceBalances, -1n, 0n),
    { message: "INVALID_PAYMENT_ALLOCATION" },
  );
  assert.throws(
    () => allocatePaymentAcrossInvoices([{ id: "bad", balance: -1n }], 0n, 0n),
    { message: "INVALID_PAYMENT_ALLOCATION" },
  );
});

test("reordered invoice rows cannot be mistaken for an idempotent replay", () => {
  const rows = [
    { id: "row-0", invoiceId: "invoice-a", paymentGroupId: "group-1" },
    { id: "row-1", invoiceId: "invoice-b", paymentGroupId: "group-1" },
  ];

  assert.equal(
    groupPaymentRowsMatchOrder(
      rows,
      "group-1",
      ["row-0", "row-1"],
      ["invoice-a", "invoice-b"],
    ),
    true,
  );
  assert.equal(
    groupPaymentRowsMatchOrder(
      rows,
      "group-1",
      ["row-0", "row-1"],
      ["invoice-b", "invoice-a"],
    ),
    false,
  );
  assert.equal(
    groupPaymentRowsMatchOrder(
      rows,
      "group-2",
      ["row-0", "row-1"],
      ["invoice-a", "invoice-b"],
    ),
    false,
  );
});
