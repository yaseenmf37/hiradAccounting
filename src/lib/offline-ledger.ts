export type OfflineLedgerEntry = {
  id: string;
  kind?: string;
  date: string;
  title: string;
  reference: string | null;
  direction: "DEBIT" | "CREDIT" | "INFO";
  amount: string;
  description: string | null;
  balance: string;
  paymentMethod?: string;
  trackingNumber?: string | null;
  paymentDetails?: Record<string, string | null>;
  invoiceId?: string;
  signedAmount?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizedLedgerEntry(value: unknown): OfflineLedgerEntry | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.id !== "string" ||
    typeof value.date !== "string" ||
    typeof value.title !== "string" ||
    typeof value.direction !== "string" ||
    typeof value.amount !== "string" ||
    typeof value.balance !== "string"
  ) {
    return null;
  }
  if (
    value.direction !== "DEBIT" &&
    value.direction !== "CREDIT" &&
    value.direction !== "INFO"
  ) {
    return null;
  }
  return {
    id: value.id,
    kind: typeof value.kind === "string" ? value.kind : undefined,
    date: value.date,
    title: value.title,
    reference: typeof value.reference === "string" ? value.reference : null,
    direction: value.direction,
    amount: value.amount,
    description: typeof value.description === "string" ? value.description : null,
    balance: value.balance,
    ...(typeof value.paymentMethod === "string"
      ? { paymentMethod: value.paymentMethod }
      : {}),
    ...(typeof value.trackingNumber === "string" || value.trackingNumber === null
      ? { trackingNumber: value.trackingNumber as string | null }
      : {}),
    ...(isRecord(value.paymentDetails)
      ? { paymentDetails: value.paymentDetails as Record<string, string | null> }
      : {}),
    ...(typeof value.invoiceId === "string" ? { invoiceId: value.invoiceId } : {}),
    ...(typeof value.signedAmount === "string"
      ? { signedAmount: value.signedAmount }
      : {}),
  };
}

function toTehranDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tehran",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  return year && month && day ? `${year}-${month}-${day}` : null;
}

function decodeLedgerCursor(rawCursor: string | null) {
  if (!rawCursor) return null;
  try {
    const padded = rawCursor.replace(/-/g, "+").replace(/_/g, "/").padEnd(
      Math.ceil(rawCursor.length / 4) * 4,
      "=",
    );
    const decoded = JSON.parse(atob(padded)) as { date?: unknown; id?: unknown };
    if (typeof decoded.date !== "string" || typeof decoded.id !== "string") {
      return null;
    }
    return { date: decoded.date, id: decoded.id };
  } catch {
    return null;
  }
}

export function encodeOfflineLedgerCursor(date: string, id: string) {
  return btoa(JSON.stringify({ date, id }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function validateOfflineLedgerPageChain(
  pages: Array<{
    cursor: string | null;
    nextCursor: string | null;
    contactId?: string;
    entries: unknown[];
    transactionCount?: unknown;
  }>,
  options: {
    pageSize?: number;
    requireTransactionCount?: boolean;
    requireCanonicalEntries?: boolean;
  } = {},
) {
  if (pages.length === 0) {
    return {
      complete: false,
      message: "صفحه دفتر حساب آفلاین پیدا نشد.",
    };
  }
  const firstPages = pages.filter((page) => page.cursor === null);
  if (firstPages.length !== 1) {
    return {
      complete: false,
      message: "صفحه اول دفتر حساب آفلاین پیدا نشد یا تکراری است.",
    };
  }

  const cursorCounts = new Map<string, number>();
  for (const page of pages) {
    if (!page.cursor) continue;
    cursorCounts.set(page.cursor, (cursorCounts.get(page.cursor) ?? 0) + 1);
  }
  for (const [cursor, count] of cursorCounts) {
    if (count !== 1) {
      return {
        complete: false,
        message: `صفحه تکراری cursor دفتر حساب آفلاین وجود دارد: ${cursor}`,
      };
    }
  }

  const seenIds = new Set<string>();
  const ordered: typeof pages = [];
  let expectedTransactionCount: number | null = null;
  let totalEntries = 0;
  let cursor: string | null = null;
  const seenCursors = new Set<string>();
  for (let guard = 0; guard <= 2000; guard += 1) {
    const page = pages.find((candidate) => candidate.cursor === cursor);
    if (!page) {
      return {
        complete: false,
        message: "یک یا چند صفحه دفتر حساب آفلاین موجود نیست.",
      };
    }
    if (cursor && seenCursors.has(cursor)) {
      return {
        complete: false,
        message: "زنجیره cursor دفتر حساب آفلاین تکراری است.",
      };
    }
    if (cursor) seenCursors.add(cursor);
    if (options.pageSize && page.entries.length > options.pageSize) {
      return {
        complete: false,
        message: "اندازه صفحه دفتر حساب آفلاین از حد درخواست‌شده بیشتر است.",
      };
    }
    if (options.requireTransactionCount) {
      if (
        typeof page.transactionCount !== "number" ||
        !Number.isSafeInteger(page.transactionCount) ||
        page.transactionCount < 0 ||
        (expectedTransactionCount !== null &&
          page.transactionCount !== expectedTransactionCount)
      ) {
        return {
          complete: false,
          message: "تعداد تراکنش‌های صفحات دفتر حساب آفلاین یکسان یا معتبر نیست.",
        };
      }
      expectedTransactionCount ??= page.transactionCount;
    }
    for (const entry of page.entries) {
      if (
        !entry ||
        typeof entry !== "object" ||
        Array.isArray(entry) ||
        typeof (entry as { id?: unknown }).id !== "string" ||
        typeof (entry as { signedAmount?: unknown }).signedAmount !== "string"
      ) {
        return {
          complete: false,
          message: "اطلاعات اثر حسابداری در snapshot آفلاین ناقص است.",
        };
      }
      const id = (entry as { id: string }).id;
      if (options.requireCanonicalEntries) {
        const value = entry as Record<string, unknown>;
        const kinds = new Set([
          "INVOICE",
          "PURCHASE_RETURN",
          "SALES_RETURN",
          "PAYMENT",
          "PAYMENT_DISCOUNT",
          "CUSTOMER_CREDIT",
          "CUSTOMER_CREDIT_APPLICATION",
        ]);
        if (
          typeof value.date !== "string" ||
          Number.isNaN(Date.parse(value.date)) ||
          typeof value.kind !== "string" ||
          !kinds.has(value.kind) ||
          typeof value.direction !== "string" ||
          !["DEBIT", "CREDIT", "INFO"].includes(value.direction) ||
          typeof value.amount !== "string" ||
          typeof value.signedAmount !== "string"
        ) {
          return {
            complete: false,
            message: "اطلاعات مالی یکی از تراکنش‌های snapshot آفلاین ناقص است.",
          };
        }
        try {
          const canonicalAmount = canonicalLedgerSignedAmount({
            id,
            kind: value.kind as CanonicalLedgerNormalizedEntry["kind"],
            date: value.date,
            direction: value.direction as CanonicalLedgerNormalizedEntry["direction"],
            amount: value.amount,
            paymentMethod:
              typeof value.paymentMethod === "string"
                ? value.paymentMethod
                : undefined,
            checkClearedAt:
              typeof value.checkClearedAt === "string" ||
              value.checkClearedAt === null
                ? value.checkClearedAt
                : undefined,
            signedAmount: value.signedAmount,
          });
          if (canonicalAmount !== BigInt(value.signedAmount)) {
            throw new Error("ledger signed amount mismatch");
          }
        } catch {
          return {
            complete: false,
            message: "مبلغ ثبت‌شده یکی از تراکنش‌های snapshot آفلاین معتبر نیست.",
          };
        }
      }
      if (seenIds.has(id)) {
        return {
          complete: false,
          message: "ردیف تکراری در snapshot دفتر حساب آفلاین وجود دارد.",
        };
      }
      seenIds.add(id);
    }
    totalEntries += page.entries.length;
    if (options.pageSize && page.nextCursor !== null) {
      const lastEntry = page.entries.at(-1) as
        | { id?: unknown; date?: unknown }
        | undefined;
      if (
        page.entries.length !== options.pageSize ||
        !lastEntry ||
        typeof lastEntry.id !== "string" ||
        typeof lastEntry.date !== "string" ||
        page.nextCursor !== encodeOfflineLedgerCursor(lastEntry.date, lastEntry.id)
      ) {
        return {
          complete: false,
          message: "مرز صفحه یا cursor دفتر حساب آفلاین با آخرین تراکنش مطابقت ندارد.",
        };
      }
    }
    ordered.push(page);
    if (page.nextCursor === null) {
      if (ordered.length !== pages.length) {
        return {
          complete: false,
          message: "در snapshot دفتر حساب صفحه اضافه یا جدا از زنجیره وجود دارد.",
        };
      }
      if (
        options.requireTransactionCount &&
        expectedTransactionCount !== totalEntries
      ) {
        return {
          complete: false,
          message: "تعداد تراکنش‌های دریافت‌شده با خلاصه دفتر حساب آفلاین مطابقت ندارد.",
        };
      }
      return { complete: true, pages: ordered };
    }

    cursor = page.nextCursor;
  }
  return {
    complete: false,
    message: "زنجیره صفحه‌بندی دفتر حساب آفلاین بیش از حد ادامه یافت.",
  };
}

export function validateOfflineContactInvoicePageChain(
  pages: Array<{
    cursor: string | null;
    nextCursor: string | null;
    invoices: unknown[];
  }>,
  pageSize = 50,
) {
  if (pages.length === 0 || pages.filter((page) => page.cursor === null).length !== 1) {
    return {
      complete: false,
      message: "صفحه اول فاکتورهای طرف حساب آفلاین پیدا نشد یا تکراری است.",
    };
  }

  const seenCursors = new Set<string>();
  const seenIds = new Set<string>();
  const ordered: typeof pages = [];
  let cursor: string | null = null;

  for (let guard = 0; guard <= 2000; guard += 1) {
    const page = pages.find((candidate) => candidate.cursor === cursor);
    if (!page) {
      return {
        complete: false,
        message: "یک یا چند صفحه فاکتورهای طرف حساب آفلاین موجود نیست.",
      };
    }
    if (cursor && seenCursors.has(cursor)) {
      return {
        complete: false,
        message: "زنجیره cursor فاکتورهای طرف حساب آفلاین تکراری است.",
      };
    }
    if (cursor) seenCursors.add(cursor);
    if (page.invoices.length > pageSize) {
      return {
        complete: false,
        message: "اندازه صفحه فاکتورهای آفلاین از حد درخواست‌شده بیشتر است.",
      };
    }

    let lastInvoice: { id: string; invoiceDate: string } | null = null;
    for (const value of page.invoices) {
      if (
        !isRecord(value) ||
        typeof value.id !== "string" ||
        typeof value.invoiceDate !== "string" ||
        Number.isNaN(Date.parse(value.invoiceDate)) ||
        typeof value.balanceDue !== "string" ||
        typeof value.total !== "string" ||
        typeof value.paidAmount !== "string" ||
        typeof value.discountAmount !== "string" ||
        typeof value.creditAppliedAmount !== "string" ||
        typeof value.type !== "string" ||
        !["SALE", "PURCHASE"].includes(value.type) ||
        typeof value.invoiceNumber !== "string" ||
        !Array.isArray(value.paymentMethods)
      ) {
        return {
          complete: false,
          message: "اطلاعات یکی از فاکتورهای snapshot آفلاین ناقص یا نامعتبر است.",
        };
      }
      try {
        for (const amount of [
          value.balanceDue,
          value.total,
          value.paidAmount,
          value.discountAmount,
          value.creditAppliedAmount,
        ]) {
          BigInt(amount);
        }
        if (BigInt(value.balanceDue) < 0n) throw new Error("negative invoice balance");
      } catch {
        return {
          complete: false,
          message: "مانده یکی از فاکتورهای snapshot آفلاین معتبر نیست.",
        };
      }
      if (seenIds.has(value.id)) {
        return {
          complete: false,
          message: "فاکتور تکراری در snapshot آفلاین وجود دارد.",
        };
      }
      seenIds.add(value.id);
      lastInvoice = { id: value.id, invoiceDate: value.invoiceDate };
    }

    if (page.nextCursor !== null) {
      if (
        page.invoices.length !== pageSize ||
        !lastInvoice ||
        page.nextCursor !== encodeOfflineLedgerCursor(
          lastInvoice.invoiceDate,
          lastInvoice.id,
        )
      ) {
        return {
          complete: false,
          message: "مرز صفحه یا cursor فاکتورهای آفلاین با آخرین فاکتور مطابقت ندارد.",
        };
      }
    }

    ordered.push(page);
    if (page.nextCursor === null) {
      if (ordered.length !== pages.length) {
        return {
          complete: false,
          message: "در snapshot فاکتورها صفحه اضافه یا جدا از زنجیره وجود دارد.",
        };
      }
      return { complete: true, pages: ordered };
    }
    cursor = page.nextCursor;
  }

  return {
    complete: false,
    message: "زنجیره صفحه‌بندی فاکتورهای آفلاین بیش از حد ادامه یافت.",
  };
}

export type CanonicalLedgerNormalizedEntry = {
  id: string;
  kind: OfflineLedgerEntry["kind"];
  date: string;
  direction: OfflineLedgerEntry["direction"];
  amount: string;
  paymentMethod?: string;
  checkClearedAt?: string | null;
  signedAmount: string;
};

export function canonicalLedgerSignedAmount(
  entry: CanonicalLedgerNormalizedEntry,
) {
  const amount = BigInt(entry.amount);
  if (
    entry.kind === "INVOICE"
  ) {
    return entry.direction === "DEBIT" ? amount : -amount;
  }
  if (entry.kind === "PURCHASE_RETURN") return amount;
  if (entry.kind === "SALES_RETURN") return -amount;
  if (entry.kind === "PAYMENT_DISCOUNT") return -amount;
  if (entry.kind === "CUSTOMER_CREDIT" || entry.kind === "CUSTOMER_CREDIT_APPLICATION") {
    return 0n;
  }
  if (entry.kind === "PAYMENT") {
    if (
      entry.paymentMethod === "LEDGER" ||
      (
        entry.paymentMethod === "CHECK" &&
        !entry.checkClearedAt
      )
    ) {
      return 0n;
    }
    return entry.direction === "CREDIT" ? -amount : amount;
  }
  return 0n;
}

export function calculateCanonicalLedgerSummary(
  openingBalance: bigint,
  rangeEntries: CanonicalLedgerNormalizedEntry[],
) {
  let rangeDelta = 0n;
  let totalDebit = 0n;
  let totalCredit = 0n;
  for (const entry of rangeEntries) {
    rangeDelta += BigInt(entry.signedAmount);
    if (entry.direction === "DEBIT") totalDebit += BigInt(entry.amount);
    if (entry.direction === "CREDIT") totalCredit += BigInt(entry.amount);
  }
  const balance = openingBalance + rangeDelta;
  return {
    openingBalance: openingBalance.toString(),
    totalDebit: totalDebit.toString(),
    totalCredit: totalCredit.toString(),
    rangeDelta: rangeDelta.toString(),
    balance: balance.toString(),
    transactionCount: rangeEntries.length,
    balanceStatus:
      balance > 0n
        ? "CONTACT_OWES_BUSINESS"
        : balance < 0n
          ? "BUSINESS_OWES_CONTACT"
          : "SETTLED",
  };
}

export function calculateCanonicalLedgerSummaryValues(
  openingBalance: bigint,
  rangeDelta: bigint,
  totalDebit: bigint,
  totalCredit: bigint,
  transactionCount: number,
) {
  const balance = openingBalance + rangeDelta;
  return {
    openingBalance: openingBalance.toString(),
    totalDebit: totalDebit.toString(),
    totalCredit: totalCredit.toString(),
    rangeDelta: rangeDelta.toString(),
    balance: balance.toString(),
    transactionCount,
    balanceStatus:
      balance > 0n
        ? "CONTACT_OWES_BUSINESS"
        : balance < 0n
          ? "BUSINESS_OWES_CONTACT"
          : "SETTLED",
  };
}

export function calculateCanonicalLedgerRunningPage(
  entries: CanonicalLedgerNormalizedEntry[],
  pageOpeningBalance: bigint,
) {
  let runningBalance = pageOpeningBalance;
  return entries.map((entry) => {
    runningBalance += BigInt(entry.signedAmount);
    return {
      ...entry,
      balance: runningBalance.toString(),
    };
  });
}

export function buildOfflineLedgerResponse(
  payloads: unknown[],
  options: {
    contactId: string;
    contact?: unknown;
    limit?: number;
    startDate?: string | null;
    endDate?: string | null;
    cursor?: string | null;
  },
) {
  if (payloads.length === 0) {
    return {
      offlineIncomplete: true,
      message: "اطلاعات دفتر حساب آفلاین کامل نیست؛ گردش حساب قطعی قابل نمایش نیست.",
    };
  }
  const entries: OfflineLedgerEntry[] = [];
  const seen = new Set<string>();
  let availableCustomerCredit: string | null = null;
  let fallbackContact: unknown = options.contact ?? null;

  for (const payload of payloads) {
    if (!isRecord(payload)) continue;
    if (isRecord(payload.contact)) fallbackContact = payload.contact;
    if (isRecord(payload.customerCredit)) {
      const amount = payload.customerCredit.availableAmount;
      if (typeof amount === "string") availableCustomerCredit = amount;
    }
    if (!Array.isArray(payload.entries)) continue;
    for (const rawEntry of payload.entries) {
      const entry = normalizedLedgerEntry(rawEntry);
      if (!entry) continue;
      if (seen.has(entry.id)) {
        return {
          offlineIncomplete: true,
          message: "ردیف تکراری در snapshot دفتر حساب آفلاین وجود دارد.",
        };
      }
      seen.add(entry.id);
      entries.push(entry);
    }
  }

  if (entries.length === 0) {
    const transactionCounts = payloads
      .map((payload) => isRecord(payload) ? payload.summary : null)
      .filter((summary): summary is Record<string, unknown> => isRecord(summary));
    const allCompleteEmpty = transactionCounts.length > 0 &&
      transactionCounts.every((summary) => summary.transactionCount === 0);
    if (!allCompleteEmpty) {
      return {
        offlineIncomplete: true,
        message: "اطلاعات دفتر حساب آفلاین کامل نیست؛ هیچ ردیف حسابداری قابل تأیید نیست.",
      };
    }
    return {
      contact: fallbackContact,
      summary: {
        openingBalance: "0",
        totalDebit: "0",
        totalCredit: "0",
        balance: "0",
        balanceStatus: "SETTLED",
        transactionCount: 0,
      },
      customerCredit: {
        availableAmount: availableCustomerCredit ?? "0",
      },
      entries: [],
      total: 0,
      nextCursor: null,
    };
  }

  const canonicalEntries: CanonicalLedgerNormalizedEntry[] = [];
  for (const entry of entries) {
    if (typeof entry.signedAmount !== "string") {
      return {
        offlineIncomplete: true,
        message: "اطلاعات دفتر حساب آفلاین ناقص است؛ شناسه اثر حسابداری ردیف‌ها موجود نیست.",
      };
    }
    const canonicalSignedAmount = canonicalLedgerSignedAmount({
      id: entry.id,
      kind: entry.kind,
      date: entry.date,
      direction: entry.direction,
      amount: entry.amount,
      paymentMethod: entry.paymentMethod,
      checkClearedAt: entry.paymentDetails?.checkClearedAt ?? null,
      signedAmount: entry.signedAmount,
    });
    if (canonicalSignedAmount.toString() !== entry.signedAmount) {
      return {
        offlineIncomplete: true,
        message: "اثر حسابداری snapshot آفلاین با قوانین حسابداری تطابق ندارد.",
      };
    }
    canonicalEntries.push({
      id: entry.id,
      kind: entry.kind,
      date: entry.date,
      direction: entry.direction,
      amount: entry.amount,
      paymentMethod: entry.paymentMethod,
      checkClearedAt: entry.paymentDetails?.checkClearedAt ?? null,
      signedAmount: entry.signedAmount,
    });
  }

  const startDate = options.startDate ?? null;
  const endDate = options.endDate ?? null;
  let openingBalance = 0n;
  if (startDate) {
    for (let index = 0; index < canonicalEntries.length; index += 1) {
      const entryDate = toTehranDate(canonicalEntries[index].date);
      if (entryDate && entryDate < startDate) {
        openingBalance += BigInt(canonicalEntries[index].signedAmount);
      }
    }
  }

  const inRange = canonicalEntries.filter((entry) => {
    const entryDate = toTehranDate(entry.date);
    if (!entryDate) return false;
    if (startDate && entryDate < startDate) return false;
    if (endDate && entryDate > endDate) return false;
    return true;
  });

  const rangeEntries = inRange.map((entry) => {
    return { entry, signedAmount: BigInt(entry.signedAmount) };
  });

  const cursor = decodeLedgerCursor(options.cursor ?? null);
  if (options.cursor && !cursor) {
    return {
      offlineIncomplete: true,
      message: "اطلاعات صفحه‌بندی دفتر حساب آفلاین کامل نیست.",
    };
  }

  let pageEntries = rangeEntries;
  let cursorIndex = -1;
  if (cursor) {
    cursorIndex = rangeEntries.findIndex(
      ({ entry }) => entry.date === cursor.date && entry.id === cursor.id,
    );
    if (cursorIndex < 0) {
      return {
        offlineIncomplete: true,
        message: "نشانگر صفحه دفتر حساب در snapshot کامل آفلاین پیدا نشد.",
      };
    }
    pageEntries = rangeEntries.slice(cursorIndex + 1);
  }

  let pageOpening = openingBalance;
  if (cursorIndex >= 0) {
    for (let index = 0; index <= cursorIndex; index += 1) {
      pageOpening += rangeEntries[index].signedAmount;
    }
  }

  const limit = options.limit ?? 50;
  const hasMore = pageEntries.length > limit;
  const page = hasMore ? pageEntries.slice(0, limit) : pageEntries;
  const canonicalPageEntries = page.map(({ entry, signedAmount }) => {
    const canonicalEntry = canonicalEntries.find((candidate) => candidate.id === entry.id);
    return {
      ...(canonicalEntry ?? {
        id: entry.id,
        kind: entry.kind,
        date: entry.date,
        direction: entry.direction,
        amount: entry.amount,
        paymentMethod: entry.paymentMethod,
        signedAmount: signedAmount.toString(),
      }),
      signedAmount: signedAmount.toString(),
    };
  });
  const serializedPage = calculateCanonicalLedgerRunningPage(
    canonicalPageEntries,
    pageOpening,
  );
  const serializedEntries = serializedPage.map((canonicalEntry) => {
    const original = page.find(({ entry }) => entry.id === canonicalEntry.id)?.entry;
    return original
      ? { ...original, balance: canonicalEntry.balance }
      : null;
  }).filter((entry) => entry !== null);

  const lastEntry = page.at(-1)?.entry;
  const nextCursor = hasMore && lastEntry
    ? encodeOfflineLedgerCursor(lastEntry.date, lastEntry.id)
    : null;

  const canonicalRangeEntries = rangeEntries.map(({ entry, signedAmount }) => {
    const canonicalEntry = canonicalEntries.find((candidate) => candidate.id === entry.id);
    return canonicalEntry
      ? { ...canonicalEntry, signedAmount: signedAmount.toString() }
      : {
          id: entry.id,
          kind: entry.kind,
          date: entry.date,
          direction: entry.direction,
          amount: entry.amount,
          paymentMethod: entry.paymentMethod,
          signedAmount: signedAmount.toString(),
        };
  });
  const canonicalSummary = calculateCanonicalLedgerSummary(
    openingBalance,
    canonicalRangeEntries,
  );

  return {
    contact: fallbackContact,
    summary: {
      openingBalance: canonicalSummary.openingBalance,
      totalDebit: canonicalSummary.totalDebit,
      totalCredit: canonicalSummary.totalCredit,
      balance: canonicalSummary.balance,
      balanceStatus: canonicalSummary.balanceStatus,
      transactionCount: canonicalSummary.transactionCount,
    },
    customerCredit: {
      availableAmount: availableCustomerCredit ?? "0",
    },
    entries: serializedEntries,
    total: rangeEntries.length,
    nextCursor,
  };
}

export function buildOfflineContactInvoicesResponse(
  payloads: unknown[],
  options: {
    limit?: number;
    settlement?: "all" | "settled" | "outstanding";
    startDate?: string | null;
    endDate?: string | null;
    cursor?: string | null;
  },
) {
  const byId = new Map<string, Record<string, unknown>>();
  const seenInvoiceIds = new Set<string>();
  let validPageCount = 0;
  for (const payload of payloads) {
    if (!isRecord(payload) || !Array.isArray(payload.invoices)) {
      return {
        offlineIncomplete: true,
        message: "اطلاعات صفحه فاکتورهای طرف حساب آفلاین نامعتبر است.",
      };
    }
    validPageCount += 1;
    for (const invoice of payload.invoices) {
      if (
        !isRecord(invoice) ||
        typeof invoice.id !== "string" ||
        typeof invoice.invoiceDate !== "string" ||
        typeof invoice.balanceDue !== "string"
      ) {
        return {
          offlineIncomplete: true,
          message: "اطلاعات فاکتورهای snapshot آفلاین ناقص است.",
        };
      }
      if (seenInvoiceIds.has(invoice.id)) {
        return {
          offlineIncomplete: true,
          message: "ردیف تکراری در snapshot فاکتورهای طرف حساب آفلاین وجود دارد.",
        };
      }
      seenInvoiceIds.add(invoice.id);
      byId.set(invoice.id, invoice);
    }
  }

  if (validPageCount === 0) {
    return {
      offlineIncomplete: true,
      message: "اطلاعات فاکتورهای طرف حساب آفلاین کامل نیست.",
    };
  }

  let invoices = [...byId.values()].filter((invoice) => {
    const invoiceDate = typeof invoice.invoiceDate === "string"
      ? invoice.invoiceDate.slice(0, 10)
      : null;
    if (options.startDate && (!invoiceDate || invoiceDate < options.startDate)) {
      return false;
    }
    if (options.endDate && (!invoiceDate || invoiceDate > options.endDate)) {
      return false;
    }
    if (options.settlement === "settled") {
      return typeof invoice.balanceDue === "string"
        ? BigInt(invoice.balanceDue) === 0n
        : false;
    }
    if (options.settlement === "outstanding") {
      return typeof invoice.balanceDue === "string"
        ? BigInt(invoice.balanceDue) > 0n
        : false;
    }
    return true;
  });

  const cursor = decodeLedgerCursor(options.cursor ?? null);
  if (options.cursor && !cursor) {
    return {
      offlineIncomplete: true,
      message: "نشانگر صفحه‌بندی فاکتورهای آفلاین معتبر نیست.",
    };
  }
  if (cursor) {
    const cursorIndex = invoices.findIndex(
      (invoice) =>
        invoice.invoiceDate === cursor.date &&
        invoice.id === cursor.id,
    );
    if (cursorIndex < 0) {
      return {
        offlineIncomplete: true,
        message: "نشانگر صفحه فاکتور در snapshot کامل آفلاین پیدا نشد.",
      };
    }
    invoices = invoices.slice(cursorIndex + 1);
  }

  const limit = options.limit ?? 50;
  const hasMore = invoices.length > limit;
  const page = hasMore ? invoices.slice(0, limit) : invoices;
  const last = page.at(-1);
  const nextCursor = hasMore && last
    ? encodeOfflineLedgerCursor(
        typeof last.invoiceDate === "string" ? last.invoiceDate : "",
        String(last.id),
      )
    : null;

  return {
    invoices: page,
    nextCursor,
  };
}
