import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  buildOfflineLedgerResponse,
  buildOfflineContactInvoicesResponse,
  canonicalLedgerSignedAmount,
  calculateCanonicalLedgerSummary,
  calculateCanonicalLedgerRunningPage,
  validateOfflineLedgerPageChain,
  validateOfflineContactInvoicePageChain,
} from "../src/lib/offline-ledger.ts";
import { filterOfflineReturnsByDate } from "../src/lib/offline-return-filters.ts";

const entries = [
  {
    id: "invoice-1",
    kind: "INVOICE",
    date: "2026-01-10T10:00:00.000Z",
    title: "فاکتور فروش",
    reference: "INV-1",
    direction: "DEBIT",
    amount: "1000",
    description: null,
    balance: "1000",
    signedAmount: "1000",
  },
  {
    id: "payment-1",
    kind: "PAYMENT",
    date: "2026-01-11T10:00:00.000Z",
    title: "دریافت وجه",
    reference: "INV-1",
    direction: "CREDIT",
    amount: "400",
    description: null,
    balance: "600",
    signedAmount: "-400",
    paymentMethod: "CASH",
  },
  {
    id: "sales-return-1",
    kind: "SALES_RETURN",
    date: "2026-01-12T10:00:00.000Z",
    title: "مرجوعی فروش",
    reference: "RT-1",
    direction: "CREDIT",
    amount: "200",
    description: null,
    balance: "400",
    signedAmount: "-200",
  },
  {
    id: "check-1",
    kind: "PAYMENT",
    date: "2026-01-13T10:00:00.000Z",
    title: "دریافت وجه",
    reference: "INV-1",
    direction: "INFO",
    amount: "300",
    description: null,
    balance: "400",
    signedAmount: "0",
    paymentMethod: "CHECK",
  },
  {
    id: "credit-1",
    kind: "CUSTOMER_CREDIT",
    date: "2026-01-14T10:00:00.000Z",
    title: "اعتبار حاصل از پرداخت اضافه",
    reference: null,
    direction: "INFO",
    amount: "100",
    description: "وضعیت اعتبار: ACTIVE",
    balance: "400",
    signedAmount: "0",
  },
];

test("offline ledger rebuilds canonical running balance and handles uncleared checks", () => {
  const response = buildOfflineLedgerResponse(
    [{ entries, summary: {}, customerCredit: { availableAmount: "100" } }],
    { contactId: "contact-1", limit: 50 },
  );

  assert.equal(response.offlineIncomplete, undefined);
  assert.equal(response.summary.balance, "400");
  assert.equal(response.summary.totalDebit, "1000");
  assert.equal(response.summary.totalCredit, "600");
  assert.equal(response.customerCredit.availableAmount, "100");
  assert.equal(response.entries.find((entry) => entry.id === "check-1").balance, "400");
});

test("offline ledger date and cursor pagination remain based on complete snapshots", () => {
  const payloads = [{ entries, summary: {}, nextCursor: null }];
  const ranged = buildOfflineLedgerResponse(payloads, {
    contactId: "contact-1",
    limit: 2,
    startDate: "2026-01-11",
    endDate: "2026-01-13",
  });
  assert.equal(ranged.summary.openingBalance, "1000");
  assert.equal(ranged.summary.balance, "400");
  assert.equal(ranged.entries.length, 2);
  assert.ok(ranged.nextCursor);

  const paged = buildOfflineLedgerResponse(payloads, {
    contactId: "contact-1",
    limit: 2,
    cursor: ranged.nextCursor,
  });
  assert.equal(paged.offlineIncomplete, undefined);
  assert.equal(paged.entries.length, 2);
});

test("offline ledger marks missing snapshots incomplete and never fabricates a balance", () => {
  const response = buildOfflineLedgerResponse([], {
    contactId: "contact-1",
  });
  assert.equal(response.offlineIncomplete, true);
  assert.equal(response.summary, undefined);
});

test("offline invoice settlement filters use server-provided balanceDue", () => {
  const payloads = [{
    invoices: [
      { id: "invoice-1", invoiceDate: "2026-01-10T10:00:00.000Z", balanceDue: "0" },
      { id: "invoice-2", invoiceDate: "2026-01-11T10:00:00.000Z", balanceDue: "500" },
    ],
  }];
  const settled = buildOfflineContactInvoicesResponse(payloads, {
    settlement: "settled",
  });
  const outstanding = buildOfflineContactInvoicesResponse(payloads, {
    settlement: "outstanding",
  });
  assert.equal(settled.invoices.length, 1);
  assert.equal(settled.invoices[0].id, "invoice-1");
  assert.equal(outstanding.invoices.length, 1);
  assert.equal(outstanding.invoices[0].id, "invoice-2");
});

test("a complete empty contact invoice page is a valid empty result", () => {
  const response = buildOfflineContactInvoicesResponse(
    [{ invoices: [], nextCursor: null }],
    { settlement: "all" },
  );
  assert.deepEqual(response, { invoices: [], nextCursor: null });
});

test("missing signedAmount makes ledger snapshot incomplete", () => {
  const incompleteEntry = entries.map((entry) => {
    const { signedAmount: _signedAmount, ...rest } = entry;
    return rest;
  });
  const response = buildOfflineLedgerResponse(
    [{ entries: incompleteEntry }],
    { contactId: "contact-1" },
  );
  assert.equal(response.offlineIncomplete, true);
  assert.equal(response.summary, undefined);
});

test("duplicate entry IDs make ledger snapshot incomplete", () => {
  const duplicateEntries = [entries[0], entries[0]];
  const response = buildOfflineLedgerResponse(
    [{ entries: duplicateEntries }],
    { contactId: "contact-1" },
  );
  assert.equal(response.offlineIncomplete, true);
  assert.equal(response.summary, undefined);
});

test("explicitly complete empty ledger remains valid zero balance", () => {
  const response = buildOfflineLedgerResponse(
    [{ entries: [], summary: { transactionCount: 0 }, customerCredit: { availableAmount: "0" } }],
    { contactId: "contact-1" },
  );
  assert.equal(response.offlineIncomplete, undefined);
  assert.equal(response.entries.length, 0);
  assert.equal(response.summary.balance, "0");
});

test("unknown cursor is rejected instead of returning a page", () => {
  const response = buildOfflineLedgerResponse(
    [{ entries, summary: {}, nextCursor: null }],
    { contactId: "contact-1", cursor: "not-valid-base64" },
  );
  assert.equal(response.offlineIncomplete, true);
  assert.equal(response.summary, undefined);
});

test("purchase and sales return signs use canonical signedAmount", () => {
  const purchaseReturn = {
    id: "purchase-return",
    kind: "PURCHASE_RETURN",
    date: "2026-01-15T10:00:00.000Z",
    title: "مرجوعی خرید",
    reference: "PR-1",
    direction: "DEBIT",
    amount: "150",
    balance: "550",
    signedAmount: "150",
  };
  const salesReturn = {
    id: "sales-return",
    kind: "SALES_RETURN",
    date: "2026-01-16T10:00:00.000Z",
    title: "مرجوعی فروش",
    reference: "SR-1",
    direction: "CREDIT",
    amount: "150",
    balance: "400",
    signedAmount: "-150",
  };
  const response = buildOfflineLedgerResponse(
    [{ entries: [purchaseReturn, salesReturn], summary: {} }],
    { contactId: "contact-1" },
  );
  assert.equal(response.summary.balance, "0");
  assert.equal(response.entries.find((entry) => entry.id === "purchase-return").balance, "150");
  assert.equal(response.entries.find((entry) => entry.id === "sales-return").balance, "0");
});

test("canonical helper covers invoice, return, payment, discount and check signs", () => {
  assert.equal(canonicalLedgerSignedAmount({
    id: "sale",
    kind: "INVOICE",
    date: "2026-01-01",
    direction: "DEBIT",
    amount: "100",
    signedAmount: "100",
  }), 100n);
  assert.equal(canonicalLedgerSignedAmount({
    id: "purchase",
    kind: "INVOICE",
    date: "2026-01-01",
    direction: "CREDIT",
    amount: "100",
    signedAmount: "-100",
  }), -100n);
  assert.equal(canonicalLedgerSignedAmount({
    id: "purchase-return",
    kind: "PURCHASE_RETURN",
    date: "2026-01-01",
    direction: "DEBIT",
    amount: "40",
    signedAmount: "40",
  }), 40n);
  assert.equal(canonicalLedgerSignedAmount({
    id: "sales-return",
    kind: "SALES_RETURN",
    date: "2026-01-01",
    direction: "CREDIT",
    amount: "40",
    signedAmount: "-40",
  }), -40n);
  assert.equal(canonicalLedgerSignedAmount({
    id: "discount",
    kind: "PAYMENT_DISCOUNT",
    date: "2026-01-01",
    direction: "CREDIT",
    amount: "10",
    signedAmount: "-10",
  }), -10n);
  assert.equal(canonicalLedgerSignedAmount({
    id: "uncleared-check",
    kind: "PAYMENT",
    date: "2026-01-01",
    direction: "INFO",
    amount: "300",
    paymentMethod: "CHECK",
    checkClearedAt: null,
    signedAmount: "0",
  }), 0n);
});

test("canonical summary helper produces opening running and status values", () => {
  const summary = calculateCanonicalLedgerSummary(100n, [
    {
      id: "sale",
      kind: "INVOICE",
      date: "2026-01-01",
      direction: "DEBIT",
      amount: "50",
      signedAmount: "50",
    },
  ]);
  assert.equal(summary.openingBalance, "100");
  assert.equal(summary.rangeDelta, "50");
  assert.equal(summary.balance, "150");
  assert.equal(summary.transactionCount, 1);
  assert.equal(summary.balanceStatus, "CONTACT_OWES_BUSINESS");

  const running = calculateCanonicalLedgerRunningPage([
    {
      id: "sale",
      kind: "INVOICE",
      date: "2026-01-01",
      direction: "DEBIT",
      amount: "50",
      signedAmount: "50",
    },
  ], 100n);
  assert.equal(running[0].balance, "150");
});

test("snapshot page chain accepts complete first/final pages", () => {
  const validation = validateOfflineLedgerPageChain([
    {
      cursor: null,
      nextCursor: "cursor-2",
      entries: [{ id: "entry-1", signedAmount: "100" }],
    },
    {
      cursor: "cursor-2",
      nextCursor: null,
      entries: [{ id: "entry-2", signedAmount: "-40" }],
    },
  ]);
  assert.equal(validation.complete, true);
});

test("snapshot page chain rejects missing middle and missing final pages", () => {
  const missingMiddle = validateOfflineLedgerPageChain([
    {
      cursor: null,
      nextCursor: "cursor-2",
      entries: [],
    },
  ]);
  assert.equal(missingMiddle.complete, false);

  const missingFinal = validateOfflineLedgerPageChain([
    {
      cursor: null,
      nextCursor: "cursor-2",
      entries: [],
    },
  ]);
  assert.equal(missingFinal.complete, false);
});

test("snapshot page chain rejects broken cursor and duplicate entry IDs", () => {
  const broken = validateOfflineLedgerPageChain([
    {
      cursor: null,
      nextCursor: "unknown-cursor",
      entries: [],
    },
  ]);
  assert.equal(broken.complete, false);

  const duplicate = validateOfflineLedgerPageChain([
    {
      cursor: null,
      nextCursor: null,
      entries: [
        { id: "entry-1", signedAmount: "100" },
        { id: "entry-1", signedAmount: "100" },
      ],
    },
  ]);
  assert.equal(duplicate.complete, false);
});

test("strict offline cursor validation requires the server's last-record boundary", () => {
  const ledgerValidation = validateOfflineLedgerPageChain(
    [{
      cursor: null,
      nextCursor: "wrong-cursor",
      entries: [{
        id: "ledger-1",
        date: "2026-01-01T00:00:00.000Z",
        signedAmount: "1",
      }],
    }],
    { pageSize: 1 },
  );
  assert.equal(ledgerValidation.complete, false);

  const invoiceValidation = validateOfflineContactInvoicePageChain(
    [{
      cursor: null,
      nextCursor: "wrong-cursor",
      invoices: [{
        id: "invoice-1",
        invoiceDate: "2026-01-01T00:00:00.000Z",
        balanceDue: "0",
        total: "0",
        paidAmount: "0",
        discountAmount: "0",
        creditAppliedAmount: "0",
        type: "SALE",
        invoiceNumber: "INV-1",
        paymentMethods: [],
      }],
    }],
    1,
  );
  assert.equal(invoiceValidation.complete, false);
});

test("server and offline ledger both use the shared canonical helper", () => {
  const serverSource = readFileSync(
    new URL("../src/app/api/contacts/[contactId]/ledger/route.ts", import.meta.url),
    "utf8",
  );
  const offlineSource = readFileSync(
    new URL("../src/lib/offline-ledger.ts", import.meta.url),
    "utf8",
  );
  assert.match(serverSource, /calculateCanonicalLedgerRunningPage/);
  assert.match(serverSource, /calculateCanonicalLedgerSummary/);
  assert.match(serverSource, /canonicalLedgerSignedAmount/);
  assert.match(offlineSource, /calculateCanonicalLedgerRunningPage/);
  assert.match(offlineSource, /calculateCanonicalLedgerSummary/);
});

test("offline ledger UI exposes snapshot timestamp and blocks incomplete printing", () => {
  const uiSource = readFileSync(
    new URL("../src/components/contacts/contacts-client.tsx", import.meta.url),
    "utf8",
  );
  assert.match(uiSource, /offlineSnapshotAt/);
  assert.match(uiSource, /آخرین دریافت کامل/);
  assert.match(uiSource, /زمان تکمیل دریافت/);
  assert.match(uiSource, /!navigator\.onLine && !pageIsOffline/);
  assert.match(uiSource, /offlineSnapshotGeneration/);
  assert.match(uiSource, /offlineConsistencyVerified !== true/);
  assert.match(uiSource, /چاپ انجام نشد/);
});

test("lastOnlineAt is never used as ledger snapshot timestamp", () => {
  const storageSource = readFileSync(
    new URL("../src/lib/offline-storage.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(
    storageSource.slice(
      storageSource.indexOf("export async function getOfflineLedgerFallback"),
    ),
    /offlineSnapshotAt:\s*workspace\.lastSnapshotAt\s*\?\?\s*workspace\.lastOnlineAt/,
  );
  assert.match(storageSource, /ledgerSnapshotTimestamp/);
});

test("cached exact ledger response requires snapshot provenance", () => {
  const storageSource = readFileSync(
    new URL("../src/lib/offline-storage.ts", import.meta.url),
    "utf8",
  );
  assert.match(storageSource, /cached\.snapshotGeneration/);
  assert.match(storageSource, /X-Hirad-Offline-Incomplete/);
});

test("offline returns apply the server's UTC date range and reject invalid dates", () => {
  const returns = [
    { id: "inside-start", createdAt: "2026-01-01T00:00:00.000Z" },
    { id: "inside-end", createdAt: "2026-01-31T23:59:59.999Z" },
    { id: "utc-boundary", createdAt: "2026-02-01T00:30:00+02:00" },
  ];
  assert.deepEqual(
    filterOfflineReturnsByDate(returns, "2026-01-01", "2026-01-31")
      .map((entry) => entry.id),
    ["inside-start", "inside-end", "utc-boundary"],
    "UTC date boundaries must match the server's parseDayStart behavior",
  );
  assert.throws(
    () => filterOfflineReturnsByDate(
      [{ id: "invalid", createdAt: "not-a-date" }],
      null,
      null,
    ),
    /تاریخ ثبت مرجوعی ذخیره‌شده معتبر نیست/,
  );
});
