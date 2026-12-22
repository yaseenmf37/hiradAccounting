"use client";

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Eye, ExternalLink, Printer, RefreshCw, Search, X } from "lucide-react";
import DatePicker from "react-multi-date-picker";
import DateObject from "react-date-object";
import persian from "react-date-object/calendars/persian";
import persian_fa from "react-date-object/locales/persian_fa";
import { formatInvoiceDate, invoiceDateToDay } from "@/lib/invoice-dates";
import { filterOfflineReturnsByDate } from "@/lib/offline-return-filters";
import { formatMoney } from "@/lib/currency";
import useDebouncedValue from "@/hooks/use-debounced-value";
import ReturnPrintView, { type ReturnPrintData } from "./return-print-view";
import {
  getCachedEndpointCollection,
  getOfflineAccountKey,
  isOfflineWorkspaceUnlocked,
} from "@/lib/offline-storage";

type CurrencyUnit = "RIAL" | "TOMAN";
type ReturnTypeFilter = "ALL" | "SALE" | "PURCHASE";

type ReturnListItem = {
  id: string;
  type: "SALE" | "PURCHASE";
  returnNumber: string;
  invoiceId: string;
  invoiceNumber: string;
  contactName: string;
  contactId: string | null;
  createdAt: string;
  total: string;
  description: string | null;
  itemCount: number;
  items: {
    id: string;
    productId: string;
    productName: string;
    productSku: string | null;
    productUnit: string;
    quantity: string;
    amount: string;
    unitPrice: string | null;
  }[];
  payments: {
    id: string;
    method: string;
    amount: string;
    status: string;
    checkClearedAt: string | null;
  }[];
};

type ReturnDetail = ReturnPrintData & {
  id: string;
  contactName: string;
  payments: {
    id: string;
    method: string;
    amount: string;
    status: string;
    description: string | null;
    paidAt: string;
    checkNumber: string | null;
    checkIssuedAt: string | null;
    checkDueAt: string | null;
    checkClearedAt: string | null;
    payableTo: string | null;
    destinationDetails: string | null;
  }[];
};

const METHOD_LABELS: Record<string, string> = {
  CASH: "نقدی",
  CHECK: "چک",
  CARD_TO_CARD: "کارت‌به‌کارت",
  POS: "کارتخوان",
  LEDGER: "دفتر کل",
};

const quantityFormat = new Intl.NumberFormat("fa-IR", {
  maximumFractionDigits: 0,
});

function formatQuantity(value: string) {
  const number = Number(value);
  return Number.isFinite(number) ? quantityFormat.format(number) : "—";
}

function refundBadge(entry: ReturnListItem) {
  if (entry.payments.length === 0) {
    return {
      label: "بدون بازپرداخت",
      className: "bg-slate-500/10 text-slate-300 ring-slate-500/30",
    };
  }
  const hasPendingCheck = entry.payments.some(
    (payment) => payment.method === "CHECK" && !payment.checkClearedAt
  );
  return hasPendingCheck
    ? {
        label: "بازپرداخت: چک در انتظار",
        className: "bg-amber-500/10 text-amber-300 ring-amber-500/30",
      }
    : {
        label: "بازپرداخت ثبت‌شده",
        className: "bg-green-500/10 text-green-300 ring-green-500/30",
      };
}

export default function ReturnsClient({
  currencyUnit,
  userId,
  businessId,
  onOpenInvoice,
}: {
  currencyUnit: CurrencyUnit;
  userId: string;
  businessId: string;
  onOpenInvoice: (request: { id: string; type: "SALE" | "PURCHASE" }) => void;
}) {
  const [typeFilter, setTypeFilter] = useState<ReturnTypeFilter>("ALL");
  const [searchInput, setSearchInput] = useState("");
  const debouncedSearch = useDebouncedValue(searchInput.trim(), 400);
  const [fromDate, setFromDate] = useState<DateObject | null>(null);
  const [toDate, setToDate] = useState<DateObject | null>(null);
  const [limit, setLimit] = useState(50);

  const [returns, setReturns] = useState<ReturnListItem[]>([]);
  const [hasNextPage, setHasNextPage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [detail, setDetail] = useState<ReturnDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [printReturn, setPrintReturn] = useState<ReturnDetail | null>(null);

  const loadReturns = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({
        type: typeFilter,
        limit: String(limit),
      });
      if (debouncedSearch) params.set("search", debouncedSearch);
      if (fromDate) params.set("from", invoiceDateToDay(fromDate));
      if (toDate) params.set("to", invoiceDateToDay(toDate));

      const response = await fetch(`/api/returns?${params.toString()}`, {
        cache: "no-store",
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(
          typeof data?.message === "string"
            ? data.message
            : "دریافت تاریخچه مرجوعی‌ها ناموفق بود."
        );
      }
      setReturns(Array.isArray(data.returns) ? data.returns : []);
      setHasNextPage(Boolean(data.hasNextPage));
    } catch (err) {
      if (!navigator.onLine || err instanceof TypeError) {
        try {
          const account = getOfflineAccountKey(userId, businessId);
          if (!isOfflineWorkspaceUnlocked(account)) {
            throw new Error("برای مشاهده مرجوعی‌های ذخیره‌شده، قفل محلی حساب را باز کنید.");
          }
          const cached = await getCachedEndpointCollection(
            account,
            "/api/returns",
            "returns",
          ) as ReturnListItem[];
          const fromDay = fromDate ? invoiceDateToDay(fromDate) : null;
          const toDay = toDate ? invoiceDateToDay(toDate) : null;
          const dateFiltered = filterOfflineReturnsByDate(cached, fromDay, toDay);
          const filtered = dateFiltered
            .filter((entry) =>
              typeFilter === "ALL" || entry.type === typeFilter,
            )
            .filter((entry) => {
              const query = debouncedSearch.trim().toLocaleLowerCase();
              return !query ||
                `${entry.returnNumber} ${entry.invoiceNumber} ${entry.contactName}`
                  .toLocaleLowerCase()
                  .includes(query);
            });
          setReturns(filtered.slice(0, limit));
          setHasNextPage(filtered.length > limit);
          setError("");
          return;
        } catch (cacheError) {
          console.error("Offline returns load failed:", cacheError);
        }
      }
      setError(err instanceof Error ? err.message : "خطای غیرمنتظره رخ داد.");
      setReturns([]);
    } finally {
      setLoading(false);
    }
  }, [typeFilter, debouncedSearch, fromDate, toDate, limit, userId, businessId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loadReturns performs the initial fetch and manages loading state
    void loadReturns();
  }, [loadReturns]);

  const openDetail = async (entry: ReturnListItem) => {
    setDetailLoading(true);
    setError("");
    try {
      const response = await fetch(
        `/api/returns/${entry.id}?type=${entry.type}`,
        { cache: "no-store" }
      );
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(
          typeof data?.message === "string"
            ? data.message
            : "دریافت جزئیات مرجوعی ناموفق بود."
        );
      }
      const returnDetail = data?.return;
      if (
        !returnDetail ||
        typeof returnDetail !== "object" ||
        returnDetail.id !== entry.id ||
        returnDetail.type !== entry.type ||
        !Array.isArray(returnDetail.items) ||
        !Array.isArray(returnDetail.payments)
      ) {
        throw new Error("جزئیات کامل مرجوعی در دسترس نیست.");
      }
      setDetail(returnDetail as ReturnDetail);
    } catch (err) {
      setError(err instanceof Error ? err.message : "خطای غیرمنتظره رخ داد.");
    } finally {
      setDetailLoading(false);
    }
  };

  const printDetail = (target: ReturnDetail) => {
    setPrintReturn(target);
    const cleanup = () => document.body.classList.remove("printing-invoice");
    // چاپ در فریم بعدی انجام می‌شود تا کامپوننت چاپ در DOM قرار بگیرد.
    requestAnimationFrame(() => {
      document.body.classList.add("printing-invoice");
      window.addEventListener("afterprint", cleanup, { once: true });
      try {
        window.print();
      } catch (printError) {
        window.removeEventListener("afterprint", cleanup);
        cleanup();
        console.error("Return print preview could not be opened:", printError);
        setError("پیش‌نمایش چاپ باز نشد. مرورگر را بررسی و دوباره تلاش کنید.");
      }
    });
  };

  const typeTabs: { value: ReturnTypeFilter; label: string }[] = [
    { value: "ALL", label: "همه مرجوعی‌ها" },
    { value: "SALE", label: "مرجوعی فروش" },
    { value: "PURCHASE", label: "مرجوعی خرید" },
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        {typeTabs.map((tab) => (
          <button
            key={tab.value}
            type="button"
            onClick={() => {
              setTypeFilter(tab.value);
              setLimit(50);
            }}
            className={`rounded-xl px-4 py-2.5 text-sm transition ${
              typeFilter === tab.value
                ? "bg-green-500/15 text-green-300 ring-1 ring-green-500/40"
                : "border border-[#263341] bg-[#111820] text-slate-300 hover:border-green-500/40"
            }`}
          >
            {tab.label}
          </button>
        ))}
        <button
          type="button"
          onClick={() => void loadReturns()}
          disabled={loading}
          className="flex items-center gap-2 rounded-xl border border-[#263341] bg-[#111820] px-4 py-2.5 text-sm text-slate-300 transition hover:border-green-500/40 disabled:opacity-50"
        >
          <RefreshCw size={15} className={loading ? "animate-spin" : ""} />
          بروزرسانی
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative">
          <Search
            size={16}
            className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-slate-500"
          />
          <input
            value={searchInput}
            onChange={(event) => {
              setSearchInput(event.target.value);
              setLimit(50);
            }}
            placeholder="جستجو: شماره فاکتور، شماره رسید مرجوعی، نام طرف حساب…"
            className="w-80 max-w-full rounded-xl border border-[#263341] bg-[#111820] py-2.5 pl-3 pr-9 text-sm text-white outline-none placeholder:text-slate-500 focus:border-green-500/50"
          />
        </div>
        <span className="text-xs text-slate-400">بازه تاریخ ثبت مرجوعی:</span>
        <DatePicker
          value={fromDate}
          calendar={persian}
          locale={persian_fa}
          format="YYYY/MM/DD"
          inputClass="w-36 rounded-lg border border-[#263341] bg-[#111820] px-3 py-2 text-sm text-white outline-none"
          placeholder="از تاریخ"
          onChange={(value) => {
            setLimit(50);
            setFromDate(value instanceof DateObject ? value : null);
          }}
        />
        <DatePicker
          value={toDate}
          calendar={persian}
          locale={persian_fa}
          format="YYYY/MM/DD"
          inputClass="w-36 rounded-lg border border-[#263341] bg-[#111820] px-3 py-2 text-sm text-white outline-none"
          placeholder="تا تاریخ"
          onChange={(value) => {
            setLimit(50);
            setToDate(value instanceof DateObject ? value : null);
          }}
        />
        {(fromDate || toDate || debouncedSearch) && (
          <button
            type="button"
            onClick={() => {
              setFromDate(null);
              setToDate(null);
              setSearchInput("");
              setLimit(50);
            }}
            className="rounded-lg border border-[#263341] bg-[#111820] px-3 py-2 text-xs text-slate-300 transition hover:border-green-500/40"
          >
            حذف فیلترها
          </button>
        )}
      </div>

      {error && (
        <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300">
          {error}
        </div>
      )}

      <div className="overflow-hidden rounded-2xl border border-[#222d38] bg-[#111820]">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[820px] text-right text-sm">
            <thead>
              <tr className="border-b border-[#222d38] text-xs text-slate-400">
                <th className="px-4 py-3 font-medium">نوع مرجوعی</th>
                <th className="px-4 py-3 font-medium">شماره رسید مرجوعی</th>
                <th className="px-4 py-3 font-medium">فاکتور اصلی</th>
                <th className="px-4 py-3 font-medium">طرف حساب</th>
                <th className="px-4 py-3 font-medium">تاریخ ثبت</th>
                <th className="px-4 py-3 font-medium">تعداد اقلام</th>
                <th className="px-4 py-3 font-medium">مبلغ مرجوعی</th>
                <th className="px-4 py-3 font-medium">وضعیت بازپرداخت</th>
                <th className="px-4 py-3 font-medium">عملیات</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={9} className="px-4 py-10 text-center text-slate-400">
                    در حال بارگذاری تاریخچه مرجوعی‌ها…
                  </td>
                </tr>
              ) : returns.length === 0 ? (
                <tr>
                  <td colSpan={9} className="px-4 py-10 text-center text-slate-400">
                    مرجوعی‌ای با این فیلترها یافت نشد.
                  </td>
                </tr>
              ) : (
                returns.map((entry) => {
                  const badge = refundBadge(entry);
                  return (
                    <tr
                      key={`${entry.type}-${entry.id}`}
                      className="border-b border-[#1b2530] last:border-0 hover:bg-white/[0.02]"
                    >
                      <td className="px-4 py-3">
                        <span
                          className={`inline-flex rounded-full px-2.5 py-1 text-[11px] ring-1 ${
                            entry.type === "SALE"
                              ? "bg-sky-500/10 text-sky-300 ring-sky-500/30"
                              : "bg-violet-500/10 text-violet-300 ring-violet-500/30"
                          }`}
                        >
                          {entry.type === "SALE" ? "مرجوعی فروش" : "مرجوعی خرید"}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-slate-200">{entry.returnNumber}</td>
                      <td className="px-4 py-3">
                        <button
                          type="button"
                          onClick={() =>
                            onOpenInvoice({ id: entry.invoiceId, type: entry.type })
                          }
                          className="inline-flex items-center gap-1 text-green-300 transition hover:text-green-200 hover:underline"
                          title="مشاهده فاکتور اصلی"
                        >
                          {entry.invoiceNumber}
                          <ExternalLink size={13} />
                        </button>
                      </td>
                      <td className="px-4 py-3 text-slate-200">{entry.contactName}</td>
                      <td className="px-4 py-3 text-slate-300">
                        {formatInvoiceDate(entry.createdAt)}
                      </td>
                      <td className="px-4 py-3 text-slate-300">
                        {new Intl.NumberFormat("fa-IR").format(entry.itemCount)} قلم
                      </td>
                      <td className="px-4 py-3 font-medium text-white">
                        {formatMoney(BigInt(entry.total), currencyUnit)}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-flex rounded-full px-2.5 py-1 text-[11px] ring-1 ${badge.className}`}
                        >
                          {badge.label}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <button
                          type="button"
                          onClick={() => void openDetail(entry)}
                          disabled={detailLoading}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-[#263341] bg-[#16202a] px-3 py-1.5 text-xs text-slate-200 transition hover:border-green-500/40 disabled:opacity-50"
                        >
                          <Eye size={14} />
                          جزئیات
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        {hasNextPage && (
          <div className="border-t border-[#222d38] px-4 py-3 text-center">
            <button
              type="button"
              onClick={() => setLimit((prev) => prev + 50)}
              className="rounded-xl border border-[#263341] bg-[#16202a] px-4 py-2 text-sm text-slate-200 transition hover:border-green-500/40"
            >
              بارگذاری بیشتر
            </button>
          </div>
        )}
      </div>

      {detail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/70 p-4 backdrop-blur-sm">
          <div className="w-full max-w-3xl rounded-2xl border border-[#263341] bg-[#111820] shadow-2xl">
            <div className="flex items-start justify-between gap-4 border-b border-[#222d38] p-5">
              <div>
                <h3 className="font-bold text-white">
                  رسید مرجوعی {detail.type === "SALE" ? "فروش" : "خرید"}
                </h3>
                <p className="mt-1 text-xs text-slate-400">
                  شماره رسید: {detail.returnNumber} · تاریخ ثبت:{" "}
                  {formatInvoiceDate(detail.createdAt)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDetail(null)}
                className="rounded-lg border border-[#263341] p-2 text-slate-300 transition hover:border-green-500/40"
                aria-label="بستن"
              >
                <X size={16} />
              </button>
            </div>

            <div className="space-y-5 p-5">
              <div className="grid gap-3 text-sm sm:grid-cols-2">
                <div className="rounded-xl border border-[#222d38] bg-[#0d141c] p-4">
                  <p className="text-xs text-slate-500">فاکتور اصلی</p>
                  <button
                    type="button"
                    onClick={() => {
                      setDetail(null);
                      onOpenInvoice({ id: detail.invoiceId, type: detail.type });
                    }}
                    className="mt-1 inline-flex items-center gap-1 font-medium text-green-300 transition hover:text-green-200 hover:underline"
                  >
                    {detail.invoiceNumber}
                    <ExternalLink size={13} />
                  </button>
                  <p className="mt-1 text-xs text-slate-400">
                    تاریخ فاکتور: {formatInvoiceDate(detail.invoiceDate)}
                  </p>
                </div>
                <div className="rounded-xl border border-[#222d38] bg-[#0d141c] p-4">
                  <p className="text-xs text-slate-500">طرف حساب</p>
                  <p className="mt-1 font-medium text-white">{detail.contactName}</p>
                  {detail.contactPhone && (
                    <p className="mt-1 text-xs text-slate-400">{detail.contactPhone}</p>
                  )}
                </div>
              </div>

              <div className="overflow-x-auto rounded-xl border border-[#222d38]">
                <table className="w-full min-w-[560px] text-right text-sm">
                  <thead>
                    <tr className="border-b border-[#222d38] bg-[#0d141c] text-xs text-slate-400">
                      <th className="px-4 py-3 font-medium">کالا</th>
                      <th className="px-4 py-3 font-medium">تعداد</th>
                      <th className="px-4 py-3 font-medium">قیمت واحد</th>
                      <th className="px-4 py-3 font-medium">مبلغ</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.items.map((item) => (
                      <tr key={item.id} className="border-b border-[#1b2530] last:border-0">
                        <td className="px-4 py-3">
                          <span className="text-slate-100">{item.productName}</span>
                          {item.productSku && (
                            <span className="mt-0.5 block text-[11px] text-slate-500">
                              کد: {item.productSku}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-slate-200">
                          {formatQuantity(item.quantity)} {item.productUnit}
                        </td>
                        <td className="px-4 py-3 text-slate-200">
                          {item.unitPrice === null
                            ? "—"
                            : formatMoney(BigInt(item.unitPrice), currencyUnit)}
                        </td>
                        <td className="px-4 py-3 text-slate-100">
                          {formatMoney(BigInt(item.amount), currencyUnit)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {detail.payments.length > 0 && (
                <div className="rounded-xl border border-[#222d38] bg-[#0d141c] p-4">
                  <p className="text-sm font-medium text-white">بازپرداخت‌های ثبت‌شده</p>
                  <ul className="mt-2 space-y-1.5 text-sm text-slate-300">
                    {detail.payments.map((payment) => (
                      <li key={payment.id} className="flex flex-wrap items-center gap-2">
                        <span>
                          {METHOD_LABELS[payment.method] ?? payment.method} ·{" "}
                          {formatMoney(BigInt(payment.amount), currencyUnit)}
                        </span>
                        <span className="text-xs text-slate-500">
                          {formatInvoiceDate(payment.paidAt)}
                        </span>
                        {payment.method === "CHECK" && !payment.checkClearedAt && (
                          <span className="rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-300 ring-1 ring-amber-500/30">
                            چک در انتظار وصول
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {detail.description && (
                <p className="rounded-xl border border-[#222d38] bg-[#0d141c] p-4 text-sm text-slate-300">
                  توضیحات: {detail.description}
                </p>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-base font-bold text-white">
                  جمع مرجوعی: {formatMoney(BigInt(detail.total), currencyUnit)}
                </p>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => printDetail(detail)}
                    className="flex items-center gap-2 rounded-xl bg-green-500 px-4 py-2.5 text-sm font-medium text-black transition hover:bg-green-400"
                  >
                    <Printer size={16} />
                    چاپ رسید مرجوعی
                  </button>
                  <button
                    type="button"
                    onClick={() => setDetail(null)}
                    className="rounded-xl border border-[#263341] bg-[#16202a] px-4 py-2.5 text-sm text-slate-200 transition hover:border-green-500/40"
                  >
                    بستن
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {printReturn &&
        typeof document !== "undefined" &&
        createPortal(
          <ReturnPrintView returnData={printReturn} currencyUnit={currencyUnit} />,
          document.body
        )}
    </div>
  );
}
