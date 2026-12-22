import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { test } from "node:test";

Object.defineProperty(globalThis, "crypto", {
  configurable: true,
  value: webcrypto,
});
Object.defineProperty(globalThis, "indexedDB", {
  configurable: true,
  value: indexedDB,
});
Object.defineProperty(globalThis, "IDBKeyRange", {
  configurable: true,
  value: IDBKeyRange,
});
Object.defineProperty(globalThis, "BroadcastChannel", {
  configurable: true,
  value: undefined,
});

const browserWindow = new EventTarget();
browserWindow.location = {
  href: "http://localhost/",
  origin: "http://localhost",
};

const encodeCursor = (date, id) =>
  Buffer.from(JSON.stringify({ date, id })).toString("base64url");
const ledgerEntries = Array.from({ length: 51 }, (_, index) => ({
  id: `entry-${String(index).padStart(3, "0")}`,
  kind: "INVOICE",
  date: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
  title: "فاکتور",
  reference: `INV-${index}`,
  direction: "DEBIT",
  amount: "10",
  description: null,
  balance: String((index + 1) * 10),
  signedAmount: "10",
}));
const invoices = Array.from({ length: 51 }, (_, index) => ({
  id: `invoice-${String(index).padStart(3, "0")}`,
  invoiceNumber: `INV-${index}`,
  type: "SALE",
  invoiceDate: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
  total: "10",
  paidAmount: "0",
  discountAmount: "0",
  creditAppliedAmount: "0",
  balanceDue: index % 2 === 0 ? "10" : "0",
  paymentMethods: [],
})).reverse();
const reportMonth = "2026-03";
const reportProduct = {
  month: reportMonth,
  productId: "product-report-1",
  productName: "کالای آزمایشی",
  quantitySold: "2",
  sales: "100",
  discount: "0",
  returns: "0",
  costOfGoodsSold: "40",
  grossProfit: "60",
  uncostedSales: "0",
};
const reviewProduct = {
  id: "product-review-1",
  name: "کالای نیازمند بررسی",
  sku: "REV-1",
  barcode: null,
  unit: "عدد",
  purchasePrice: "10",
  salePrice: "20",
  averageCost: "10",
  inventoryValue: "5",
  stock: "1",
  minStock: "3",
  isActive: true,
  categoryId: null,
  category: null,
};
const returnRecord = {
  id: "return-1",
  type: "SALE",
  returnNumber: "SR-1",
  invoiceId: "invoice-000",
  invoiceNumber: "INV-0",
  contactName: "مشتری آزمایشی",
  contactId: "contact-1",
  createdAt: "2026-03-10T12:00:00.000Z",
  total: "20",
  description: null,
  itemCount: 1,
  items: [],
  payments: [],
};
const purchaseReturnRecord = {
  ...returnRecord,
  type: "PURCHASE",
  returnNumber: "PR-1",
  invoiceNumber: "PUR-1",
};

let failLedgerRequest = false;
let networkAvailable = true;
let categoryName = "previous";
let lockDuringBootstrapPath = null;
let stallBootstrapRequestPath = null;
browserWindow.fetch = async (input) => {
  if (!networkAvailable) throw new TypeError("Failed to fetch");
  const url = new URL(
    input instanceof Request ? input.url : String(input),
    browserWindow.location.href,
  );
  if (lockDuringBootstrapPath === url.pathname) {
    lockDuringBootstrapPath = null;
    storage.lockOfflineWorkspace(
      "ledger-bootstrap-test-user",
      "ledger-bootstrap-test-business",
    );
  }
  if (stallBootstrapRequestPath === url.pathname) {
    stallBootstrapRequestPath = null;
    return new Promise(() => {});
  }
  if (failLedgerRequest && url.pathname === "/api/contacts/contact-1/ledger") {
    failLedgerRequest = false;
    throw new TypeError("Simulated interrupted bootstrap");
  }
  if (url.pathname === "/api/categories") {
    return Response.json({ categories: [{ id: "category-1", name: categoryName }] });
  }
  if (url.pathname === "/api/contacts") {
    return Response.json({
      contacts: [{ id: "contact-1", name: "مشتری آزمایشی" }],
      total: 1,
      nextCursor: null,
    });
  }
  if (url.pathname === "/api/products") {
    return Response.json({ products: [], nextCursor: null });
  }
  if (url.pathname === "/api/products/product-review-1") {
    return Response.json({ product: reviewProduct });
  }
  if (url.pathname === "/api/products/product-review-1/movements") {
    return Response.json({
      movements: [{
        id: "movement-review-1",
        type: "ADJUSTMENT",
        quantity: "1",
        createdAt: "2026-03-10T12:00:00.000Z",
        note: "تست آفلاین",
      }],
    });
  }
  if (url.pathname === "/api/invoices") {
    return Response.json({ invoices: [], nextCursor: null });
  }
  if (
    url.pathname === "/api/payments" ||
    url.pathname === "/api/expenses" ||
    url.pathname === "/api/backorders"
  ) {
    const collection = url.pathname.split("/").pop();
    return Response.json({ [collection]: [], nextCursor: null });
  }
  if (url.pathname === "/api/contacts/contact-1/ledger") {
    const cursor = url.searchParams.get("cursor");
    const cursorData = cursor
      ? JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))
      : null;
    const start = cursorData
      ? ledgerEntries.findIndex((entry) => entry.id === cursorData.id) + 1
      : 0;
    const page = ledgerEntries.slice(start, start + 50);
    const last = page.at(-1);
    const hasMore = start + page.length < ledgerEntries.length;
    return Response.json({
      contact: { id: "contact-1", name: "مشتری آزمایشی" },
      summary: { transactionCount: ledgerEntries.length },
      customerCredit: { availableAmount: "0" },
      entries: page,
      nextCursor: hasMore && last ? encodeCursor(last.date, last.id) : null,
    });
  }
  if (url.pathname === "/api/contacts/contact-1/invoices") {
    const cursor = url.searchParams.get("cursor");
    const cursorData = cursor
      ? JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))
      : null;
    const start = cursorData
      ? invoices.findIndex((invoice) => invoice.id === cursorData.id) + 1
      : 0;
    const page = invoices.slice(start, start + 50);
    const last = page.at(-1);
    const hasMore = start + page.length < invoices.length;
    return Response.json({
      invoices: page,
      nextCursor: hasMore && last
        ? encodeCursor(last.invoiceDate, last.id)
        : null,
    });
  }
  if (/^\/api\/invoices\/invoice-\d{3}$/.test(url.pathname)) {
    const id = url.pathname.split("/").pop();
    return Response.json({ invoice: { id, items: [] } });
  }
  if (/^\/api\/invoices\/invoice-\d{3}\/revisions$/.test(url.pathname)) {
    return Response.json({ revisions: [] });
  }
  if (url.pathname === "/api/products/needs-review") {
    return Response.json({
      lowStock: [{
        product: reviewProduct,
        shortage: "2",
        reason: "موجودی کمتر یا مساوی حداقل موجودی است.",
      }],
      backorderGroups: [],
      counts: {
        lowStockActive: 1,
        lowStockArchived: 0,
        backorderActive: 0,
        backorderArchived: 0,
        needsReviewActive: 1,
      },
    });
  }
  if (url.pathname === "/api/returns") {
    return Response.json({
      returns: [returnRecord, purchaseReturnRecord],
      nextCursor: null,
    });
  }
  if (url.pathname === "/api/returns/return-1") {
    const type = url.searchParams.get("type");
    const detailRecord = type === "PURCHASE"
      ? purchaseReturnRecord
      : returnRecord;
    return Response.json({
      return: {
        ...detailRecord,
        invoiceType: type,
        invoiceDate: "2026-03-01T00:00:00.000Z",
        contactPhone: null,
        contactAddress: null,
        items: [{
          id: `return-item-${type}`,
          productId: "product-review-1",
          productName: type === "PURCHASE"
            ? "کالای خریداری‌شده"
            : "کالای فروخته‌شده",
          productSku: "REV-1",
          productUnit: "عدد",
          quantity: "1",
          amount: "20",
          unitPrice: "20",
        }],
        payments: [],
      },
    });
  }
  if (url.pathname === "/api/dashboard") return Response.json({});
  if (url.pathname === "/api/reports") {
    if (url.searchParams.has("from") && url.searchParams.has("to")) {
      return Response.json({ productPerformance: [reportProduct] });
    }
    return Response.json({
      monthlyPerformance: [{ month: reportMonth }],
    });
  }
  throw new Error(`Unexpected bootstrap request: ${url.pathname}${url.search}`);
};

Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: browserWindow,
});
Object.defineProperty(globalThis, "fetch", {
  configurable: true,
  value: (...args) => browserWindow.fetch(...args),
});

const storage = await import("../src/lib/offline-storage.ts");
const account = storage.getOfflineAccountKey(
  "ledger-bootstrap-test-user",
  "ledger-bootstrap-test-business",
);

test("an interrupted candidate is marked failed and never becomes active", async () => {
  await storage.setOfflineUnlockCredential(
    "ledger-bootstrap-test-user",
    "ledger-bootstrap-test-business",
    "local test password",
  );
  storage.configureOfflineWorkspace({
    userId: "ledger-bootstrap-test-user",
    businessId: "ledger-bootstrap-test-business",
    businessName: "آزمایشی",
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  lockDuringBootstrapPath = "/api/categories";

  await assert.rejects(
    storage.bootstrapOfflineWorkspace(account),
    /Offline workspace was locked during snapshot bootstrap/,
  );
  const interrupted = await storage.getActiveOfflineWorkspace();
  assert.equal(interrupted.snapshotStatus, "error");
  assert.equal(interrupted.ledgerSnapshotGeneration ?? null, null);
  assert.equal(interrupted.ledgerSnapshotCandidateGeneration, null);
  assert.match(interrupted.lastSnapshotError, /locked during snapshot bootstrap/);
});

test("a stalled bootstrap request fails the candidate instead of remaining pending", async () => {
  await storage.setOfflineUnlockCredential(
    "ledger-bootstrap-test-user",
    "ledger-bootstrap-test-business",
    "local test password",
  );
  storage.configureOfflineWorkspace({
    userId: "ledger-bootstrap-test-user",
    businessId: "ledger-bootstrap-test-business",
    businessName: "آزمایشی",
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  stallBootstrapRequestPath = "/api/categories";
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay, ...args) =>
    originalSetTimeout(callback, delay === 60_000 ? 0 : delay, ...args);

  try {
    await assert.rejects(
      storage.bootstrapOfflineWorkspace(account),
      /Offline bootstrap request timed out/,
    );
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }

  const interrupted = await storage.getActiveOfflineWorkspace();
  assert.equal(interrupted.snapshotStatus, "error");
  assert.equal(interrupted.ledgerSnapshotGeneration ?? null, null);
  assert.equal(interrupted.ledgerSnapshotCandidateGeneration, null);
  assert.match(interrupted.lastSnapshotError, /timed out/);
});

test("multi-page ledger snapshot activates atomically and survives an interrupted refresh", async () => {
  await storage.setOfflineUnlockCredential(
    "ledger-bootstrap-test-user",
    "ledger-bootstrap-test-business",
    "local test password",
  );
  storage.configureOfflineWorkspace({
    userId: "ledger-bootstrap-test-user",
    businessId: "ledger-bootstrap-test-business",
    businessName: "آزمایشی",
  });
  await storage.saveOfflineAuthorization(account, {
    version: 1,
    capturedAt: new Date().toISOString(),
    userId: "ledger-bootstrap-test-user",
    username: "test-user",
    fullName: "Ledger Test Owner",
    role: "BUSINESS_OWNER",
    isActive: true,
    businessId: "ledger-bootstrap-test-business",
    businessName: "آزمایشی",
    businessActive: true,
    permissions: {
      viewAccounting: true,
      createOfflineRecords: true,
      editFinancialRecords: false,
      cancelFinancialRecords: false,
      adjustInventory: false,
      processReturns: false,
      clearChecks: false,
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  await browserWindow.fetch("/api/categories");
  await browserWindow.fetch(
    "/api/reports?from=2025-01-01T00%3A00%3A00.000Z&to=2025-01-31T23%3A59%3A59.999Z",
  );
  categoryName = "active";
  await storage.bootstrapOfflineWorkspace(account);
  const active = await storage.getActiveOfflineWorkspace();
  assert.equal(active.snapshotStatus, "complete");
  assert.equal(active.ledgerSnapshotFormatVersion, 2);
  assert.ok(active.ledgerSnapshotGeneration);
  assert.ok(active.ledgerSnapshotTimestamp);
  assert.deepEqual(
    await storage.getCachedEndpointCollection(account, "/api/categories", "categories"),
    [{ id: "category-1", name: "active" }],
    "endpoint collections must use the active Bootstrap generation, not older generic cache rows",
  );

  const before = await browserWindow.fetch(
    "/api/contacts/contact-1/ledger?limit=50",
  );
  const beforeData = await before.json();
  assert.equal(beforeData.entries[0].id, "entry-000");
  assert.equal(beforeData.nextCursor, encodeCursor(ledgerEntries[49].date, "entry-049"));

  const firstInvoicePage = await browserWindow.fetch(
    "/api/contacts/contact-1/invoices?limit=50&settlement=all",
  );
  const firstInvoiceData = await firstInvoicePage.json();
  assert.equal(firstInvoiceData.invoices.length, 50);
  assert.ok(firstInvoiceData.nextCursor);

  const invoiceDetail = await browserWindow.fetch("/api/invoices/invoice-000");
  assert.equal((await invoiceDetail.json()).invoice.id, "invoice-000");

  networkAvailable = true;
  await browserWindow.fetch("/api/contacts/contact-1/ledger?limit=50");
  networkAvailable = false;
  for (const url of [
    "/api/categories",
    "/api/products/needs-review",
    "/api/returns?type=ALL&limit=100",
    "/api/reports?",
  ]) {
    const snapshotResponse = await browserWindow.fetch(url);
    assert.equal(snapshotResponse.headers.get("X-Hirad-Offline-Cache"), "snapshot");
  }
  const offlineNeedsReview = await browserWindow.fetch("/api/products/needs-review");
  assert.equal((await offlineNeedsReview.json()).lowStock[0].product.id, "product-review-1");
  const offlineProductMovements = await browserWindow.fetch(
    "/api/products/product-review-1/movements",
  );
  assert.equal(
    (await offlineProductMovements.json()).movements[0].id,
    "movement-review-1",
  );
  const offlineReturnDetail = await browserWindow.fetch(
    "/api/returns/return-1?type=SALE",
  );
  const offlineReturnDetailData = await offlineReturnDetail.json();
  assert.equal(offlineReturnDetailData.return.id, "return-1");
  assert.equal(offlineReturnDetailData.return.invoiceNumber, "INV-0");
  assert.equal(
    offlineReturnDetailData.return.items[0].productName,
    "کالای فروخته‌شده",
  );
  const offlinePurchaseReturnDetail = await browserWindow.fetch(
    "/api/returns/return-1?type=PURCHASE",
  );
  const offlinePurchaseReturnDetailData =
    await offlinePurchaseReturnDetail.json();
  assert.equal(offlinePurchaseReturnDetailData.return.type, "PURCHASE");
  assert.equal(
    offlinePurchaseReturnDetailData.return.items[0].productName,
    "کالای خریداری‌شده",
  );
  const reportParams = new URLSearchParams({
    from: "2026-03-01T00:00:00.000Z",
    to: "2026-03-31T23:59:59.999Z",
  });
  const offlineReportDetail = await browserWindow.fetch(
    `/api/reports?${reportParams.toString()}`,
  );
  assert.equal(
    (await offlineReportDetail.json()).productPerformance[0].productId,
    "product-report-1",
  );
  await assert.rejects(
    browserWindow.fetch(
      "/api/reports?from=2025-01-01T00%3A00%3A00.000Z&to=2025-01-31T23%3A59%3A59.999Z",
    ),
    /درخواست در حافظه آفلاین موجود نیست/,
    "an old generic report response must not bypass the active Bootstrap generation",
  );
  const offlineLedger = await browserWindow.fetch(
    "/api/contacts/contact-1/ledger?limit=50",
  );
  const offlineLedgerData = await offlineLedger.json();
  assert.equal(offlineLedgerData.offlineComplete, true);
  assert.equal(offlineLedgerData.offlineConsistencyVerified, false);
  assert.equal(offlineLedgerData.offlineSnapshotGeneration, active.ledgerSnapshotGeneration);
  assert.equal(offlineLedgerData.offlineSnapshotAt, active.ledgerSnapshotTimestamp);
  assert.equal(offlineLedgerData.entries[0].id, "entry-000");

  const secondLedgerPage = await browserWindow.fetch(
    `/api/contacts/contact-1/ledger?limit=50&cursor=${encodeURIComponent(offlineLedgerData.nextCursor)}`,
  );
  const secondLedgerData = await secondLedgerPage.json();
  assert.equal(secondLedgerData.offlineComplete, true);
  assert.equal(secondLedgerData.offlineSnapshotGeneration, offlineLedgerData.offlineSnapshotGeneration);
  assert.equal(secondLedgerData.offlineSnapshotAt, offlineLedgerData.offlineSnapshotAt);
  assert.equal(secondLedgerData.entries.length, 1);

  const filteredLedger = await browserWindow.fetch(
    "/api/contacts/contact-1/ledger?limit=50&startDate=2026-01-20&endDate=2026-02-20",
  );
  const filteredLedgerData = await filteredLedger.json();
  assert.equal(filteredLedgerData.offlineComplete, true);
  assert.equal(filteredLedgerData.summary.transactionCount, 32);

  const filteredContactInvoices = await browserWindow.fetch(
    "/api/contacts/contact-1/invoices?limit=50&settlement=all&startDate=2026-01-20&endDate=2026-02-20",
  );
  const filteredContactInvoiceData = await filteredContactInvoices.json();
  assert.equal(filteredContactInvoiceData.offlineComplete, true);
  assert.equal(filteredContactInvoiceData.invoices.length, 32);

  const secondInvoicePage = await browserWindow.fetch(
    `/api/contacts/contact-1/invoices?limit=50&settlement=all&cursor=${encodeURIComponent(firstInvoiceData.nextCursor)}`,
  );
  const secondInvoiceData = await secondInvoicePage.json();
  assert.equal(secondInvoiceData.offlineComplete, true, JSON.stringify(secondInvoiceData));
  assert.equal(secondInvoiceData.offlineConsistencyVerified, false);
  assert.equal(secondInvoiceData.invoices.length, 1);
  assert.equal(secondInvoiceData.offlineSnapshotGeneration, active.ledgerSnapshotGeneration);

  const offlineInvoiceDetail = await browserWindow.fetch("/api/invoices/invoice-000");
  assert.equal((await offlineInvoiceDetail.json()).invoice.id, "invoice-000");

  failLedgerRequest = true;
  categoryName = "partial";
  networkAvailable = true;
  await assert.rejects(storage.bootstrapOfflineWorkspace(account), /Simulated interrupted bootstrap/);
  const afterFailure = await storage.getActiveOfflineWorkspace();
  assert.equal(afterFailure.snapshotStatus, "error");
  assert.equal(afterFailure.ledgerSnapshotCandidateGeneration, null);
  assert.equal(afterFailure.ledgerSnapshotGeneration, active.ledgerSnapshotGeneration);
  assert.equal(afterFailure.ledgerSnapshotTimestamp, active.ledgerSnapshotTimestamp);
  assert.deepEqual(
    await storage.getCachedEndpointCollection(account, "/api/categories", "categories"),
    [{ id: "category-1", name: "active" }],
    "a failed refresh must not expose candidate endpoint data over the previous generation",
  );

  storage.lockOfflineWorkspace(
    "ledger-bootstrap-test-user",
    "ledger-bootstrap-test-business",
  );
  assert.equal(storage.isOfflineWorkspaceUnlocked(account), false);
  assert.equal(
    await storage.verifyOfflineUnlockCredential(
      "ledger-bootstrap-test-user",
      "ledger-bootstrap-test-business",
      "local test password",
    ),
    true,
  );

  networkAvailable = false;
  const preservedLedger = await browserWindow.fetch(
    "/api/contacts/contact-1/ledger?limit=50",
  );
  const preservedLedgerData = await preservedLedger.json();
  assert.equal(preservedLedgerData.offlineComplete, true);
  assert.equal(preservedLedgerData.offlineSnapshotGeneration, active.ledgerSnapshotGeneration);
  assert.equal(preservedLedgerData.entries[0].id, "entry-000");
  const preservedCategory = await browserWindow.fetch("/api/categories");
  assert.deepEqual(await preservedCategory.json(), {
    categories: [{ id: "category-1", name: "active" }],
  });
});
