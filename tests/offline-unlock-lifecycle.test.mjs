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
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { onLine: true },
});

const browserWindow = new EventTarget();
browserWindow.location = {
  href: "http://localhost/",
  origin: "http://localhost",
};
let getRequests = 0;
let invoicePosts = 0;
let detailRequests = 0;
let ledgerRequests = 0;
let contactInvoiceRequests = 0;
let networkUnavailable = false;
const postedOperations = [];
const cachedLedgerEntries = Array.from({ length: 51 }, (_, index) => ({
  id: `ledger-entry-${String(index).padStart(3, "0")}`,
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
const encodeCursor = (date, id) =>
  Buffer.from(JSON.stringify({ date, id })).toString("base64url");
const networkFetch = async (input, init = {}) => {
  const url = new URL(String(input), browserWindow.location.href);
  if (networkUnavailable) throw new TypeError("Failed to fetch");
  if ((init.method ?? "GET").toUpperCase() === "POST") {
    const body = JSON.parse(init.body);
    postedOperations.push({
      path: url.pathname,
      idempotencyKey: new Headers(init.headers).get("Idempotency-Key"),
      body,
    });
    if (url.pathname === "/api/invoices") {
      invoicePosts += 1;
      return Response.json({
        invoice: { id: "server-invoice-1", invoiceNumber: "INV-0001" },
      });
    }
    if (url.pathname === "/api/contacts") {
      return Response.json({ contact: { id: body.id } });
    }
    if (url.pathname === "/api/expenses") {
      return Response.json({ expense: { id: body.id } });
    }
    if (url.pathname === "/api/payments") {
      if (Array.isArray(body.invoiceIds)) {
        return Response.json({
          payments: [{ id: "server-group-payment" }],
          paymentGroupId: body.paymentGroupId,
        });
      }
      return Response.json({ payment: { id: body.id } });
    }
    throw new Error(`Unexpected POST request: ${url.pathname}`);
  }

  getRequests += 1;
  if (url.pathname === "/api/categories") {
    return Response.json({ categories: [] });
  }
  if (url.pathname === "/api/dashboard") return Response.json({ total: 0 });
  if (url.pathname === "/api/reports") {
    return Response.json({
      monthlyPerformance: [{ month: "2026-12" }],
      productPerformance: [],
    });
  }
  if (url.pathname === "/api/products/cached-product/movements") {
    return Response.json({ movements: [{ id: "movement-1" }] });
  }
  if (url.pathname === "/api/products/cached-product") {
    return Response.json({ product: { id: "cached-product", name: "Cached product" } });
  }
  if (url.pathname === "/api/products/needs-review") {
    return Response.json({
      lowStock: [],
      backorderGroups: [],
      counts: {
        lowStockActive: 0,
        lowStockArchived: 0,
        backorderActive: 0,
        backorderArchived: 0,
        needsReviewActive: 0,
      },
    });
  }
  if (url.pathname === "/api/returns") {
    return Response.json({ returns: [], nextCursor: null, hasNextPage: false });
  }
  if (url.pathname === "/api/invoices/cached-invoice") {
    detailRequests += 1;
    return Response.json({
      invoice: {
        id: "cached-invoice",
        items: [],
        payments: [{ amount: "300" }],
        salesReturns: [{ id: "sales-return-1", total: "50" }],
        purchaseReturns: [{ id: "purchase-return-1", total: "25" }],
      },
    });
  }
  if (url.pathname === "/api/invoices/cached-invoice/revisions") {
    return Response.json({ revisions: [] });
  }
  if (url.pathname === "/api/contacts/cached-contact/ledger") {
    ledgerRequests += 1;
    const cursor = url.searchParams.get("cursor");
    const cursorData = cursor
      ? JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))
      : null;
    const start = cursorData
      ? cachedLedgerEntries.findIndex((entry) => entry.id === cursorData.id) + 1
      : 0;
    const entries = cachedLedgerEntries.slice(start, start + 50);
    const last = entries.at(-1);
    const hasMore = start + entries.length < cachedLedgerEntries.length;
    return Response.json({
      contact: { id: "cached-contact" },
      summary: {
        openingBalance: "0",
        totalDebit: "510",
        totalCredit: "0",
        balance: "510",
        balanceStatus: "CONTACT_OWES_BUSINESS",
        transactionCount: cachedLedgerEntries.length,
      },
      customerCredit: { availableAmount: "0" },
      entries,
      total: cachedLedgerEntries.length,
      nextCursor: hasMore && last ? encodeCursor(last.date, last.id) : null,
    });
  }
  if (url.pathname === "/api/contacts/cached-contact/invoices") {
    contactInvoiceRequests += 1;
    return Response.json({
      invoices: [{
        id: "cached-invoice",
        invoiceNumber: "INV-CACHED",
        type: "SALE",
        invoiceDate: "2026-01-01T00:00:00.000Z",
        total: "300",
        paidAmount: "300",
        discountAmount: "0",
        creditAppliedAmount: "0",
        balanceDue: "0",
        paymentMethods: [],
      }],
      nextCursor: null,
    });
  }
  const collections = {
    "/api/products": "products",
    "/api/contacts": "contacts",
    "/api/invoices": "invoices",
    "/api/payments": "payments",
    "/api/expenses": "expenses",
    "/api/backorders": "backorders",
  };
  const collection = collections[url.pathname];
  if (collection) {
    const records = {
      products: [{ id: "cached-product" }],
      contacts: [{ id: "cached-contact" }],
      invoices: [{ id: "cached-invoice" }],
    }[collection] ?? [];
    return Response.json({
      [collection]: records,
      ...(collection === "contacts" ? { total: records.length } : {}),
      nextCursor: null,
    });
  }
  throw new Error(`Unexpected GET request: ${url.pathname}`);
};
browserWindow.fetch = networkFetch;
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: browserWindow,
});
Object.defineProperty(globalThis, "fetch", {
  configurable: true,
  value: (...args) => browserWindow.fetch(...args),
});

const storage = await import("../src/lib/offline-storage.ts");
const { syncOfflineOutbox } = await import("../src/lib/offline-outbox-sync.ts");
const userId = "lifecycle-user";
const businessId = "lifecycle-business";
const account = storage.getOfflineAccountKey(userId, businessId);
const password = "lifecycle test password";
const ownerAuthorization = {
  version: 1,
  capturedAt: new Date().toISOString(),
  userId,
  username: "lifecycle-user",
  fullName: "Lifecycle owner",
  role: "BUSINESS_OWNER",
  isActive: true,
  businessId,
  businessName: "Local test",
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
};

async function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("hirad-offline", 5);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

test("login, unlock, bootstrap, lock, reopen, and sync preserve Outbox without duplicate requests", async () => {
  assert.equal(
    await storage.setOfflineUnlockCredential(userId, businessId, password),
    true,
    "successful account setup unlocks the local data key",
  );
  storage.configureOfflineWorkspace({
    userId,
    businessId,
    businessName: "Local test",
  });
  await storage.saveOfflineAuthorization(account, ownerAuthorization);
  await storage.bootstrapOfflineWorkspace(account);
  assert.equal(storage.isOfflineWorkspaceUnlocked(account), true);
  assert.equal((await storage.getActiveOfflineWorkspace()).snapshotStatus, "complete");
  assert.equal(detailRequests, 1, "bootstrap captures full invoice details");
  assert.equal(ledgerRequests, 2, "bootstrap captures every contact ledger page");
  assert.equal(contactInvoiceRequests, 1, "bootstrap captures the complete related-invoice page");
  assert.equal(
    (await storage.getCachedEndpointPayloads(
      account,
      "/api/products/cached-product/movements",
    ))[0].movements[0].id,
    "movement-1",
    "bootstrap captures product movement history",
  );
  const cachedReports = await storage.getCachedEndpointPayloads(account, "/api/reports");
  assert.equal(
    cachedReports.find((report) => report.monthlyPerformance)?.monthlyPerformance[0].month,
    "2026-12",
    "bootstrap captures the dashboard's default financial report",
  );
  assert.equal(cachedReports.length, 2, "bootstrap captures the report and its monthly detail");
  const cachedInvoiceDetail = await storage.getCachedEndpointPayloads(
    account,
    "/api/invoices/cached-invoice",
  );
  assert.equal(cachedInvoiceDetail[0].invoice.salesReturns.length, 1);
  assert.equal(cachedInvoiceDetail[0].invoice.payments.length, 1);
  const cachedLedger = await storage.getCachedEndpointPayloads(
    account,
    "/api/contacts/cached-contact/ledger",
  );
  assert.equal(cachedLedger.length, 2);
  assert.equal(cachedLedger[0].summary.balance, "510");
  networkUnavailable = true;
  navigator.onLine = false;
  const offlineDetail = await browserWindow.fetch("/api/invoices/cached-invoice");
  assert.equal(offlineDetail.headers.get("X-Hirad-Offline-Cache"), "snapshot");
  assert.equal((await offlineDetail.json()).invoice.salesReturns.length, 1);
  const missingInvoiceDetail = await browserWindow.fetch("/api/invoices/not-cached");
  assert.equal((await missingInvoiceDetail.json()).offlineIncomplete, true);
  networkUnavailable = false;
  navigator.onLine = true;

  await storage.enqueueOfflineOperation(account, {
    entityType: "invoice",
    entityId: "local-invoice-1",
    idempotencyKey: "offline-invoice-operation-0001",
    payload: {
      path: "/api/invoices",
      method: "POST",
      body: { type: "SALE", items: [{ productId: "test-product" }] },
    },
  });
  await storage.enqueueOfflineOperation(account, {
    entityType: "payment",
    entityId: "offline-payment-id-0001",
    dependsOnOperationIds: ["offline-invoice-operation-0001"],
    idempotencyKey: "offline-payment-id-0001",
    payload: {
      path: "/api/payments",
      method: "POST",
      body: { id: "offline-payment-id-0001", invoiceId: "local-invoice-1" },
    },
  });
  await storage.enqueueOfflineOperation(account, {
    entityType: "payment",
    entityId: "offline-payment-group-0001",
    dependsOnOperationIds: ["offline-invoice-operation-0001"],
    idempotencyKey: "offline-payment-group-0001",
    payload: {
      path: "/api/payments",
      method: "POST",
      body: {
        paymentGroupId: "offline-payment-group-0001",
        invoiceIds: ["local-invoice-1", "existing-invoice-2"],
      },
    },
  });
  await storage.enqueueOfflineOperation(account, {
    entityType: "contact",
    entityId: "offline-contact-id-0001",
    idempotencyKey: "offline-contact-id-0001",
    payload: {
      path: "/api/contacts",
      method: "POST",
      body: { id: "offline-contact-id-0001", name: "test" },
    },
  });
  await storage.enqueueOfflineOperation(account, {
    entityType: "expense",
    entityId: "offline-expense-id-0001",
    idempotencyKey: "offline-expense-id-0001",
    payload: {
      path: "/api/expenses",
      method: "POST",
      body: { id: "offline-expense-id-0001", amount: 1 },
    },
  });

  storage.lockOfflineWorkspace(userId, businessId);
  assert.equal(storage.isOfflineWorkspaceUnlocked(account), false);
  const requestsAtLock = getRequests;
  await storage.bootstrapOfflineWorkspace(account);
  await syncOfflineOutbox(account);
  await assert.rejects(storage.getOfflineOutboxOperations(account), /Unlock/);
  assert.equal(getRequests, requestsAtLock, "locked workspace must not start bootstrap");
  assert.equal(invoicePosts, 0, "locked workspace must not start sync");

  const database = await openDatabase();
  const transaction = database.transaction("outbox", "readonly");
  const records = await new Promise((resolve, reject) => {
    const request = transaction.objectStore("outbox").getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  assert.equal(records.length, 5, "locking must preserve every encrypted Outbox record");
  assert.equal(records.every((record) => record.status === "pending"), true);

  assert.equal(
    await storage.verifyOfflineUnlockCredential(userId, businessId, password),
    true,
    "the same account can unlock again",
  );
  storage.configureOfflineWorkspace({
    userId,
    businessId,
    businessName: "Local test",
  });
  await storage.saveOfflineAuthorization(account, ownerAuthorization);
  await storage.bootstrapOfflineWorkspace(account);
  await syncOfflineOutbox(account);
  await syncOfflineOutbox(account);

  assert.equal(invoicePosts, 1, "repeated sync calls send the invoice once");
  assert.equal(postedOperations.length, 5, "each queued create is sent once");
  const paymentPost = postedOperations.find(
    (entry) => entry.path === "/api/payments" && typeof entry.body.invoiceId === "string",
  );
  assert.equal(paymentPost.body.invoiceId, "server-invoice-1");
  assert.equal(paymentPost.idempotencyKey, "offline-payment-id-0001");
  const groupedPaymentPost = postedOperations.find((entry) =>
    Array.isArray(entry.body.invoiceIds),
  );
  assert.deepEqual(groupedPaymentPost.body.invoiceIds, [
    "server-invoice-1",
    "existing-invoice-2",
  ]);
  assert.equal(groupedPaymentPost.idempotencyKey, "offline-payment-group-0001");
  const synced = await storage.getOfflineOutboxOperations(account);
  assert.equal(synced[0].status, "synced");
  assert.equal(synced[0].serverId, "server-invoice-1");
  assert.equal(synced[0].serverNumber, "INV-0001");
  const syncedGroupPayment = synced.find(
    (operation) => operation.entityId === "offline-payment-group-0001",
  );
  assert.equal(syncedGroupPayment.status, "synced");
  assert.equal(syncedGroupPayment.serverId, "offline-payment-group-0001");
  assert.equal(synced.every((operation) => operation.status === "synced"), true);
  database.close();
});

test("offline authorization denies missing, stale, super-admin, and restricted contexts", () => {
  assert.equal(
    storage.isValidOfflineAuthorization(null, account),
    false,
  );
  const stale = {
    ...ownerAuthorization,
    capturedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
  };
  assert.equal(
    storage.isValidOfflineAuthorization(stale, account),
    false,
  );
  assert.equal(
    storage.isValidOfflineAuthorization(
      { ...ownerAuthorization, role: "SUPER_ADMIN" },
      account,
    ),
    false,
  );
  assert.equal(
    storage.isValidOfflineAuthorization(
      {
        ...ownerAuthorization,
        permissions: {
          ...ownerAuthorization.permissions,
          createOfflineRecords: false,
        },
      },
      account,
    ),
    true,
  );
  assert.equal(
    storage.isValidOfflineAuthorization(
      {
        ...ownerAuthorization,
        permissions: {
          ...ownerAuthorization.permissions,
          cancelFinancialRecords: true,
          adjustInventory: true,
          processReturns: true,
        },
      },
      account,
    ),
    false,
  );
});

test("a cross-tab lock during authorization loading prevents stale workspace opening", async () => {
  assert.equal(
    await storage.verifyOfflineUnlockCredential(userId, businessId, password),
    true,
  );
  assert.equal(
    storage.getOfflineWorkspaceOpenBlockReason(account, ownerAuthorization),
    null,
  );

  let resolveAuthorization;
  const authorizationRead = new Promise((resolve) => {
    resolveAuthorization = resolve;
  });
  const openAttempt = authorizationRead.then((authorization) =>
    storage.getOfflineWorkspaceOpenBlockReason(account, authorization),
  );

  storage.lockOfflineWorkspace(userId, businessId);
  resolveAuthorization(ownerAuthorization);

  assert.equal(
    await openAttempt,
    "workspace-locked-during-open",
    "authorization loaded after a lock must not reopen the workspace",
  );
  assert.equal(storage.isOfflineWorkspaceUnlocked(account), false);
});

test("locked workspace does not save authorization snapshots", async () => {
  storage.lockOfflineWorkspace(userId, businessId);
  assert.equal(
    storage.isOfflineWorkspaceUnlocked(account),
    false,
  );
  await assert.rejects(
    storage.saveOfflineAuthorization(account, ownerAuthorization),
    /کلید آفلاین باز نیست/,
  );
  await assert.rejects(
    storage.loadOfflineAuthorization(account),
    /کلید آفلاین باز نیست/,
  );
  assert.equal(
    await storage.verifyOfflineUnlockCredential(userId, businessId, password),
    true,
  );
  await storage.saveOfflineAuthorization(account, ownerAuthorization);
});

test("encrypted authorization reload and Outbox path allowlist fail closed", async () => {
  assert.deepEqual(
    await storage.loadOfflineAuthorization(account),
    ownerAuthorization,
  );
  await assert.rejects(
    storage.enqueueOfflineOperation(account, {
      entityType: "invoice",
      entityId: "unauthorized-cancel",
      idempotencyKey: "unauthorized-cancel-operation",
      payload: {
        path: "/api/invoices/unauthorized-cancel/cancel",
        method: "POST",
        body: {},
      },
    }),
    /صف آفلاین مجاز نیست/,
  );
});
