import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { configureDevelopmentDatabaseEnvironment } from "../scripts/development-database-env.mjs";

const enabled =
  process.env.HIRAD_DATABASE_ENV === "test" &&
  Boolean(process.env.HIRAD_TEST_APP_URL) &&
  Boolean(process.env.HIRAD_TEST_DATABASE_URL) &&
  Boolean(process.env.HIRAD_TEST_DATA_DIRECTORY);

let prisma;
after(async () => {
  await prisma?.$disconnect();
});

if (!enabled) {
  test("payment API PostgreSQL integration requires explicit isolated test settings", {
    skip: "Set HIRAD_DATABASE_ENV=test and the verified temporary PostgreSQL and app URLs.",
  }, () => {});
} else {
  test("payment API integration on isolated PostgreSQL", async (t) => {
    configureDevelopmentDatabaseEnvironment();
    prisma = new PrismaClient();

    const appUrl = new URL(process.env.HIRAD_TEST_APP_URL);
    assert.ok(
      ["127.0.0.1", "localhost", "::1"].includes(appUrl.hostname),
      "The test app must be served from loopback.",
    );
    assert.ok(appUrl.port, "The test app must use an explicit non-default port.");

    const owner = await createAccount("BUSINESS_OWNER", true);
    const cookie = `${owner.cookieName}=${owner.token}`;

    await t.test("ordered group allocation, discount, idempotency, and invoice history", async () => {
      const first = await createInvoice(owner.businessId, owner.contactId, 1200n);
      const second = await createInvoice(owner.businessId, owner.contactId, 2000n);
      const groupId = randomUUID();
      const body = groupBody({
        groupId,
        invoiceIds: [second.id, first.id],
        contactId: owner.contactId,
        amount: 2500,
        discountAmount: 700,
      });

      const initial = await request("/api/payments", body, cookie, groupId);
      assert.equal(initial.status, 201, JSON.stringify(initial.data));
      const rows = await prisma.payment.findMany({
        where: { businessId: owner.businessId, paymentGroupId: groupId },
        orderBy: { paymentGroupOrder: "asc" },
      });
      assert.equal(rows.length, 2);
      assert.deepEqual(rows.map((row) => row.invoiceId), [second.id, first.id]);
      assert.deepEqual(rows.map((row) => row.amount), [2000n, 500n]);
      assert.deepEqual(rows.map((row) => row.discountAmount), [0n, 700n]);
      assert.deepEqual(rows.map((row) => row.paymentGroupOrder), [0, 1]);
      assert.equal(rows.reduce((sum, row) => sum + row.amount + row.discountAmount, 0n), 3200n);

      const replay = await request("/api/payments", body, cookie, groupId);
      assert.equal(replay.status, 201, JSON.stringify(replay.data));
      assert.equal(
        await prisma.payment.count({ where: { paymentGroupId: groupId } }),
        2,
        "A repeated idempotency key must not create additional payments.",
      );
      const conflict = await request(
        "/api/payments",
        { ...body, amount: 2501 },
        cookie,
        groupId,
      );
      assert.equal(conflict.status, 409);

      const detail = await fetchJson(`/api/invoices/${first.id}`, cookie);
      assert.equal(detail.response.status, 200);
      assert.equal(detail.data.invoice.balanceDue, "0");
      assert.equal(detail.data.invoice.paidCreditedAmount, "500");
      assert.equal(detail.data.invoice.creditedDiscountAmount, "700");
      assert.ok(
        detail.data.invoice.payments.some(
          (payment) =>
            payment.paymentGroupId === groupId &&
            payment.paymentGroupOrder === 1 &&
            BigInt(payment.discountAmount) === 700n,
        ),
        "The invoice history must expose its ordered group allocation and discount.",
      );

      const report = await fetchJson(`/api/reports?from=${monthStart()}&to=${monthEnd()}`, cookie);
      assert.equal(report.response.status, 200, JSON.stringify(report.data));
      assert.equal(
        BigInt(report.data.summary.receipts.amount),
        2500n,
        "Reports must count cash received, not payment discount.",
      );
    });

    await t.test("overpayment is rejected and an injected mid-group failure fully rolls back", async () => {
      const overpayFirst = await createInvoice(owner.businessId, owner.contactId, 300n);
      const overpaySecond = await createInvoice(owner.businessId, owner.contactId, 300n);
      const overpayGroup = randomUUID();
      const overpay = await request(
        "/api/payments",
        groupBody({
          groupId: overpayGroup,
          invoiceIds: [overpayFirst.id, overpaySecond.id],
          contactId: owner.contactId,
          amount: 601,
        }),
        cookie,
        overpayGroup,
      );
      assert.equal(overpay.status, 400, JSON.stringify(overpay.data));
      assert.equal(await prisma.payment.count({ where: { paymentGroupId: overpayGroup } }), 0);

      const rollbackFirst = await createInvoice(owner.businessId, owner.contactId, 400n);
      const rollbackSecond = await createInvoice(owner.businessId, owner.contactId, 400n);
      const rollbackGroup = randomUUID();
      const suffix = randomUUID().replaceAll("-", "");
      const functionName = `integration_fail_${suffix}`;
      const triggerName = `integration_fail_trigger_${suffix}`;
      try {
        await prisma.$executeRawUnsafe(`
          CREATE FUNCTION "${functionName}"() RETURNS trigger
          LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW."invoiceId" = '${rollbackSecond.id}' THEN
              RAISE EXCEPTION 'intentional integration rollback probe';
            END IF;
            RETURN NEW;
          END;
          $$
        `);
        await prisma.$executeRawUnsafe(`
          CREATE TRIGGER "${triggerName}"
          BEFORE INSERT ON "Payment"
          FOR EACH ROW EXECUTE FUNCTION "${functionName}"()
        `);

        const failed = await request(
          "/api/payments",
          groupBody({
            groupId: rollbackGroup,
            invoiceIds: [rollbackFirst.id, rollbackSecond.id],
            contactId: owner.contactId,
            amount: 700,
          }),
          cookie,
          rollbackGroup,
        );
        assert.equal(failed.status, 500, JSON.stringify(failed.data));
        assert.equal(await prisma.payment.count({ where: { paymentGroupId: rollbackGroup } }), 0);
        assert.equal(
          await prisma.payment.count({ where: { invoiceId: rollbackFirst.id } }),
          0,
          "The first allocation must also roll back when the next insert fails.",
        );
      } finally {
        await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}" ON "Payment"`);
        await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "${functionName}"()`);
      }
    });

    await t.test("uncleared grouped checks do not settle invoices; clearing is atomic and repeat-safe", async () => {
      const first = await createInvoice(owner.businessId, owner.contactId, 800n);
      const second = await createInvoice(owner.businessId, owner.contactId, 800n);
      const groupId = randomUUID();
      const created = await request(
        "/api/payments",
        {
          ...groupBody({
            groupId,
            invoiceIds: [first.id, second.id],
            contactId: owner.contactId,
            amount: 1200,
          }),
          method: "CHECK",
          checkNumber: `IT-${groupId.slice(0, 8)}`,
          checkIssuedAt: monthStart(),
          checkDueAt: monthEnd(),
        },
        cookie,
        groupId,
      );
      assert.equal(created.status, 201, JSON.stringify(created.data));

      let checkRows = await prisma.payment.findMany({
        where: { paymentGroupId: groupId },
        orderBy: { paymentGroupOrder: "asc" },
      });
      assert.equal(checkRows.length, 2);
      assert.ok(checkRows.every((row) => row.method === "CHECK" && !row.checkClearedAt));
      assert.ok(checkRows.every((row) => row.status === "CONFIRMED"));

      const pendingInvoice = await fetchJson(`/api/invoices/${first.id}`, cookie);
      assert.equal(pendingInvoice.data.invoice.balanceDue, "800");
      assert.equal(pendingInvoice.data.invoice.pendingCheckAmount, "800");

      const reportBeforeClear = await fetchJson(
        `/api/reports?from=${monthStart()}&to=${monthEnd()}`,
        cookie,
      );
      assert.equal(reportBeforeClear.response.status, 200);
      assert.equal(BigInt(reportBeforeClear.data.summary.receipts.amount), 2500n);
      assert.equal(
        BigInt(reportBeforeClear.data.summary.receiptBreakdown.unpassedChecks),
        1200n,
      );

      const clearUrl = `/api/payments/${checkRows[0].id}/clear-check`;
      const cleared = await request(clearUrl, { checkClearedAt: monthEnd() }, cookie);
      assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
      assert.equal(cleared.data.clearedCount, 2);
      checkRows = await prisma.payment.findMany({ where: { paymentGroupId: groupId } });
      assert.ok(checkRows.every((row) => row.checkClearedAt));
      const settledInvoice = await fetchJson(`/api/invoices/${first.id}`, cookie);
      assert.equal(settledInvoice.data.invoice.balanceDue, "0");
      assert.equal(settledInvoice.data.invoice.pendingCheckAmount, "0");

      const repeatedClear = await request(clearUrl, { checkClearedAt: monthEnd() }, cookie);
      assert.equal(repeatedClear.status, 409);
      const reportAfterClear = await fetchJson(
        `/api/reports?from=${monthStart()}&to=${monthEnd()}`,
        cookie,
      );
      assert.equal(reportAfterClear.response.status, 200);
      assert.equal(BigInt(reportAfterClear.data.summary.receipts.amount), 3700n);
      assert.equal(
        BigInt(reportAfterClear.data.summary.receiptBreakdown.unpassedChecks),
        0n,
      );
    });

    await t.test("group cancellation preserves history and cannot be applied twice", async () => {
      const first = await createInvoice(owner.businessId, owner.contactId, 500n);
      const second = await createInvoice(owner.businessId, owner.contactId, 500n);
      const groupId = randomUUID();
      const created = await request(
        "/api/payments",
        {
          ...groupBody({
            groupId,
            invoiceIds: [first.id, second.id],
            contactId: owner.contactId,
            amount: 600,
          }),
          method: "CHECK",
          checkNumber: `CANCEL-${groupId.slice(0, 8)}`,
          checkIssuedAt: monthStart(),
          checkDueAt: monthEnd(),
        },
        cookie,
        groupId,
      );
      assert.equal(created.status, 201, JSON.stringify(created.data));
      const cancelUrl = `/api/payments/${created.data.payments[0].id}/cancel`;
      const cancelled = await request(cancelUrl, { reason: "Integration cancellation" }, cookie);
      assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));
      assert.equal(cancelled.data.cancelledCount, 2);
      assert.equal(
        await prisma.payment.count({
          where: { paymentGroupId: groupId, status: "CANCELLED", cancelReason: "Integration cancellation" },
        }),
        2,
        "Cancellation must retain both payment rows and their history.",
      );
      const repeated = await request(cancelUrl, { reason: "Integration cancellation" }, cookie);
      assert.equal(repeated.status, 409);
    });

    await t.test("single-payment idempotency, concurrent overpayment protection, and authorization", async () => {
      const retryInvoice = await createInvoice(owner.businessId, owner.contactId, 1000n);
      const idempotencyKey = randomUUID();
      const singleBody = {
        id: idempotencyKey,
        contactId: owner.contactId,
        invoiceId: retryInvoice.id,
        type: "RECEIPT",
        method: "CASH",
        amount: 500,
      };
      const first = await request("/api/payments", singleBody, cookie, idempotencyKey);
      assert.equal(first.status, 201, JSON.stringify(first.data));
      const replay = await request("/api/payments", singleBody, cookie, idempotencyKey);
      assert.equal(replay.status, 201, JSON.stringify(replay.data));
      assert.equal(await prisma.payment.count({ where: { id: idempotencyKey } }), 1);

      const concurrentInvoice = await createInvoice(owner.businessId, owner.contactId, 1000n);
      const concurrentRequests = [randomUUID(), randomUUID()].map((id) =>
        request(
          "/api/payments",
          {
            id,
            contactId: owner.contactId,
            invoiceId: concurrentInvoice.id,
            type: "RECEIPT",
            method: "CASH",
            amount: 750,
          },
          cookie,
          id,
        ),
      );
      const concurrentResults = await Promise.all(concurrentRequests);
      assert.equal(concurrentResults.filter((result) => result.status === 201).length, 1);
      assert.ok(
        concurrentResults.every((result) => [201, 400, 409].includes(result.status)),
        JSON.stringify(concurrentResults.map((result) => result.data)),
      );
      const concurrentPayments = await prisma.payment.findMany({
        where: { invoiceId: concurrentInvoice.id, status: "CONFIRMED" },
      });
      assert.equal(concurrentPayments.length, 1);
      assert.equal(concurrentPayments.reduce((sum, row) => sum + row.amount, 0n), 750n);

      const otherBusiness = await createAccount("BUSINESS_OWNER", true);
      const foreignInvoice = await createInvoice(
        otherBusiness.businessId,
        otherBusiness.contactId,
        500n,
      );
      const ownedInvoice = await createInvoice(owner.businessId, owner.contactId, 500n);
      const foreignGroup = randomUUID();
      const foreignResult = await request(
        "/api/payments",
        groupBody({
          groupId: foreignGroup,
          invoiceIds: [ownedInvoice.id, foreignInvoice.id],
          contactId: owner.contactId,
          amount: 500,
        }),
        cookie,
        foreignGroup,
      );
      assert.equal(foreignResult.status, 400);
      assert.equal(await prisma.payment.count({ where: { paymentGroupId: foreignGroup } }), 0);

      const admin = await createAccount("SUPER_ADMIN", false);
      const denied = await request(
        "/api/payments",
        { type: "RECEIPT", method: "CASH", amount: 100 },
        `${admin.cookieName}=${admin.token}`,
      );
      assert.equal(denied.status, 401);
    });
  });
}

async function createAccount(role, withBusiness) {
  const suffix = randomUUID().replaceAll("-", "");
  const user = await prisma.user.create({
    data: {
      username: `integration_${suffix}`,
      passwordHash: "integration-test-only",
      fullName: "Integration Test",
      role,
      mustChangePassword: false,
    },
  });
  let business;
  let contact;
  if (withBusiness) {
    business = await prisma.business.create({
      data: { name: `Integration ${suffix}`, ownerId: user.id, currencyUnit: "RIAL" },
    });
    contact = await prisma.contact.create({
      data: {
        businessId: business.id,
        name: `Customer ${suffix}`,
        type: "CUSTOMER",
      },
    });
  }
  const token = randomBytes(32).toString("hex");
  await prisma.session.create({
    data: {
      userId: user.id,
      tokenHash: createHash("sha256").update(token).digest("hex"),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });
  return {
    businessId: business?.id,
    contactId: contact?.id,
    cookieName: "accounting_session",
    token,
  };
}

let invoiceSequence = 0;
async function createInvoice(businessId, contactId, total) {
  invoiceSequence += 1;
  return prisma.invoice.create({
    data: {
      businessId,
      contactId,
      type: "SALE",
      status: "ISSUED",
      invoiceNumber: `IT-${invoiceSequence}-${randomUUID().slice(0, 8)}`,
      subtotal: total,
      total,
      issuedAt: new Date(),
    },
  });
}

function groupBody({ groupId, invoiceIds, contactId, amount, discountAmount = 0 }) {
  return {
    paymentGroupId: groupId,
    invoiceIds,
    contactId,
    type: "RECEIPT",
    method: "CASH",
    amount,
    discountAmount,
    paidAt: new Date().toISOString(),
  };
}

async function fetchJson(path, cookie) {
  const response = await fetch(new URL(path, process.env.HIRAD_TEST_APP_URL), {
    headers: { cookie },
  });
  return { response, data: await response.json() };
}

async function request(path, body, cookie, idempotencyKey) {
  const response = await fetch(new URL(path, process.env.HIRAD_TEST_APP_URL), {
    method: "POST",
    headers: {
      cookie,
      "content-type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}

function monthStart() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
}

function monthEnd() {
  const now = new Date();
  const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;
}
