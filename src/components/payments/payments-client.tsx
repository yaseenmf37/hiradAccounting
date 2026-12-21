
"use client";

import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  ArrowDownLeft,
  ArrowUpRight,
  ArrowUp,
  ArrowDown,
  Plus,
  Search,
  RefreshCw,
  X,
  Loader2,
  Ban,
  Wallet,
  Receipt,
  CalendarDays,
  CheckCircle2,
} from "lucide-react";

import DatePicker, { type DatePickerRef } from "react-multi-date-picker";
import persian from "react-date-object/calendars/persian";
import persian_fa from "react-date-object/locales/persian_fa";
import DateObject from "react-date-object";
import CursorPagination from "@/components/shared/cursor-pagination";
import NumericInput from "@/components/shared/numeric-input";
import useCursorPage from "@/hooks/use-cursor-page";
import useDebouncedValue from "@/hooks/use-debounced-value";
import type { QuickAction } from "@/lib/quick-actions";
import {
  enqueueOfflineOperation,
  getCachedEndpointCollection,
  getOfflineAccountKey,
  getOfflineDependencyOperationIds,
  getOfflineOutboxOperations,
  isOfflineWorkspaceUnlocked,
} from "@/lib/offline-storage";
import { allocatePaymentAcrossInvoices } from "@/lib/payment-allocation";

type CurrencyUnit = "RIAL" | "TOMAN";
type PaymentType = "RECEIPT" | "PAYMENT";
type PaymentMethod =
  | "CASH"
  | "POS"
  | "CARD_TO_CARD"
  | "BANK_TRANSFER"
  | "CHECK";
type PaymentStatus = "CONFIRMED" | "CANCELLED" | "PENDING";

type Contact = {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  type: "CUSTOMER" | "SUPPLIER" | "BOTH";
};

type Invoice = {
  id: string;
  invoiceNumber: string;
  type: "PURCHASE" | "SALE";
  status: "DRAFT" | "ISSUED" | "CANCELLED";
  total: string;
  contactId: string | null;
  contact?: { id: string; name: string } | null;
  contactNameSnapshot?: string | null;
  balance?: bigint;
  paidCreditedAmount?: string;
  creditedDiscountAmount?: string;
  returnsAmount?: string;
  netAmount?: string;
  balanceDue?: string;
  pendingCheckAmount?: string;
  discount?: string;
};

type Payment = {
  id: string;
  contactId: string | null;
  invoiceId: string | null;
  type: PaymentType;
  method: PaymentMethod;
  status: PaymentStatus;
  amount: string;
  discountAmount?: string;
  paymentGroupId?: string | null;
  groupRepresentativeId?: string | null;
  groupPayments?: Payment[];
  trackingNumber: string | null;
  checkNumber?: string | null;
  checkIssuedAt?: string | null;
  checkDueAt?: string | null;
  checkClearedAt?: string | null;
  payableTo?: string | null;
  destinationDetails?: string | null;
  description: string | null;
  paidAt: string;
  cancelledAt: string | null;
  cancelReason: string | null;
  offlineSyncStatus?: string;
  contact?: { id: string; name: string } | null;
  invoice?: {
    id: string;
    invoiceNumber: string;
    type: "PURCHASE" | "SALE";
    status: string;
    total: string;
    contactNameSnapshot?: string | null;
  } | null;
};

type PaymentForm = {
  type: PaymentType;
  method: PaymentMethod;
  contactId: string;
  amount: string;
  discountAmount: string;
  trackingNumber: string;
  checkNumber: string;
  checkIssuedAt: string;
  checkDueAt: string;
  checkClearedAt: string;
  payableTo: string;
  destinationDetails: string;
  description: string;
  paidAt: string;
};

const emptyForm: PaymentForm = {
  type: "RECEIPT",
  method: "CASH",
  contactId: "",
  amount: "",
  discountAmount: "",
  trackingNumber: "",
  checkNumber: "",
  checkIssuedAt: "",
  checkDueAt: "",
  checkClearedAt: "",
  payableTo: "",
  destinationDetails: "",
  description: "",
  paidAt: new Date().toISOString().slice(0, 16),
};

const inputClass =
  "w-full rounded-xl border border-[#293642] bg-[#111b24] px-4 py-3 text-sm text-white outline-none transition placeholder:text-slate-600 focus:border-green-500";

const methodLabels: Record<PaymentMethod, string> = {
  CASH: "نقدی",
  POS: "کارت‌خوان",
  CARD_TO_CARD: "کارت‌به‌کارت",
  BANK_TRANSFER: "حواله بانکی",
  CHECK: "چک",
};

import {
  formatInvoiceDate,
  invoiceDateToDay,
  toInvoiceDateObject,
} from "@/lib/invoice-dates";
import { formatCurrency, getCurrencyLabel } from "@/lib/currency";

function formatAmount(value: string | number | bigint, unit: CurrencyUnit) {
  return formatCurrency(BigInt(value), unit);
}

function currencyLabel(unit: CurrencyUnit) {
  return getCurrencyLabel(unit);
}

function Modal({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="flex h-[calc(100dvh-2rem)] w-full flex-col overflow-hidden rounded-2xl border border-[#293642] bg-[#17232d] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[#293642] px-5 py-4">
          <h2 className="font-bold text-white">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-2 text-slate-400 hover:bg-white/5 hover:text-white"
          >
            <X size={19} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-5">{children}</div>
      </div>
    </div>
  );
}

function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block space-y-2">
      <span className="text-sm text-slate-300">{label}</span>
      {children}
    </label>
  );
}

export default function PaymentsClient({
  currencyUnit,
  userId,
  businessId,
  quickAction,
}: {
  currencyUnit: CurrencyUnit;
  userId: string;
  businessId: string;
  quickAction?: QuickAction | null;
}) {
  const [payments, setPayments] = useState<Payment[]>([]);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);

  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<"ALL" | PaymentType>("ALL");
  const [statusFilter, setStatusFilter] = useState<"ALL" | PaymentStatus>("ALL");

  const [form, setForm] = useState<PaymentForm>(emptyForm);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [checkClearingId, setCheckClearingId] = useState<string | null>(null);
  const [checkClearDate, setCheckClearDate] = useState("");
  const checkClearedDatePickerRef = useRef<DatePickerRef | null>(null);
  const transactionDatePickerRef = useRef<DatePickerRef | null>(null);
  const checkClearedDatePickerContainerRef = useRef<HTMLDivElement | null>(null);
  const transactionDatePickerContainerRef = useRef<HTMLDivElement | null>(null);
  const [totalCount, setTotalCount] = useState(0);
  const [serverStats, setServerStats] = useState({
    receipts: "0",
    payments: "0",
    discounts: "0",
    confirmedCount: 0,
  });
  const [selectedInvoiceIds, setSelectedInvoiceIds] = useState<string[]>([]);
  const [expandedPaymentGroups, setExpandedPaymentGroups] = useState<Set<string>>(
    () => new Set(),
  );
  const debouncedSearch = useDebouncedValue(search);
  const [contactSearch, setContactSearch] = useState("");
  const [invoiceSearch, setInvoiceSearch] = useState("");
  const debouncedContactSearch = useDebouncedValue(contactSearch);
  const debouncedInvoiceSearch = useDebouncedValue(invoiceSearch);
  const paging = useCursorPage();
  const { cursor, setNextCursor } = paging;

  useEffect(() => {
    if (!modalOpen) return;

    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || target.closest(".rmdp-wrapper")) return;
      if (!checkClearedDatePickerContainerRef.current?.contains(target)) {
        checkClearedDatePickerRef.current?.closeCalendar();
      }
      if (!transactionDatePickerContainerRef.current?.contains(target)) {
        transactionDatePickerRef.current?.closeCalendar();
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      checkClearedDatePickerRef.current?.closeCalendar();
      transactionDatePickerRef.current?.closeCalendar();
    };

    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [modalOpen]);

  useEffect(() => {
    if (
      quickAction?.action === "payment" &&
      quickAction.targetView === "payments"
    ) openCreateModal();
  }, [quickAction?.requestId, quickAction?.action, quickAction?.targetView]);

  const loadData = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError("");

    try {
      const params = new URLSearchParams();
      params.set("limit", "50");
      if (cursor) params.set("cursor", cursor);
      if (typeFilter !== "ALL") params.set("type", typeFilter);
      if (statusFilter !== "ALL") params.set("status", statusFilter);
      if (debouncedSearch.trim()) params.set("search", debouncedSearch.trim());

      const paymentResponse = await fetch(`/api/payments?${params.toString()}`, {
        cache: "no-store",
        signal,
      });
      const paymentData = await paymentResponse.json();

      if (!paymentResponse.ok) {
        throw new Error(paymentData.error || "دریافت تراکنش‌ها ناموفق بود.");
      }

      setPayments(paymentData.payments ?? []);
      setTotalCount(paymentData.total ?? 0);
      setServerStats(paymentData.stats ?? {
        receipts: "0",
        payments: "0",
        discounts: "0",
        confirmedCount: 0,
      });
      setNextCursor(paymentData.nextCursor ?? null);
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return;
      if (!navigator.onLine || err instanceof TypeError) {
        try {
          const account = getOfflineAccountKey(userId, businessId);
          if (!isOfflineWorkspaceUnlocked(account)) {
            throw new Error("برای مشاهده تراکنش‌های ذخیره‌شده، قفل محلی حساب را باز کنید.");
          }
          const [cachedPayments, cachedContacts, cachedInvoices, operations] =
            await Promise.all([
              getCachedEndpointCollection(account, "/api/payments", "payments"),
              getCachedEndpointCollection(account, "/api/contacts", "contacts"),
              getCachedEndpointCollection(account, "/api/invoices", "invoices"),
              getOfflineOutboxOperations(account),
            ]);
          const contactsById = new Map(
            (cachedContacts as Contact[]).map((contact) => [contact.id, contact]),
          );
          const invoicesById = new Map(
            (cachedInvoices as Invoice[]).map((invoice) => [invoice.id, invoice]),
          );
          for (const operation of operations) {
            const request = operation.payload as {
              path?: unknown;
              body?: Record<string, unknown>;
              localInvoice?: Invoice;
            };
            if (operation.entityType === "contact" && request.path === "/api/contacts") {
              const body = request.body;
              if (body && typeof body.id === "string" && typeof body.name === "string") {
                contactsById.set(body.id, {
                  id: body.id,
                  name: body.name,
                  phone: typeof body.phone === "string" ? body.phone : null,
                  email: typeof body.email === "string" ? body.email : null,
                  type: body.type as Contact["type"],
                });
              }
            }
            if (operation.entityType === "invoice" && request.localInvoice) {
              invoicesById.set(request.localInvoice.id, request.localInvoice);
            }
          }
          const byId = new Map(
            (cachedPayments as Payment[]).map((payment) => [payment.id, payment]),
          );
          for (const operation of operations) {
            if (operation.entityType !== "payment") continue;
            const request = operation.payload as {
              path?: unknown;
              body?: Record<string, unknown>;
            };
            const body = request.body;
            if (
              request.path !== "/api/payments" ||
              !body ||
              typeof body.id !== "string" ||
              typeof body.amount !== "number" ||
              typeof body.type !== "string" ||
              typeof body.method !== "string"
            ) continue;
            const contactId = typeof body.contactId === "string" ? body.contactId : null;
            const invoiceId = typeof body.invoiceId === "string" ? body.invoiceId : null;
            const contact = contactId ? contactsById.get(contactId) : undefined;
            const invoice = invoiceId ? invoicesById.get(invoiceId) : undefined;
            byId.set(body.id, {
              id: body.id,
              contactId,
              invoiceId,
              type: body.type as PaymentType,
              method: body.method as PaymentMethod,
              status: operation.status === "synced" ? "CONFIRMED" : "PENDING",
              amount: (BigInt(body.amount) * (currencyUnit === "TOMAN" ? 10n : 1n)).toString(),
              discountAmount: (
                BigInt(typeof body.discountAmount === "number" ? body.discountAmount : 0) *
                (currencyUnit === "TOMAN" ? 10n : 1n)
              ).toString(),
              paymentGroupId:
                typeof body.paymentGroupId === "string" ? body.paymentGroupId : null,
              trackingNumber: typeof body.trackingNumber === "string" ? body.trackingNumber : null,
              checkNumber: typeof body.checkNumber === "string" ? body.checkNumber : null,
              checkIssuedAt: typeof body.checkIssuedAt === "string" ? body.checkIssuedAt : null,
              checkDueAt: typeof body.checkDueAt === "string" ? body.checkDueAt : null,
              checkClearedAt: typeof body.checkClearedAt === "string" ? body.checkClearedAt : null,
              payableTo: typeof body.payableTo === "string" ? body.payableTo : null,
              destinationDetails: typeof body.destinationDetails === "string" ? body.destinationDetails : null,
              description: typeof body.description === "string" ? body.description : null,
              paidAt: typeof body.paidAt === "string" ? body.paidAt : operation.createdAt,
              cancelledAt: null,
              cancelReason: null,
              contact: contact ? { id: contact.id, name: contact.name } : null,
              invoice: invoice
                ? {
                    id: invoice.id,
                    invoiceNumber: invoice.invoiceNumber,
                    type: invoice.type,
                    status: invoice.status,
                    total: invoice.total,
                  }
                : null,
              offlineSyncStatus: operation.status,
            });
          }
          const query = debouncedSearch.trim().toLocaleLowerCase();
          const filtered = [...byId.values()]
            .filter((payment) => typeFilter === "ALL" || payment.type === typeFilter)
            .filter((payment) => statusFilter === "ALL" || payment.status === statusFilter)
            .filter((payment) =>
              !query || JSON.stringify(payment).toLocaleLowerCase().includes(query)
            )
            .sort((left, right) => right.paidAt.localeCompare(left.paidAt));
          const confirmed = filtered.filter((payment) => payment.status === "CONFIRMED");
          const includedInTotals = confirmed.filter(
            (payment) => payment.method !== "CHECK" || payment.checkClearedAt,
          );
          setPayments(filtered);
          setTotalCount(filtered.length);
          setServerStats({
            receipts: includedInTotals
              .filter((payment) => payment.type === "RECEIPT")
              .reduce((sum, payment) => sum + BigInt(payment.amount), 0n).toString(),
            payments: includedInTotals
              .filter((payment) => payment.type === "PAYMENT")
              .reduce((sum, payment) => sum + BigInt(payment.amount), 0n).toString(),
            discounts: includedInTotals
              .filter((payment) => payment.type === "RECEIPT")
              .reduce((sum, payment) => sum + BigInt(payment.discountAmount ?? "0"), 0n).toString(),
            confirmedCount: confirmed.length,
          });
          setNextCursor(null);
          setError("");
          return;
        } catch (cacheError) {
          console.error("Offline payment list load failed:", cacheError);
        }
      }
      setError(
        err instanceof Error ? err.message : "دریافت اطلاعات ناموفق بود."
      );
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [debouncedSearch, typeFilter, statusFilter, cursor, setNextCursor, userId, businessId, currencyUnit]);

  useEffect(() => {
    const controller = new AbortController();
    queueMicrotask(() => {
      if (!controller.signal.aborted) void loadData(controller.signal);
    });
    return () => controller.abort();
  }, [loadData]);

  useEffect(() => {
    const refresh = () => void loadData();
    window.addEventListener("online", refresh);
    window.addEventListener("hirad-offline-workspace-unlocked", refresh);
    window.addEventListener("hirad-offline-sync-succeeded", refresh);
    window.addEventListener("hirad-offline-outbox-updated", refresh);
    return () => {
      window.removeEventListener("online", refresh);
      window.removeEventListener("hirad-offline-workspace-unlocked", refresh);
      window.removeEventListener("hirad-offline-sync-succeeded", refresh);
      window.removeEventListener("hirad-offline-outbox-updated", refresh);
    };
  }, [loadData]);

  useEffect(() => {
    if (!modalOpen) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const contactParams = new URLSearchParams({
          status: "active",
          type: "ALL",
          limit: "100",
        });
        if (debouncedContactSearch.trim()) {
          contactParams.set("search", debouncedContactSearch.trim());
        }
        const invoiceParams = new URLSearchParams({
          status: "ISSUED",
          settlement: "outstanding",
          limit: "100",
        });
        if (debouncedInvoiceSearch.trim()) {
          invoiceParams.set("search", debouncedInvoiceSearch.trim());
        }
        const [contactResponse, invoiceResponse] = await Promise.all([
          fetch(`/api/contacts?${contactParams}`, {
            cache: "no-store",
            signal: controller.signal,
          }),
          fetch(`/api/invoices?${invoiceParams}`, {
            cache: "no-store",
            signal: controller.signal,
          }),
        ]);
        const [contactData, invoiceData] = await Promise.all([
          contactResponse.json(),
          invoiceResponse.json(),
        ]);
        if (!contactResponse.ok) {
          throw new Error(contactData.message || "دریافت مخاطبین ناموفق بود.");
        }
        if (!invoiceResponse.ok) {
          throw new Error(invoiceData.message || "دریافت فاکتورها ناموفق بود.");
        }
        setContacts((current) => {
          const byId = new Map(current.map((contact: Contact) => [contact.id, contact]));
          for (const contact of contactData.contacts ?? []) byId.set(contact.id, contact);
          return [...byId.values()];
        });
        setInvoices((current) => {
          const byId = new Map(current.map((invoice: Invoice) => [invoice.id, invoice]));
          for (const invoice of invoiceData.invoices ?? []) byId.set(invoice.id, invoice);
          return [...byId.values()];
        });
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") return;
        if (!navigator.onLine || err instanceof TypeError) {
          try {
            const account = getOfflineAccountKey(userId, businessId);
            if (!isOfflineWorkspaceUnlocked(account)) {
              throw new Error("برای انتخاب مخاطب و فاکتور، قفل محلی حساب را باز کنید.");
            }
            const [cachedContacts, cachedInvoices, operations] = await Promise.all([
              getCachedEndpointCollection(account, "/api/contacts", "contacts"),
              getCachedEndpointCollection(account, "/api/invoices", "invoices"),
              getOfflineOutboxOperations(account),
            ]);
            const contactMap = new Map(
              (cachedContacts as Contact[]).map((contact) => [contact.id, contact]),
            );
            const invoiceMap = new Map(
              (cachedInvoices as Invoice[]).map((invoice) => [invoice.id, invoice]),
            );
            for (const operation of operations) {
              const request = operation.payload as {
                path?: unknown;
                body?: Record<string, unknown>;
                localInvoice?: Invoice;
              };
              if (operation.entityType === "contact" && request.path === "/api/contacts") {
                const body = request.body;
                if (body && typeof body.id === "string" && typeof body.name === "string") {
                  contactMap.set(body.id, {
                    id: body.id,
                    name: body.name,
                    type: body.type as Contact["type"],
                    phone: typeof body.phone === "string" ? body.phone : null,
                    email: typeof body.email === "string" ? body.email : null,
                  });
                }
              }
              if (operation.entityType === "invoice" && request.localInvoice) {
                invoiceMap.set(request.localInvoice.id, request.localInvoice);
              }
            }
            const contactQuery = debouncedContactSearch.trim().toLocaleLowerCase();
            const invoiceQuery = debouncedInvoiceSearch.trim().toLocaleLowerCase();
            setContacts([...contactMap.values()].filter((contact) =>
              !contactQuery ||
              `${contact.name} ${contact.phone ?? ""} ${contact.email ?? ""}`
                .toLocaleLowerCase().includes(contactQuery)
            ));
            setInvoices([...invoiceMap.values()].filter((invoice) =>
              invoice.status === "ISSUED" &&
              (!invoiceQuery ||
                invoice.invoiceNumber.toLocaleLowerCase().includes(invoiceQuery) ||
                (invoice.contact?.name ?? "").toLocaleLowerCase().includes(invoiceQuery))
            ));
            setError("");
            return;
          } catch (cacheError) {
            console.error("Offline payment form data load failed:", cacheError);
          }
        }
        setError(err instanceof Error ? err.message : "دریافت اطلاعات فرم ناموفق بود.");
      }
    })();
    return () => controller.abort();
  }, [modalOpen, debouncedContactSearch, debouncedInvoiceSearch, userId, businessId]);

  function updateForm<K extends keyof PaymentForm>(
    key: K,
    value: PaymentForm[K]
  ) {
    setForm((previous) => ({ ...previous, [key]: value }));
  }

  function openCreateModal() {
    setForm(emptyForm);
    setSelectedInvoiceIds([]);
    setContactSearch("");
    setInvoiceSearch("");
    setError("");
    setModalOpen(true);
  }

  const selectedInvoices = selectedInvoiceIds
    .map((invoiceId) => invoices.find((invoice) => invoice.id === invoiceId))
    .filter((invoice): invoice is Invoice => Boolean(invoice));
  const selectedContactId = selectedInvoiceIds.length > 0
    ? selectedInvoices[0]?.contactId ?? null
    : form.contactId || null;

  const availableInvoices = invoices.filter((invoice) => {
    const expectedType = form.type === "RECEIPT" ? "SALE" : "PURCHASE";
    const query = invoiceSearch.trim().toLocaleLowerCase();
    const balance = BigInt(invoice.balanceDue ?? invoice.total);

    return (
      invoice.status === "ISSUED" &&
      invoice.type === expectedType &&
      balance > 0n &&
      (selectedInvoiceIds.length === 0 && !form.contactId
        ? true
        : invoice.contactId === selectedContactId) &&
      (!query ||
        invoice.invoiceNumber.toLocaleLowerCase().includes(query) ||
        invoice.contact?.name.toLocaleLowerCase().includes(query))
    );
  });

  function handleTypeChange(type: PaymentType) {
    setSelectedInvoiceIds([]);
    setForm((previous) => ({
      ...previous,
      type,
      contactId: "",
      discountAmount: "",
    }));
  }

  function handleContactChange(contactId: string) {
    setSelectedInvoiceIds([]);
    setForm((previous) => ({
      ...previous,
      contactId,
      discountAmount: "",
    }));
  }

  function toggleInvoiceSelection(invoice: Invoice) {
    if (
      !selectedInvoiceIds.includes(invoice.id) &&
      selectedInvoiceIds.length >= 50
    ) {
      setError("حداکثر ۵۰ فاکتور را می‌توان در یک پرداخت گروهی انتخاب کرد.");
      return;
    }
    setError("");
    setSelectedInvoiceIds((previous) => {
      if (previous.includes(invoice.id)) {
        return previous.filter((id) => id !== invoice.id);
      }
      return [...previous, invoice.id];
    });
    if (
      !form.contactId &&
      invoice.contactId &&
      !selectedInvoiceIds.includes(invoice.id)
    ) {
      setForm((previous) => ({ ...previous, contactId: invoice.contactId ?? "" }));
    }
  }

  function moveSelectedInvoice(index: number, direction: -1 | 1) {
    setSelectedInvoiceIds((previous) => {
      const targetIndex = index + direction;
      if (targetIndex < 0 || targetIndex >= previous.length) return previous;
      const next = [...previous];
      [next[index], next[targetIndex]] = [next[targetIndex], next[index]];
      return next;
    });
  }

  function togglePaymentGroup(groupId: string) {
    setExpandedPaymentGroups((previous) => {
      const next = new Set(previous);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }

  function parseDisplayAmountToRial(value: string): bigint {
    const normalized = value
      .replace(/[۰-۹]/g, (d) => "۰۱۲۳۴۵۶۷۸۹".indexOf(d).toString())
      .replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d).toString())
      .replace(/[٫،]/g, ".")
      .replace(/[\s,٬]/g, "");
    if (!/^\d+$/.test(normalized)) return 0n;
    return BigInt(normalized) * (currencyUnit === "TOMAN" ? 10n : 1n);
  }

  const allocationPreview = allocatePaymentAcrossInvoices(
    selectedInvoices.map((invoice) => ({
      id: invoice.id,
      balance: BigInt(invoice.balanceDue ?? invoice.total) > 0n
        ? BigInt(invoice.balanceDue ?? invoice.total)
        : 0n,
    })),
    parseDisplayAmountToRial(form.amount),
    form.type === "RECEIPT" ? parseDisplayAmountToRial(form.discountAmount) : 0n,
  );
  const totalSelectedBalance = allocationPreview.allocations.reduce(
    (sum, row) => sum + row.balance,
    0n,
  );
  const allocatedCash = allocationPreview.allocations.reduce(
    (sum, row) => sum + row.cashAmount,
    0n,
  );
  const allocatedDiscount = allocationPreview.allocations.reduce(
    (sum, row) => sum + row.discountAmount,
    0n,
  );
  const previewCredit =
    parseDisplayAmountToRial(form.amount) +
    (form.type === "RECEIPT" ? parseDisplayAmountToRial(form.discountAmount) : 0n);
  const checkIsPending = form.method === "CHECK" && !form.checkClearedAt;

  async function submitPayment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError("");
    setSuccess("");
    let pendingCreate: { id: string; body: Record<string, unknown> } | null = null;
    let offlineEnqueued = false;

    try {
      const normalizedAmount = form.amount
        .replace(/[۰-۹]/g, (d) => "۰۱۲۳۴۵۶۷۸۹".indexOf(d).toString())
        .replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d).toString())
        .replace(/[٫،]/g, ".")
        .replace(/[\s,٬]/g, "");
      const amount = Number(normalizedAmount);

      if (!Number.isSafeInteger(amount) || amount <= 0) {
        throw new Error("مبلغ باید یک عدد صحیح و مثبت باشد.");
      }

      const normalizedDiscount = (form.discountAmount.trim() || "0")
        .replace(/[۰-۹]/g, (d) => "۰۱۲۳۴۵۶۷۸۹".indexOf(d).toString())
        .replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d).toString())
        .replace(/[٫،]/g, ".")
        .replace(/[\s,٬]/g, "");
      const discountAmount = Number(normalizedDiscount);

      if (!Number.isSafeInteger(discountAmount) || discountAmount < 0) {
        throw new Error("مبلغ تخفیف پرداخت باید یک عدد صحیح نامنفی باشد.");
      }
      if (discountAmount > 0 && form.type !== "RECEIPT") {
        throw new Error("تخفیف پرداخت فقط هنگام دریافت از مشتری روی فاکتور فروش مجاز است.");
      }
      if (discountAmount > 0 && selectedInvoiceIds.length === 0) {
        throw new Error("تخفیف پرداخت فقط روی فاکتور ثبت می‌شود؛ ابتدا فاکتور را انتخاب کنید.");
      }
      if (selectedInvoiceIds.length > 0 && previewCredit > totalSelectedBalance) {
        throw new Error("مبلغ پرداخت و تخفیف از مجموع مانده فاکتورهای انتخاب‌شده بیشتر است.");
      }
      if (
        selectedInvoiceIds.length > 0 &&
        (allocationPreview.unallocatedCash > 0n ||
          allocationPreview.unallocatedDiscount > 0n)
      ) {
        throw new Error("مبلغی از پرداخت به فاکتورهای انتخاب‌شده تخصیص‌نیافته است.");
      }
      if (!navigator.onLine && selectedInvoiceIds.some(
        (invoiceId) => invoices.some(
          (invoice) => invoice.id === invoiceId && invoice.status !== "ISSUED",
        ),
      )) {
        throw new Error("پرداخت فاکتور محلی تا زمان ثبت و صدور فاکتور در سرور مجاز نیست.");
      }

      const isGroup = selectedInvoiceIds.length >= 2;
      const idempotencyId = crypto.randomUUID();
      const commonBody = {
        type: form.type,
        method: form.method,
        contactId: form.contactId || null,
        amount,
        discountAmount,
        trackingNumber: form.trackingNumber.trim() || null,
        checkNumber: form.method === "CHECK" ? form.checkNumber.trim() || null : null,
        checkIssuedAt: form.method === "CHECK" ? form.checkIssuedAt || null : null,
        checkDueAt: form.method === "CHECK" ? form.checkDueAt || null : null,
        checkClearedAt: form.method === "CHECK" ? form.checkClearedAt || null : null,
        payableTo: form.method === "CHECK" ? form.payableTo.trim() || null : null,
        destinationDetails:
          form.method === "CARD_TO_CARD" || form.method === "POS"
            ? form.destinationDetails.trim() || null
            : null,
        description: form.description.trim() || null,
        paidAt: new Date(form.paidAt).toISOString(),
      };
      const body: Record<string, unknown> = isGroup
        ? {
            ...commonBody,
            invoiceIds: selectedInvoiceIds,
            paymentGroupId: idempotencyId,
          }
        : {
            ...commonBody,
            invoiceId: selectedInvoiceIds[0] ?? null,
            id: idempotencyId,
          };
      pendingCreate = { id: idempotencyId, body };
      const saveOfflinePayment = async () => {
        if (!pendingCreate) throw new Error("شناسه پایدار تراکنش آفلاین ساخته نشد.");
        const account = getOfflineAccountKey(userId, businessId);
        if (!isOfflineWorkspaceUnlocked(account)) {
          throw new Error("برای نگهداری امن عملیات آفلاین، ابتدا قفل محلی حساب را باز کنید.");
        }
        const dependsOnOperationIds = await getOfflineDependencyOperationIds(
          account,
          [form.contactId, ...selectedInvoiceIds],
        );
        await enqueueOfflineOperation(account, {
          entityType: "payment",
          entityId: pendingCreate.id,
          dependsOnOperationIds,
          idempotencyKey: pendingCreate.id,
          payload: { path: "/api/payments", method: "POST", body: pendingCreate.body },
        });
        offlineEnqueued = true;
        setModalOpen(false);
        setForm(emptyForm);
        setSuccess("تراکنش روی این دستگاه در انتظار همگام‌سازی است؛ هنوز در مانده حساب ثبت نهایی نشده است.");
        await loadData();
      };
      if (!navigator.onLine) {
        await saveOfflinePayment();
        return;
      }

      const response = await fetch("/api/payments", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyId },
        body: JSON.stringify(body),
      });

      const data = await response.json();

      if (!response.ok) {
        if (response.status >= 500) {
          await saveOfflinePayment();
          return;
        }
        throw new Error(data.error || "ثبت تراکنش ناموفق بود.");
      }

      setModalOpen(false);
      setForm(emptyForm);
      setSelectedInvoiceIds([]);
      setSuccess(isGroup ? "پرداخت گروهی با موفقیت ثبت شد." : "تراکنش با موفقیت ثبت شد.");
      await loadData();
    } catch (err) {
      if (
        !offlineEnqueued &&
        pendingCreate &&
        (!navigator.onLine || err instanceof TypeError)
      ) {
        try {
          const account = getOfflineAccountKey(userId, businessId);
          if (!isOfflineWorkspaceUnlocked(account)) {
            throw new Error("برای نگهداری امن عملیات آفلاین، ابتدا قفل محلی حساب را باز کنید.");
          }
          const dependsOnOperationIds = await getOfflineDependencyOperationIds(
            account,
            [form.contactId, ...selectedInvoiceIds],
          );
          await enqueueOfflineOperation(account, {
            entityType: "payment",
            entityId: pendingCreate.id,
            dependsOnOperationIds,
            idempotencyKey: pendingCreate.id,
            payload: { path: "/api/payments", method: "POST", body: pendingCreate.body },
          });
          setModalOpen(false);
          setForm(emptyForm);
          setSuccess("تراکنش روی این دستگاه در انتظار همگام‌سازی است؛ هنوز در مانده حساب ثبت نهایی نشده است.");
          await loadData();
          return;
        } catch (offlineError) {
          setError(offlineError instanceof Error ? offlineError.message : "ذخیره آفلاین تراکنش ناموفق بود.");
          return;
        }
      }
      setError(err instanceof Error ? err.message : "ثبت تراکنش ناموفق بود.");
    } finally {
      setSaving(false);
    }
  }

  async function cancelPayment(payment: Payment) {
    if (!navigator.onLine) {
      setError("لغو پرداخت در حالت آفلاین قابل انجام نیست؛ این عملیات فقط آنلاین مجاز است.");
      return;
    }
    if (payment.status !== "CONFIRMED") return;
    const groupPayments = payment.groupPayments ?? [payment];
    const amount = groupPayments.reduce(
      (sum, row) => sum + BigInt(row.amount),
      0n,
    );

    const reason = window.prompt(
      `دلیل لغو ${payment.paymentGroupId ? `پرداخت گروهی با ${groupPayments.length.toLocaleString("fa-IR")} تخصیص و مبلغ ${formatAmount(amount, currencyUnit)}` : `تراکنش ${formatAmount(amount, currencyUnit)}`} ${currencyLabel(currencyUnit)} را وارد کنید:`
    );

    if (!reason || reason.trim().length < 3) return;

    setError("");
    setSuccess("");

    try {
      const response = await fetch(
        `/api/payments/${payment.id}/cancel`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason: reason.trim() }),
        }
      );

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || "لغو تراکنش ناموفق بود.");
      }

      setSuccess(
        data.cancelledCount > 1
          ? `پرداخت گروهی و ${Number(data.cancelledCount).toLocaleString("fa-IR")} تخصیص آن با موفقیت لغو شد.`
          : "تراکنش با موفقیت لغو شد.",
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "لغو تراکنش ناموفق بود.");
    }
  }

  async function markCheckCleared(payment: Payment) {
    if (!navigator.onLine) {
      setError("ثبت پاس‌شدن چک در حالت آفلاین قابل انجام نیست؛ این وضعیت فقط آنلاین به‌روز می‌شود.");
      return;
    }
    if (!checkClearDate) return;

    setError("");
    setSuccess("");

    try {
      const response = await fetch(`/api/payments/${payment.id}/clear-check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ checkClearedAt: checkClearDate }),
      });
      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || "ثبت پاس‌شدن چک ناموفق بود.");
      }

      setCheckClearingId(null);
      setCheckClearDate("");
      setSuccess(
        data.clearedCount > 1
          ? `وصول چک برای ${Number(data.clearedCount).toLocaleString("fa-IR")} تخصیص گروهی ثبت شد.`
          : "تاریخ پاس‌شدن چک ثبت شد.",
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "ثبت پاس‌شدن چک ناموفق بود.");
    }
  }

  const totalReceipts = BigInt(serverStats.receipts);
  const totalPayments = BigInt(serverStats.payments);
  const totalDiscounts = BigInt(serverStats.discounts ?? "0");
  const displayPayments = payments.filter(
    (payment) =>
      !payment.paymentGroupId ||
      !payment.groupRepresentativeId ||
      payment.groupRepresentativeId === payment.id,
  );

  return (
    <section dir="rtl" className="space-y-7">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
        <div>
          <h1 className="text-2xl font-bold text-white">دریافت و پرداخت</h1>
          <p className="mt-2 text-sm text-slate-400">
            مدیریت دریافت‌ها، پرداخت‌ها و تراکنش‌های مالی کسب‌وکار.
          </p>
        </div>

        <button
          type="button"
          onClick={openCreateModal}
          className="flex items-center justify-center gap-2 rounded-xl bg-green-500 px-5 py-3 text-sm font-bold text-black transition hover:bg-green-400"
        >
          <Plus size={18} />
          ثبت تراکنش جدید
        </button>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-2xl border border-[#293642] bg-[#17232d] p-5">
          <div className="flex items-center justify-between">
            <span className="text-sm text-slate-400">مجموع دریافت‌ها</span>
            <ArrowDownLeft className="text-green-400" size={22} />
          </div>
          <p className="mt-3 text-xl font-bold text-white">
            {formatAmount(totalReceipts, currencyUnit)}
          </p>
          <span className="mt-1 block text-xs text-slate-500">
            {currencyLabel(currencyUnit)}
          </span>
        </div>

        <div className="rounded-2xl border border-[#293642] bg-[#17232d] p-5">
          <div className="flex items-center justify-between">
            <span className="text-sm text-slate-400">مجموع پرداخت‌ها</span>
            <ArrowUpRight className="text-red-400" size={22} />
          </div>
          <p className="mt-3 text-xl font-bold text-white">
            {formatAmount(totalPayments, currencyUnit)}
          </p>
          <span className="mt-1 block text-xs text-slate-500">
            {currencyLabel(currencyUnit)}
          </span>
        </div>

        <div className="rounded-2xl border border-[#293642] bg-[#17232d] p-5">
          <div className="flex items-center justify-between">
            <span className="text-sm text-slate-400">مجموع تخفیف‌های پرداخت</span>
            <Receipt className="text-amber-400" size={22} />
          </div>
          <p className="mt-3 text-xl font-bold text-white">
            {formatAmount(totalDiscounts, currencyUnit)}
          </p>
          <span className="mt-1 block text-xs text-slate-500">
            {currencyLabel(currencyUnit)} — بدون گردش نقدی
          </span>
        </div>

        <div className="rounded-2xl border border-[#293642] bg-[#17232d] p-5">
          <div className="flex items-center justify-between">
            <span className="text-sm text-slate-400">تعداد تراکنش‌های معتبر</span>
            <Wallet className="text-blue-400" size={22} />
          </div>
          <p className="mt-3 text-2xl font-bold text-white">
            {serverStats.confirmedCount.toLocaleString("fa-IR")}
          </p>
        </div>
      </div>

      {error && !modalOpen && (
        <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-400">
          {error}
        </div>
      )}

      {success && (
        <div className="rounded-xl border border-green-500/30 bg-green-500/10 px-4 py-3 text-sm text-green-400">
          {success}
        </div>
      )}

      <div className="rounded-2xl border border-[#293642] bg-[#17232d] p-4">
        <div className="flex flex-col gap-3 lg:flex-row">
          <div className="relative flex-1">
            <Search
              size={18}
              className="absolute right-4 top-1/2 -translate-y-1/2 text-slate-500"
            />
            <input
              value={search}
              onChange={(event) => {
                paging.resetPages();
                setSearch(event.target.value);
              }}
              placeholder="جست‌وجوی طرف حساب، شماره پیگیری یا فاکتور..."
              className={`${inputClass} pr-11`}
            />
          </div>

          <select
            value={typeFilter}
            onChange={(event) =>
              {
                paging.resetPages();
                setTypeFilter(event.target.value as "ALL" | PaymentType);
              }
            }
            className={`${inputClass} lg:w-44`}
          >
            <option value="ALL">همه تراکنش‌ها</option>
            <option value="RECEIPT">دریافت‌ها</option>
            <option value="PAYMENT">پرداخت‌ها</option>
          </select>

          <select
            value={statusFilter}
            onChange={(event) =>
              {
                paging.resetPages();
                setStatusFilter(event.target.value as "ALL" | PaymentStatus);
              }
            }
            className={`${inputClass} lg:w-44`}
          >
            <option value="ALL">همه وضعیت‌ها</option>
            <option value="CONFIRMED">تأییدشده</option>
            <option value="CANCELLED">لغوشده</option>
            <option value="PENDING">در انتظار همگام‌سازی</option>
          </select>

          <button
            type="button"
            onClick={() => void loadData()}
            disabled={loading}
            title="بروزرسانی"
            className="flex items-center justify-center rounded-xl border border-[#293642] px-4 text-slate-300 hover:bg-white/5 disabled:opacity-50"
          >
            <RefreshCw
              size={18}
              className={loading ? "animate-spin" : ""}
            />
          </button>
        </div>
      </div>

      <div className="overflow-hidden rounded-2xl border border-[#293642] bg-[#17232d]">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[950px] text-right">
            <thead className="border-b border-[#293642] bg-[#111b24]">
              <tr className="text-xs text-slate-400">
                <th className="px-5 py-4 font-medium">نوع تراکنش</th>
                <th className="px-5 py-4 font-medium">طرف حساب</th>
                <th className="px-5 py-4 font-medium">مبلغ</th>
                <th className="px-5 py-4 font-medium">روش پرداخت</th>
                <th className="px-5 py-4 font-medium">شماره پیگیری</th>
                <th className="px-5 py-4 font-medium">فاکتور</th>
                <th className="px-5 py-4 font-medium">تاریخ</th>
                <th className="px-5 py-4 font-medium">وضعیت</th>
                <th className="px-5 py-4 font-medium">عملیات</th>
              </tr>
            </thead>

            <tbody className="divide-y divide-[#293642]">
              {loading ? (
                <tr>
                  <td colSpan={9} className="py-14 text-center text-slate-400">
                    <Loader2 className="mx-auto mb-3 animate-spin" size={23} />
                    در حال دریافت تراکنش‌ها...
                  </td>
                </tr>
              ) : displayPayments.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-14 text-center">
                    <Receipt className="mx-auto mb-3 text-slate-600" size={32} />
                    <p className="text-sm text-slate-400">
                      تراکنشی برای نمایش وجود ندارد.
                    </p>
                  </td>
                </tr>
              ) : (
                displayPayments.map((payment) => {
                  const groupPayments = payment.groupPayments ?? [payment];
                  const isGroup = Boolean(payment.paymentGroupId);
                  const displayAmount = groupPayments.reduce(
                    (sum, row) => sum + BigInt(row.amount),
                    0n,
                  );
                  const displayDiscount = groupPayments.reduce(
                    (sum, row) => sum + BigInt(row.discountAmount ?? "0"),
                    0n,
                  );
                  const groupId = payment.paymentGroupId;
                  const groupExpanded = groupId
                    ? expandedPaymentGroups.has(groupId)
                    : false;
                  const invoiceCount = groupPayments.filter(
                    (row) => row.invoiceId,
                  ).length;
                  return (
                  <Fragment key={payment.id}>
                  <tr
                    className="text-sm transition hover:bg-white/[0.02]"
                  >
                    <td className="px-5 py-4">
                      <span
                        className={`inline-flex items-center gap-2 ${
                          payment.type === "RECEIPT"
                            ? "text-green-400"
                            : "text-red-400"
                        }`}
                      >
                        {payment.type === "RECEIPT" ? (
                          <ArrowDownLeft size={17} />
                        ) : (
                          <ArrowUpRight size={17} />
                        )}
                        {payment.type === "RECEIPT" ? "دریافت" : "پرداخت"}
                      </span>
                    </td>

                    <td className="px-5 py-4 text-white">
                      {payment.contact?.name || payment.invoice?.contactNameSnapshot || "بدون طرف حساب"}
                    </td>

                    <td className="px-5 py-4 font-bold text-white">
                      {formatAmount(displayAmount, currencyUnit)}
                      <span className="mr-1 text-xs font-normal text-slate-500">
                        {currencyLabel(currencyUnit)}
                      </span>
                      {displayDiscount > 0n && (
                        <span className="mt-1 block text-xs font-normal text-amber-300">
                          تخفیف پرداخت: {formatAmount(displayDiscount, currencyUnit)} {currencyLabel(currencyUnit)}
                        </span>
                      )}
                    </td>

                    <td className="px-5 py-4 text-slate-300">
                      {methodLabels[payment.method]}
                      {payment.method === "CHECK" && (
                        <span className="mt-1 block text-xs text-slate-500">
                          {payment.status === "CANCELLED"
                            ? "چک لغو شده"
                            : payment.checkClearedAt
                            ? `پاس‌شده: ${formatInvoiceDate(payment.checkClearedAt)}`
                            : "پاس‌نشده / نامشخص"}
                        </span>
                      )}
                    </td>

                    <td className="px-5 py-4 text-slate-400" dir="ltr">
                      {payment.trackingNumber || "—"}
                    </td>

                    <td className="px-5 py-4 text-slate-300">
                      {isGroup ? (
                        <button
                          type="button"
                          onClick={() => groupId && togglePaymentGroup(groupId)}
                          className="inline-flex items-center gap-1 text-sky-300 hover:text-sky-200"
                          aria-expanded={groupExpanded}
                        >
                          {invoiceCount.toLocaleString("fa-IR")} فاکتور
                          {groupExpanded ? <ArrowUp size={14} /> : <ArrowDown size={14} />}
                        </button>
                      ) : (
                        payment.invoice?.invoiceNumber || "—"
                      )}
                      {isGroup && (
                        <span
                          className="mr-2 inline-flex rounded-full bg-sky-500/10 px-2 py-0.5 text-[11px] text-sky-300 ring-1 ring-sky-500/30"
                          title="این ردیف مجموع پرداخت گروهی است"
                        >
                          پرداخت گروهی
                        </span>
                      )}
                    </td>

                    <td className="px-5 py-4 text-slate-400">
                      <span className="flex items-center gap-2">
                        <CalendarDays size={14} />
                        {formatInvoiceDate(payment.paidAt)}
                      </span>
                    </td>

                    <td className="px-5 py-4">
                      <span
                        className={`rounded-lg px-2.5 py-1 text-xs ${
                          payment.status === "CONFIRMED"
                            ? "bg-green-500/10 text-green-400"
                            : payment.status === "PENDING"
                              ? "bg-amber-500/10 text-amber-300"
                              : "bg-red-500/10 text-red-400"
                        }`}
                      >
                        {payment.status === "CONFIRMED"
                          ? "تأییدشده"
                          : payment.status === "PENDING"
                            ? "در انتظار همگام‌سازی"
                            : "لغوشده"}
                      </span>
                    </td>

                    <td className="px-5 py-4">
                      {payment.status === "CONFIRMED" ? (
                        <div className="flex items-center gap-2">
                          {payment.method === "CHECK" && !payment.checkClearedAt && (
                            checkClearingId === payment.id ? (
                              <div className="flex items-center gap-1">
                                <DatePicker
                                  value={checkClearDate ? toInvoiceDateObject(checkClearDate) : ""}
                                  onChange={(date) => setCheckClearDate(date ? invoiceDateToDay(date as DateObject) : "")}
                                  minDate={payment.checkIssuedAt ? toInvoiceDateObject(payment.checkIssuedAt) : undefined}
                                  calendar={persian}
                                  locale={persian_fa}
                                  calendarPosition="bottom-right"
                                  format="YYYY/MM/DD"
                                  inputClass="w-32 rounded-lg border border-[#293642] bg-[#111b24] p-2 text-xs text-white"
                                />
                                <button
                                  type="button"
                                  title="ثبت تاریخ پاس‌شدن"
                                  disabled={!checkClearDate}
                                  onClick={() => void markCheckCleared(payment)}
                                  className="rounded-lg border border-green-500/30 p-2 text-green-400 disabled:opacity-40"
                                >
                                  <CheckCircle2 size={16} />
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                title="ثبت پاس‌شدن چک"
                                onClick={() => {
                                  setCheckClearingId(payment.id);
                                  setCheckClearDate("");
                                }}
                                className="rounded-lg border border-green-500/30 px-2 py-1 text-xs text-green-400 hover:bg-green-500/10"
                              >
                                چک پاس شد
                              </button>
                            )
                          )}
                          <button
                            type="button"
                            title="لغو تراکنش"
                            onClick={() => void cancelPayment(payment)}
                            className="rounded-lg border border-red-500/30 p-2 text-red-400 hover:bg-red-500/10"
                          >
                            <Ban size={16} />
                          </button>
                        </div>
                      ) : (
                        <span className="text-xs text-slate-600">
                          {payment.cancelReason || "—"}
                        </span>
                      )}
                    </td>
                  </tr>
                  {isGroup && groupExpanded && (
                    <tr key={`${payment.id}:group-details`} className="bg-[#111b24]/70">
                      <td colSpan={9} className="px-5 py-4">
                        <div className="space-y-2">
                          <p className="text-xs font-semibold text-slate-300">
                            تخصیص‌های گروه — {groupPayments.length.toLocaleString("fa-IR")} ردیف
                          </p>
                          {groupPayments.map((row, index) => (
                            <div
                              key={row.id}
                              className="grid gap-2 rounded-lg border border-[#293642] p-3 text-xs sm:grid-cols-4"
                            >
                              <span className="text-white">
                                {(index + 1).toLocaleString("fa-IR")}. {row.invoice?.invoiceNumber || "بدون فاکتور"}
                              </span>
                              <span className="text-slate-300">
                                مبلغ: {formatAmount(row.amount, currencyUnit)} {currencyLabel(currencyUnit)}
                              </span>
                              <span className="text-amber-200">
                                تخفیف: {formatAmount(row.discountAmount ?? "0", currencyUnit)} {currencyLabel(currencyUnit)}
                              </span>
                              <span className={row.status === "CANCELLED" ? "text-red-300" : row.method === "CHECK" && !row.checkClearedAt ? "text-amber-300" : "text-slate-400"}>
                                {row.status === "CANCELLED"
                                  ? `لغو/برگشت: ${row.cancelReason || "دلیل ثبت نشده"}`
                                  : row.method === "CHECK"
                                  ? row.checkClearedAt
                                    ? `چک وصول‌شده: ${formatInvoiceDate(row.checkClearedAt)}`
                                    : "چک در انتظار وصول"
                                  : `وضعیت: ${row.status === "CONFIRMED" ? "تأییدشده" : "در انتظار همگام‌سازی"}`}
                              </span>
                            </div>
                          ))}
                        </div>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                );
                })
              )}
            </tbody>
          </table>
        </div>
        <CursorPagination
          total={totalCount}
          page={paging.page}
          hasNext={Boolean(paging.nextCursor)}
          loading={loading}
          onPrevious={paging.previousPage}
          onNext={paging.nextPage}
        />
      </div>

      {modalOpen && (
        <Modal
          title="ثبت تراکنش جدید"
          onClose={() => {
            setModalOpen(false);
            setError("");
          }}
        >
          <form onSubmit={submitPayment} className="space-y-4">
            {error && (
              <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-400">
                {error}
              </div>
            )}

            <Field label="نوع تراکنش">
              <select
                value={form.type}
                onChange={(event) =>
                  handleTypeChange(event.target.value as PaymentType)
                }
                className={inputClass}
              >
                <option value="RECEIPT">دریافت وجه از مشتری</option>
                <option value="PAYMENT">پرداخت وجه به تأمین‌کننده</option>
              </select>
            </Field>

            <Field label="روش پرداخت">
              <select
                value={form.method}
                onChange={(event) =>
                  updateForm("method", event.target.value as PaymentMethod)
                }
                className={inputClass}
              >
                {Object.entries(methodLabels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>

            <Field label="طرف حساب">
              <input
                value={contactSearch}
                onChange={(event) => setContactSearch(event.target.value)}
                placeholder="جست‌وجوی مخاطب..."
                className={`${inputClass} mb-2`}
              />
              <select
                value={form.contactId}
                onChange={(event) => handleContactChange(event.target.value)}
                className={inputClass}
              >
                <option value="">بدون طرف حساب</option>
                {contacts
                  .filter(
                    (contact) => {
                      const query = contactSearch.trim().toLocaleLowerCase();
                      const typeMatches =
                        contact.type === "BOTH" ||
                        (form.type === "RECEIPT"
                          ? contact.type === "CUSTOMER"
                          : contact.type === "SUPPLIER");
                      return (
                        typeMatches &&
                        (!query ||
                          contact.name.toLocaleLowerCase().includes(query) ||
                          contact.phone?.includes(query) ||
                          contact.email?.toLocaleLowerCase().includes(query))
                      );
                    }
                  )
                  .map((contact) => (
                    <option key={contact.id} value={contact.id}>
                      {contact.name}
                    </option>
                  ))}
              </select>
            </Field>

            <div className="space-y-2">
              <span className="text-sm text-slate-300">انتخاب فاکتورهای قابل پرداخت</span>
              <input
                value={invoiceSearch}
                onChange={(event) => setInvoiceSearch(event.target.value)}
                placeholder="جست‌وجوی شماره یا طرف‌حساب فاکتور..."
                className={`${inputClass} mb-2`}
              />
              <p className="mb-2 text-xs text-slate-500">
                فقط فاکتورهای صادرشده و دارای مانده نمایش داده می‌شوند. انتخاب چند فاکتور باید از یک طرف حساب باشد.
              </p>
              <div className="max-h-72 space-y-2 overflow-y-auto rounded-xl border border-[#293642] p-2">
                {availableInvoices.length === 0 ? (
                  <p className="p-3 text-center text-xs text-slate-500">
                    فاکتور قابل پرداختی با این جست‌وجو پیدا نشد.
                  </p>
                ) : (
                  availableInvoices.map((invoice) => {
                    const invoiceBalance = BigInt(invoice.balanceDue ?? invoice.total);
                    const checked = selectedInvoiceIds.includes(invoice.id);
                    return (
                      <label
                        key={invoice.id}
                        className={`block cursor-pointer rounded-lg border p-3 transition ${
                          checked
                            ? "border-green-500/50 bg-green-500/5"
                            : "border-[#293642] hover:bg-white/[0.03]"
                        }`}
                      >
                        <span className="flex items-start gap-3">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={!checked && selectedInvoiceIds.length >= 50}
                            onChange={() => toggleInvoiceSelection(invoice)}
                            className="mt-1 accent-green-500"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="flex flex-wrap justify-between gap-2 text-sm font-semibold text-white">
                              <span>{invoice.invoiceNumber} — {invoice.contact?.name || "بدون طرف حساب"}</span>
                              <span className="text-green-300">
                                مانده: {formatAmount(invoiceBalance, currencyUnit)} {currencyLabel(currencyUnit)}
                              </span>
                            </span>
                            <span className="mt-2 grid gap-x-4 gap-y-1 text-[11px] text-slate-400 sm:grid-cols-2 lg:grid-cols-3">
                              <span>مبلغ اصلی: {formatAmount(invoice.total, currencyUnit)}</span>
                              <span>تخفیف فاکتور: {formatAmount(invoice.discount ?? "0", currencyUnit)}</span>
                              <span>مرجوعی: {formatAmount(invoice.returnsAmount ?? "0", currencyUnit)}</span>
                              <span>مبلغ خالص: {formatAmount(invoice.netAmount ?? invoice.total, currencyUnit)}</span>
                              <span>پرداخت قطعی: {formatAmount(invoice.paidCreditedAmount ?? "0", currencyUnit)}</span>
                              <span>چک در انتظار وصول: {formatAmount(invoice.pendingCheckAmount ?? "0", currencyUnit)}</span>
                            </span>
                          </span>
                        </span>
                      </label>
                    );
                  })
                )}
              </div>
            </div>

            {selectedInvoices.length > 0 && (
              <div className="space-y-3 rounded-xl border border-blue-500/20 bg-blue-500/5 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-bold text-white">
                    ترتیب تخصیص — {selectedInvoices.length.toLocaleString("fa-IR")} فاکتور
                  </h3>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedInvoiceIds([]);
                      setForm((previous) => ({ ...previous, discountAmount: "" }));
                    }}
                    className="text-xs text-red-300 hover:text-red-200"
                  >
                    حذف همه فاکتورها
                  </button>
                </div>
                {selectedInvoices.map((invoice, index) => (
                  <div
                    key={invoice.id}
                    className="flex flex-wrap items-center gap-2 rounded-lg border border-[#293642] bg-[#111b24]/70 p-3"
                  >
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-blue-500/15 text-xs font-bold text-blue-200">
                      {(index + 1).toLocaleString("fa-IR")}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold text-white">
                        {invoice.invoiceNumber} — {invoice.contact?.name || "بدون طرف حساب"}
                      </p>
                      <p className="mt-1 text-xs text-slate-400">
                        مانده فعلی: {formatAmount(invoice.balanceDue ?? invoice.total, currencyUnit)} {currencyLabel(currencyUnit)}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => moveSelectedInvoice(index, -1)}
                      disabled={index === 0}
                      aria-label={`انتقال ${invoice.invoiceNumber} به اولویت بالاتر`}
                      className="rounded-lg border border-[#293642] p-2 text-slate-300 disabled:opacity-30"
                    >
                      <ArrowUp size={16} />
                    </button>
                    <button
                      type="button"
                      onClick={() => moveSelectedInvoice(index, 1)}
                      disabled={index === selectedInvoices.length - 1}
                      aria-label={`انتقال ${invoice.invoiceNumber} به اولویت پایین‌تر`}
                      className="rounded-lg border border-[#293642] p-2 text-slate-300 disabled:opacity-30"
                    >
                      <ArrowDown size={16} />
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleInvoiceSelection(invoice)}
                      aria-label={`حذف فاکتور ${invoice.invoiceNumber}`}
                      className="rounded-lg border border-red-500/30 p-2 text-red-300"
                    >
                      <X size={16} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <Field label={`مبلغ (${currencyLabel(currencyUnit)})`}>
              <NumericInput
                required
                min="1"
                step="1"
                value={form.amount}
                onChange={(event) => updateForm("amount", event.target.value)}
                placeholder="مبلغ تراکنش"
                className={inputClass}
                dir="ltr"
              />
            </Field>

            {form.type === "RECEIPT" && selectedInvoiceIds.length > 0 && (
              <Field label={`تخفیف پرداخت (${currencyLabel(currencyUnit)}) — مستقل از تخفیف فاکتور`}>
                <NumericInput
                  min="0"
                  step="1"
                  value={form.discountAmount}
                  onChange={(event) => updateForm("discountAmount", event.target.value)}
                  placeholder="در صورت توافق، مبلغ تخفیف پرداخت"
                  className={inputClass}
                  dir="ltr"
                />
              </Field>
            )}

            {selectedInvoices.length > 0 && (
              <div className="space-y-3 rounded-xl border border-amber-500/25 bg-amber-500/5 p-4 text-sm">
                <h3 className="font-bold text-white">پیش‌نمایش تخصیص به ترتیب انتخاب</h3>
                <div className="grid gap-2 text-xs sm:grid-cols-2">
                  <p className="text-slate-300">
                    مبلغ واقعی پرداخت: <strong className="text-white">{formatAmount(parseDisplayAmountToRial(form.amount), currencyUnit)} {currencyLabel(currencyUnit)}</strong>
                  </p>
                  <p className="text-slate-300">
                    تخفیف پرداخت: <strong className="text-amber-200">{formatAmount(parseDisplayAmountToRial(form.discountAmount), currencyUnit)} {currencyLabel(currencyUnit)}</strong>
                  </p>
                  <p className="text-slate-300">
                    مبلغ مؤثر برای تسویه: <strong className="text-white">{formatAmount(previewCredit, currencyUnit)} {currencyLabel(currencyUnit)}</strong>
                  </p>
                  <p className="text-slate-300">
                    تخصیص‌یافته: {formatAmount(allocatedCash, currencyUnit)} پرداخت + {formatAmount(allocatedDiscount, currencyUnit)} تخفیف
                  </p>
                </div>
                {allocationPreview.allocations.map((allocation, index) => {
                  const invoice = selectedInvoices[index];
                  if (!invoice) return null;
                  const currentBalanceAfterPayment = checkIsPending
                    ? allocation.balance
                    : allocation.balanceAfterClearance;
                  return (
                    <div key={invoice.id} className="rounded-lg border border-[#293642] p-3 text-xs">
                      <div className="flex flex-wrap justify-between gap-2">
                        <strong className="text-white">
                          اولویت {(index + 1).toLocaleString("fa-IR")} — {invoice.invoiceNumber}
                        </strong>
                        <span className="text-slate-300">
                          تخصیص: {formatAmount(allocation.cashAmount, currencyUnit)} پرداخت + {formatAmount(allocation.discountAmount, currencyUnit)} تخفیف
                        </span>
                      </div>
                      <p className="mt-1 text-slate-400">
                        مانده پس از ثبت: {formatAmount(currentBalanceAfterPayment, currencyUnit)} {currencyLabel(currencyUnit)}
                        {checkIsPending && allocation.balanceAfterClearance !== allocation.balance
                          ? ` · پس از وصول چک: ${formatAmount(allocation.balanceAfterClearance, currencyUnit)} ${currencyLabel(currencyUnit)}`
                          : ""}
                      </p>
                    </div>
                  );
                })}
                {(allocationPreview.unallocatedCash > 0n ||
                  allocationPreview.unallocatedDiscount > 0n) && (
                  <p className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200">
                    تخصیص‌نیافته: {formatAmount(allocationPreview.unallocatedCash, currencyUnit)} پرداخت + {formatAmount(allocationPreview.unallocatedDiscount, currencyUnit)} تخفیف. ثبت این مبلغ اضافه مجاز نیست؛ مبلغ را کاهش دهید یا فاکتور دارای مانده انتخاب کنید.
                  </p>
                )}
                {checkIsPending && (
                  <p className="text-xs text-amber-200">
                    چک هنوز وصول نشده است؛ پرداخت و تخفیف تا زمان وصول در مانده قطعی اثر نمی‌گذارند.
                  </p>
                )}
              </div>
            )}

            <Field label="شماره پیگیری / شماره چک">
              <input
                maxLength={100}
                value={form.trackingNumber}
                onChange={(event) =>
                  updateForm("trackingNumber", event.target.value)
                }
                placeholder="اختیاری"
                className={inputClass}
              />
            </Field>
            {form.method === "CHECK" && (
              <>
                <Field label="شماره چک">
                  <input maxLength={100} value={form.checkNumber} onChange={(event) => updateForm("checkNumber", event.target.value)} className={inputClass} />
                </Field>
                <Field label="تاریخ صدور چک">
                  <DatePicker
                    value={form.checkIssuedAt ? toInvoiceDateObject(form.checkIssuedAt) : ""}
                    onChange={(date) => updateForm("checkIssuedAt", date ? invoiceDateToDay(date as DateObject) : "")}
                    calendar={persian}
                    locale={persian_fa}
                    calendarPosition="bottom-right"
                    format="YYYY/MM/DD"
                    inputClass={inputClass}
                  />
                </Field>
                <Field label="تاریخ سررسید چک">
                  <DatePicker
                    value={form.checkDueAt ? toInvoiceDateObject(form.checkDueAt) : ""}
                    onChange={(date) => updateForm("checkDueAt", date ? invoiceDateToDay(date as DateObject) : "")}
                    minDate={form.checkIssuedAt ? toInvoiceDateObject(form.checkIssuedAt) : undefined}
                    calendar={persian}
                    locale={persian_fa}
                    calendarPosition="bottom-right"
                    format="YYYY/MM/DD"
                    inputClass={inputClass}
                  />
                </Field>
                <Field label="در وجه">
                  <input maxLength={150} value={form.payableTo} onChange={(event) => updateForm("payableTo", event.target.value)} className={inputClass} />
                </Field>
                <Field label="تاریخ واقعی پاس‌شدن (در صورت پاس‌شدن)">
                  <div ref={checkClearedDatePickerContainerRef}>
                    <DatePicker
                      ref={checkClearedDatePickerRef}
                      value={form.checkClearedAt ? toInvoiceDateObject(form.checkClearedAt) : ""}
                      onChange={(date) => {
                        updateForm("checkClearedAt", date ? invoiceDateToDay(date as DateObject) : "");
                        checkClearedDatePickerRef.current?.closeCalendar();
                      }}
                      minDate={form.checkIssuedAt ? toInvoiceDateObject(form.checkIssuedAt) : undefined}
                      calendar={persian}
                      locale={persian_fa}
                      calendarPosition="bottom-right"
                      format="YYYY/MM/DD"
                      inputClass={inputClass}
                    />
                  </div>
                </Field>
              </>
            )}
            {(form.method === "CARD_TO_CARD" || form.method === "POS") && (
              <Field label={form.method === "POS" ? "دستگاه و حساب متصل" : "حساب یا کارت مقصد"}>
                <input maxLength={300} value={form.destinationDetails} onChange={(event) => updateForm("destinationDetails", event.target.value)} className={inputClass} />
              </Field>
            )}

            <Field label="تاریخ تراکنش">
              <div ref={transactionDatePickerContainerRef}>
                <DatePicker
                  ref={transactionDatePickerRef}
                  value={
                    form.paidAt
                      ? new DateObject({
                          date: new Date(form.paidAt),
                          calendar: persian,
                          locale: persian_fa,
                        })
                      : new DateObject({
                          calendar: persian,
                          locale: persian_fa,
                        })
                  }
                  onChange={(date) => {
                    if (!date) {
                      transactionDatePickerRef.current?.closeCalendar();
                      return;
                    }

                    const selectedDate = date.toDate();
                    const currentDate = form.paidAt
                      ? new Date(form.paidAt)
                      : new Date();

                    selectedDate.setHours(
                      currentDate.getHours(),
                      currentDate.getMinutes(),
                      0,
                      0,
                    );

                    updateForm(
                      "paidAt",
                      `${selectedDate.getFullYear()}-${String(
                        selectedDate.getMonth() + 1,
                      ).padStart(2, "0")}-${String(selectedDate.getDate()).padStart(
                        2,
                        "0",
                      )}T${String(selectedDate.getHours()).padStart(2, "0")}:${String(
                        selectedDate.getMinutes(),
                      ).padStart(2, "0")}`,
                    );
                    transactionDatePickerRef.current?.closeCalendar();
                  }}
                  calendar={persian}
                  locale={persian_fa}
                  calendarPosition="bottom-right"
                  format="YYYY/MM/DD"
                  inputClass={inputClass}
                />
              </div>
            </Field>

            <Field label="توضیحات">
              <textarea
                rows={3}
                maxLength={1000}
                value={form.description}
                onChange={(event) =>
                  updateForm("description", event.target.value)
                }
                placeholder="توضیحات تکمیلی..."
                className={`${inputClass} resize-none`}
              />
            </Field>

            <div className="flex justify-end gap-3 border-t border-[#293642] pt-4">
              <button
                type="button"
                onClick={() => {
                  setModalOpen(false);
                  setError("");
                }}
                className="rounded-xl border border-[#293642] px-5 py-3 text-sm text-slate-300"
              >
                انصراف
              </button>

              <button
                type="submit"
                disabled={saving}
                className="flex items-center gap-2 rounded-xl bg-green-500 px-5 py-3 text-sm font-bold text-black hover:bg-green-400 disabled:opacity-50"
              >
                {saving && <Loader2 size={16} className="animate-spin" />}
                ثبت تراکنش
              </button>
            </div>
          </form>
        </Modal>
      )}
    </section>
  );
}
