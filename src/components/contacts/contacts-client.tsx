"use client";

import {
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";
import {
  Users,
  Plus,
  Search,
  RefreshCw,
  X,
  Pencil,
  Archive,
  RotateCcw,
  Loader2,
  Phone,
  Mail,
  MapPin,
  UserRound,
  Truck,
  UserRoundCheck,
  BookOpen,
  ArrowLeftRight,
  Printer,
} from "lucide-react";
import DatePicker from "react-multi-date-picker";
import { formatInvoiceDate } from "@/lib/invoice-dates";
import { formatMoney } from "@/lib/currency";
import persian from "react-date-object/calendars/persian";
import persian_fa from "react-date-object/locales/persian_fa";
import gregorian from "react-date-object/calendars/gregorian";
import DateObject from "react-date-object";
import CursorPagination from "@/components/shared/cursor-pagination";
import useCursorPage from "@/hooks/use-cursor-page";
import useDebouncedValue from "@/hooks/use-debounced-value";
import type { QuickAction } from "@/lib/quick-actions";
import {
  enqueueOfflineOperation,
  getCachedEndpointCollection,
  getOfflineAccountKey,
  getOfflineOutboxOperations,
  isOfflineWorkspaceUnlocked,
} from "@/lib/offline-storage";


type ContactType = "CUSTOMER" | "SUPPLIER" | "BOTH";
type FilterType = "ALL" | ContactType;

type Contact = {
  id: string;
  name: string;
  type: ContactType;
  phone: string | null;
  email: string | null;
  address: string | null;
  description: string | null;
  isActive: boolean;
  createdAt: string;
  _count?: {
    invoices: number;
    payments: number;
  };
  offlineSyncStatus?: string;
};

type ContactForm = {
  name: string;
  type: ContactType;
  phone: string;
  email: string;
  address: string;
  description: string;
};

type LedgerInvoice = {
  id: string;
  invoiceNumber: string;
  type: "SALE" | "PURCHASE";
  invoiceDate: string;
  total: string;
  paidAmount: string;
  balanceDue: string;
  paymentMethods: { method: string; amount: string; paidAmount: string }[];
};

type LedgerInvoiceDetail = {
  id: string;
  invoiceNumber: string;
  type: "SALE" | "PURCHASE";
  status: string;
  invoiceDate: string;
  subtotal: string;
  extraCosts: string;
  discount: string;
  discountPercent?: string | null;
  creditAppliedAmount?: string;
  total: string;
  description: string | null;
  paidAmount: string;
  balanceDue: string;
  items: {
    id: string;
    quantity: string;
    unitPrice: string;
    total: string;
    product: { name: string; unit: string };
  }[];
  payments: {
    method: string;
    amount: string;
    description: string | null;
    status?: string;
    checkNumber?: string | null;
    checkIssuedAt?: string | null;
    checkDueAt?: string | null;
    checkClearedAt?: string | null;
    payableTo?: string | null;
    destinationDetails?: string | null;
  }[];
};

type LedgerData = {
  offlineSnapshotAt?: string;
  offlineSnapshotGeneration?: string;
  offlineComplete?: boolean;
  offlineConsistencyVerified?: boolean;
  customerCredit?: {
    availableAmount: string;
  };
  summary: {
    openingBalance: string;
    totalDebit: string;
    totalCredit: string;
    balance: string;
    transactionCount: number;
  };
  entries: {
    id: string;
    kind?: string;
    date: string;
    title: string;
    reference: string | null;
    description: string | null;
    direction: "DEBIT" | "CREDIT" | "INFO";
    amount: string;
    balance: string;
    paymentMethod?: string;
    trackingNumber?: string | null;
    paymentDetails?: Record<string, string | null>;
  }[];
  total: number;
  nextCursor: string | null;
};

type LedgerPrintData = {
  contact: Contact;
  startDate: string | null;
  endDate: string | null;
  summary: LedgerData["summary"];
  customerCredit?: LedgerData["customerCredit"];
  entries: LedgerData["entries"];
  offlineSnapshotAt?: string | null;
  offlineComplete?: boolean;
};

const paymentMethodLabels: Record<string, string> = {
  CASH: "نقدی",
  CHECK: "چک",
  CARD_TO_CARD: "کارت‌به‌کارت",
  POS: "کارت‌خوان",
  LEDGER: "حساب دفتری",
  BANK_TRANSFER: "انتقال بانکی",
};

const emptyForm: ContactForm = {
  name: "",
  type: "CUSTOMER",
  phone: "",
  email: "",
  address: "",
  description: "",
};

const inputClass =
  "w-full rounded-xl border border-[#293642] bg-[#111b24] px-4 py-3 text-sm text-white outline-none transition placeholder:text-slate-600 focus:border-green-500";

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

function typeLabel(type: ContactType) {
  const labels: Record<ContactType, string> = {
    CUSTOMER: "مشتری",
    SUPPLIER: "تأمین‌کننده",
    BOTH: "مشتری و تأمین‌کننده",
  };
  return labels[type];
}

function typeColor(type: ContactType) {
  if (type === "CUSTOMER") {
    return "border-blue-500/30 bg-blue-500/10 text-blue-400";
  }
  if (type === "SUPPLIER") {
    return "border-amber-500/30 bg-amber-500/10 text-amber-400";
  }
  return "border-purple-500/30 bg-purple-500/10 text-purple-400";
}

function toEnglishDigits(value: string): string {
  return value.replace(/[۰-۹]/g, (digit) =>
    String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)),
  );
}

function subscribeToConnection(onChange: () => void) {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

export default function ContactsClient({
  currencyUnit,
  userId,
  businessId,
  quickAction,
}: {
  currencyUnit: "RIAL" | "TOMAN";
  userId: string;
  businessId: string;
  quickAction?: QuickAction | null;
}) {
  const isOnline = useSyncExternalStore(
    subscribeToConnection,
    () => navigator.onLine,
    () => true,
  );

function formatLedgerAmount(amount: string) {
  return formatMoney(BigInt(amount), currencyUnit);
}

const [contacts, setContacts] = useState<Contact[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<FilterType>("ALL");
  const [statusFilter, setStatusFilter] = useState<"active" | "all">("active");
  const [modalOpen, setModalOpen] = useState(false);
  const [editingContact, setEditingContact] = useState<Contact | null>(null);
  const [form, setForm] = useState<ContactForm>(emptyForm);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [ledgerContact, setLedgerContact] = useState<Contact | null>(null);
  const [ledgerData, setLedgerData] = useState<LedgerData | null>(null);
  const [ledgerInvoices, setLedgerInvoices] = useState<LedgerInvoice[]>([]);
  const [invoiceSettlement, setInvoiceSettlement] = useState<"all" | "settled" | "outstanding">("all");
  const [invoiceNextCursor, setInvoiceNextCursor] = useState<string | null>(null);
  const [invoiceLoading, setInvoiceLoading] = useState(false);
  const [invoiceListError, setInvoiceListError] = useState("");
  const [expandedInvoiceId, setExpandedInvoiceId] = useState<string | null>(null);
  const [ledgerInvoiceDetail, setLedgerInvoiceDetail] = useState<LedgerInvoiceDetail | null>(null);
  const [ledgerInvoiceDetailError, setLedgerInvoiceDetailError] = useState("");
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [ledgerError, setLedgerError] = useState("");
  const [ledgerStartDate, setLedgerStartDate] = useState<DateObject | null>(null);
  const [ledgerEndDate, setLedgerEndDate] = useState<DateObject | null>(null);
  const [ledgerPrintData, setLedgerPrintData] = useState<LedgerPrintData | null>(null);
  const [ledgerPrintLoading, setLedgerPrintLoading] = useState(false);
  const [ledgerPrintError, setLedgerPrintError] = useState("");
  const [totalCount, setTotalCount] = useState(0);
  const [listStats, setListStats] = useState({
    active: 0,
    customers: 0,
    suppliers: 0,
  });
  const debouncedSearch = useDebouncedValue(search);
  const paging = useCursorPage();
  const ledgerPaging = useCursorPage();

  useEffect(() => {
    if (!ledgerPrintData) return;

    const cleanup = () => {
      document.body.classList.remove("printing-ledger");
      setLedgerPrintData(null);
    };
    const print = () => {
      document.body.classList.add("printing-ledger");
      window.addEventListener("afterprint", cleanup, { once: true });
      window.print();
    };

    const frame = window.requestAnimationFrame(print);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("afterprint", cleanup);
      document.body.classList.remove("printing-ledger");
    };
  }, [ledgerPrintData]);

  useEffect(() => {
    if (
      quickAction?.action !== "contact" ||
      quickAction.targetView !== "contacts"
    ) return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      setEditingContact(null);
      setForm({ ...emptyForm, type: "CUSTOMER" });
      setError("");
      setModalOpen(true);
    });
    return () => {
      active = false;
    };
  }, [quickAction?.requestId, quickAction?.action, quickAction?.targetView]);

  const loadContacts = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError("");

    try {
      const params = new URLSearchParams({
        status: statusFilter,
        type: typeFilter,
        limit: "50",
      });

      if (paging.cursor) params.set("cursor", paging.cursor);
      if (debouncedSearch.trim()) params.set("search", debouncedSearch.trim());

      const response = await fetch(`/api/contacts?${params.toString()}`, {
        cache: "no-store",
        signal,
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.message || "دریافت مخاطبین ناموفق بود.");
      }

      setContacts(data.contacts ?? []);
      setTotalCount(data.total ?? 0);
      setListStats(data.stats ?? { active: 0, customers: 0, suppliers: 0 });
      paging.setNextCursor(data.nextCursor ?? null);
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return;
      if (!navigator.onLine || err instanceof TypeError) {
        try {
          const account = getOfflineAccountKey(userId, businessId);
          if (!isOfflineWorkspaceUnlocked(account)) {
            throw new Error("برای مشاهده مخاطبین ذخیره‌شده، قفل محلی حساب را باز کنید.");
          }
          const [cached, operations] = await Promise.all([
            getCachedEndpointCollection(account, "/api/contacts", "contacts"),
            getOfflineOutboxOperations(account),
          ]);
          const cachedContacts = cached as Contact[];
          const byId = new Map(cachedContacts.map((contact) => [contact.id, contact]));
          for (const operation of operations) {
            if (operation.entityType !== "contact") continue;
            const request = operation.payload as {
              path?: unknown;
              body?: Record<string, unknown>;
            };
            if (request.path !== "/api/contacts" || !request.body) continue;
            const body = request.body;
            if (typeof body.id !== "string" || typeof body.name !== "string") continue;
            byId.set(body.id, {
              id: body.id,
              name: body.name,
              type: body.type as ContactType,
              phone: typeof body.phone === "string" ? body.phone : null,
              email: typeof body.email === "string" ? body.email : null,
              address: typeof body.address === "string" ? body.address : null,
              description: typeof body.description === "string" ? body.description : null,
              isActive: true,
              createdAt: operation.createdAt,
              _count: { invoices: 0, payments: 0 },
              offlineSyncStatus: operation.status,
            });
          }
          const query = debouncedSearch.trim().toLocaleLowerCase();
          const matchesType = (contact: Contact) =>
            typeFilter === "ALL" ||
            contact.type === typeFilter ||
            ((typeFilter === "CUSTOMER" || typeFilter === "SUPPLIER") &&
              contact.type === "BOTH");
          const filtered = [...byId.values()]
            .filter((contact) => statusFilter === "all" || contact.isActive)
            .filter(matchesType)
            .filter((contact) =>
              !query ||
              `${contact.name} ${contact.phone ?? ""} ${contact.email ?? ""}`
                .toLocaleLowerCase().includes(query)
            )
            .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
          const statsContacts = [...byId.values()]
            .filter(matchesType)
            .filter((contact) => !query ||
              `${contact.name} ${contact.phone ?? ""} ${contact.email ?? ""}`
                .toLocaleLowerCase().includes(query));
          setContacts(filtered);
          setTotalCount(filtered.length);
          setListStats({
            active: statsContacts.filter((contact) => contact.isActive).length,
            customers: statsContacts.filter((contact) =>
              (statusFilter === "all" || contact.isActive) &&
              (contact.type === "CUSTOMER" || contact.type === "BOTH")
            ).length,
            suppliers: statsContacts.filter((contact) =>
              (statusFilter === "all" || contact.isActive) &&
              (contact.type === "SUPPLIER" || contact.type === "BOTH")
            ).length,
          });
          paging.setNextCursor(null);
          setError("");
          return;
        } catch (cacheError) {
          console.error("Offline contact list load failed:", cacheError);
        }
      }
      setError(
        err instanceof Error ? err.message : "دریافت مخاطبین ناموفق بود."
      );
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [debouncedSearch, typeFilter, statusFilter, paging.cursor, paging.setNextCursor, userId, businessId]);

  useEffect(() => {
    const controller = new AbortController();
    queueMicrotask(() => {
      if (!controller.signal.aborted) void loadContacts(controller.signal);
    });
    return () => controller.abort();
  }, [loadContacts]);

  useEffect(() => {
    const refresh = () => void loadContacts();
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
  }, [loadContacts]);

  function updateForm<K extends keyof ContactForm>(
    key: K,
    value: ContactForm[K]
  ) {
    setForm((previous) => ({ ...previous, [key]: value }));
  }

  function openCreateModal() {
    setEditingContact(null);
    setForm(emptyForm);
    setError("");
    setModalOpen(true);
  }

  function startEditing(contact: Contact) {
    setEditingContact(contact);
    setForm({
      name: contact.name,
      type: contact.type,
      phone: contact.phone ?? "",
      email: contact.email ?? "",
      address: contact.address ?? "",
      description: contact.description ?? "",
    });
    setError("");
    setModalOpen(true);
  }

  async function submitContact(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!isOnline && editingContact) {
      setError("ویرایش مخاطب بدون اینترنت به‌دلیل نبود کنترل تعارض امن، غیرفعال است.");
      return;
    }
    setSaving(true);
    setError("");
    setSuccess("");
    let pendingCreate: { id: string; body: Record<string, unknown> } | null = null;
    let offlineEnqueued = false;

    try {
      const payload = {
        ...form,
        phone: form.phone.trim() || null,
        email: form.email.trim() || null,
        address: form.address.trim() || null,
        description: form.description.trim() || null,
      };

      const createId = editingContact ? null : crypto.randomUUID();
      const requestPayload = createId ? { ...payload, id: createId } : payload;
      if (createId) pendingCreate = { id: createId, body: requestPayload };
      const saveOfflineContact = async () => {
        if (!pendingCreate || editingContact) {
          throw new Error("ویرایش مخاطب بدون اتصال برای جلوگیری از تعارض پشتیبانی نمی‌شود.");
        }
        const account = getOfflineAccountKey(userId, businessId);
        if (!isOfflineWorkspaceUnlocked(account)) {
          throw new Error("برای نگهداری امن عملیات آفلاین، ابتدا قفل محلی حساب را باز کنید.");
        }
        await enqueueOfflineOperation(account, {
          entityType: "contact",
          entityId: pendingCreate.id,
          idempotencyKey: pendingCreate.id,
          payload: {
            path: "/api/contacts",
            method: "POST",
            body: pendingCreate.body,
          },
        });
        offlineEnqueued = true;
        setModalOpen(false);
        setEditingContact(null);
        setForm(emptyForm);
        setSuccess("مخاطب روی این دستگاه ذخیره شد؛ تا همگام‌سازی با سرور، ثبت نهایی نشده است.");
        await loadContacts();
      };
      if (!navigator.onLine && !editingContact) {
        await saveOfflineContact();
        return;
      }
      const response = await fetch(
        editingContact
          ? `/api/contacts/${editingContact.id}`
          : "/api/contacts",
        {
          method: editingContact ? "PATCH" : "POST",
          headers: {
            "Content-Type": "application/json",
            ...(createId ? { "Idempotency-Key": createId } : {}),
          },
          body: JSON.stringify(requestPayload),
        }
      );

      const data = await response.json();

      if (!response.ok) {
        if (response.status >= 500 && pendingCreate) {
          await saveOfflineContact();
          return;
        }
        throw new Error(data.message || "ذخیره مخاطب ناموفق بود.");
      }

      setModalOpen(false);
      setEditingContact(null);
      setForm(emptyForm);
      setSuccess(
        editingContact
          ? "اطلاعات مخاطب ویرایش شد."
          : "مخاطب با موفقیت ثبت شد."
      );

      await loadContacts();
    } catch (err) {
      if (
        !offlineEnqueued &&
        pendingCreate &&
        !editingContact &&
        (!navigator.onLine || err instanceof TypeError)
      ) {
        try {
          const account = getOfflineAccountKey(userId, businessId);
          if (!isOfflineWorkspaceUnlocked(account)) {
            throw new Error("برای نگهداری امن عملیات آفلاین، ابتدا قفل محلی حساب را باز کنید.");
          }
          await enqueueOfflineOperation(account, {
            entityType: "contact",
            entityId: pendingCreate.id,
            idempotencyKey: pendingCreate.id,
            payload: {
              path: "/api/contacts",
              method: "POST",
              body: pendingCreate.body,
            },
          });
          setModalOpen(false);
          setEditingContact(null);
          setForm(emptyForm);
          setSuccess("مخاطب روی این دستگاه ذخیره شد؛ تا همگام‌سازی با سرور، ثبت نهایی نشده است.");
          await loadContacts();
          return;
        } catch (offlineError) {
          setError(offlineError instanceof Error ? offlineError.message : "ذخیره آفلاین مخاطب ناموفق بود.");
          return;
        }
      }
      setError(err instanceof Error ? err.message : "ذخیره مخاطب ناموفق بود.");
    } finally {
      setSaving(false);
    }
  }

  async function archiveContact(contact: Contact) {
    if (!window.confirm(`مخاطب «${contact.name}» آرشیو شود؟`)) return;

    setError("");
    setSuccess("");

    try {
      const response = await fetch(`/api/contacts/${contact.id}`, {
        method: "DELETE",
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.message || "آرشیو مخاطب ناموفق بود.");
      }

      setSuccess("مخاطب آرشیو شد.");
      await loadContacts();
    } catch (err) {
      setError(err instanceof Error ? err.message : "آرشیو مخاطب ناموفق بود.");
    }
  }

  async function restoreContact(contact: Contact) {
    setError("");
    setSuccess("");

    try {
      const response = await fetch(`/api/contacts/${contact.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive: true }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.message || "فعال‌سازی مخاطب ناموفق بود.");
      }

      setSuccess("مخاطب دوباره فعال شد.");
      await loadContacts();
    } catch (err) {
      setError(err instanceof Error ? err.message : "فعال‌سازی ناموفق بود.");
    }
  }

  async function openLedger(
  contact: Contact,
  startDate = ledgerStartDate,
  endDate = ledgerEndDate,
    cursor: string | null = ledgerPaging.cursor,
  ) {
  setLedgerContact(contact);
  setLedgerData(null);
  setLedgerError("");
  setLedgerLoading(true);
  setInvoiceLoading(true);
  setInvoiceListError("");

  try {
const params = new URLSearchParams();
params.set("limit", "50");
if (cursor) params.set("cursor", cursor);

const invoiceParams = new URLSearchParams({
  limit: "50",
  settlement: invoiceSettlement,
});

if (startDate) {
  const date = toEnglishDigits(startDate.convert(gregorian).format("YYYY-MM-DD"));
  params.set("startDate", date);
  invoiceParams.set("startDate", date);
}

if (endDate) {
  const date = toEnglishDigits(endDate.convert(gregorian).format("YYYY-MM-DD"));
  params.set("endDate", date);
  invoiceParams.set("endDate", date);
}

const [response, invoicesResponse] = await Promise.all([
  fetch(`/api/contacts/${contact.id}/ledger?${params}`, { cache: "no-store" }),
  fetch(`/api/contacts/${contact.id}/invoices?${invoiceParams}`, { cache: "no-store" }),
]);
const [data, invoiceData] = await Promise.all([
  response.json(),
  invoicesResponse.json(),
]);

if (!response.ok) {
  throw new Error(data.error || data.message || "دریافت دفتر حساب ناموفق بود.");
}
if (!invoicesResponse.ok) {
  throw new Error(invoiceData.error || "دریافت فاکتورهای طرف حساب ناموفق بود.");
}
if (data.offlineIncomplete || invoiceData.offlineIncomplete) {
  setLedgerError(
    data.message ??
      invoiceData.message ??
      "اطلاعات دفتر حساب آفلاین کامل نیست؛ مانده قطعی قابل نمایش نیست.",
  );
  setLedgerData(null);
  setLedgerInvoices([]);
  setLedgerLoading(false);
  setInvoiceLoading(false);
  return;
}

setLedgerData(data);
setLedgerInvoices(invoiceData.invoices ?? []);
setInvoiceNextCursor(invoiceData.nextCursor ?? null);
setExpandedInvoiceId(null);
ledgerPaging.setNextCursor(data.nextCursor ?? null);
  } catch (err) {
    const message = err instanceof Error ? err.message : "دریافت دفتر حساب ناموفق بود.";
    setLedgerError(message);
    setInvoiceListError(message);
  } finally {
    setLedgerLoading(false);
    setInvoiceLoading(false);
  }
}

  async function printLedger() {
    if (!ledgerContact || ledgerPrintLoading) return;

    setLedgerPrintLoading(true);
    setLedgerPrintError("");
    try {
      const startDate = ledgerStartDate
        ? toEnglishDigits(ledgerStartDate.convert(gregorian).format("YYYY-MM-DD"))
        : null;
      const endDate = ledgerEndDate
        ? toEnglishDigits(ledgerEndDate.convert(gregorian).format("YYYY-MM-DD"))
        : null;
      const entries: LedgerData["entries"] = [];
      let cursor: string | null = null;
      let summary: LedgerData["summary"] | null = null;
      let customerCredit: LedgerData["customerCredit"];
      let offlineSnapshotAt: string | null = null;
      let offlineSnapshotGeneration: string | null = null;
      let offlineComplete: boolean | undefined;
      let pageSource: "online" | "offline" | null = null;

      do {
        const params = new URLSearchParams({ limit: "50" });
        if (startDate) params.set("startDate", startDate);
        if (endDate) params.set("endDate", endDate);
        if (cursor) params.set("cursor", cursor);

        const response = await fetch(
          `/api/contacts/${encodeURIComponent(ledgerContact.id)}/ledger?${params}`,
          { cache: "no-store" },
        );
        const data = await response.json();
        if (!response.ok) {
          throw new Error(data.error || data.message || "دریافت دفتر حساب ناموفق بود.");
        }
        if (data.offlineIncomplete) {
          throw new Error(
            data.message ??
              "اطلاعات دفتر حساب آفلاین برای چاپ کامل نیست؛ چاپ ناموفق بود.",
          );
        }
        const pageIsOffline = data.offlineComplete === true;
        if (!navigator.onLine && !pageIsOffline) {
          throw new Error(
            "کامل بودن snapshot دفتر حساب آفلاین تأیید نشده است؛ چاپ انجام نشد.",
          );
        }
        if (pageIsOffline && data.offlineConsistencyVerified !== true) {
          throw new Error(
            "سازگاری تراکنشی صفحات دفتر حساب آفلاین از سمت سرور تأیید نشده است؛ چاپ مسدود شد.",
          );
        }
        const currentPageSource = pageIsOffline ? "offline" : "online";
        if (pageSource && pageSource !== currentPageSource) {
          throw new Error("منبع صفحات دفتر حساب در زمان آماده‌سازی چاپ تغییر کرد.");
        }
        pageSource = currentPageSource;
        if (pageIsOffline) {
          if (
            typeof data.offlineSnapshotGeneration !== "string" ||
            !data.offlineSnapshotGeneration ||
            typeof data.offlineSnapshotAt !== "string" ||
            !Number.isFinite(Date.parse(data.offlineSnapshotAt))
          ) {
            throw new Error("شناسه یا زمان snapshot دفتر حساب برای چاپ معتبر نیست.");
          }
          if (
            offlineSnapshotGeneration &&
            offlineSnapshotGeneration !== data.offlineSnapshotGeneration
          ) {
            throw new Error("نسل صفحات دفتر حساب برای چاپ یکسان نیست.");
          }
          if (
            offlineSnapshotAt &&
            offlineSnapshotAt !== data.offlineSnapshotAt
          ) {
            throw new Error("زمان snapshot صفحات دفتر حساب برای چاپ یکسان نیست.");
          }
          offlineSnapshotGeneration = data.offlineSnapshotGeneration;
          offlineSnapshotAt =
            data.offlineSnapshotAt;
          offlineComplete = true;
        }
        if (
          !Array.isArray(data.entries) ||
          !data.summary ||
          typeof data.nextCursor !== "string" && data.nextCursor !== null
        ) {
          throw new Error("پاسخ دفتر حساب برای چاپ معتبر نیست.");
        }
        summary ??= data.summary as LedgerData["summary"];
        customerCredit ??= data.customerCredit as LedgerData["customerCredit"];
        entries.push(...(data.entries as LedgerData["entries"]));
        cursor = data.nextCursor;
      } while (cursor);

      if (!summary) throw new Error("خلاصه دفتر حساب برای چاپ دریافت نشد.");
      if (
        pageSource === "offline" &&
        (!offlineComplete || !offlineSnapshotAt || !offlineSnapshotGeneration)
      ) {
        throw new Error("کامل بودن snapshot دفتر حساب برای چاپ اثبات نشد.");
      }
      setLedgerPrintData({
        contact: ledgerContact,
        startDate,
        endDate,
        summary,
        customerCredit,
        entries,
        offlineSnapshotAt,
        offlineComplete,
      });
    } catch (error) {
      setLedgerPrintError(
        error instanceof Error ? error.message : "آماده‌سازی چاپ دفتر حساب ناموفق بود.",
      );
    } finally {
      setLedgerPrintLoading(false);
    }
  }

  async function loadMoreLedgerInvoices() {
    if (!ledgerContact || !invoiceNextCursor || invoiceLoading) return;
    setInvoiceLoading(true);
    setInvoiceListError("");

    try {
      const params = new URLSearchParams({
        limit: "50",
        settlement: invoiceSettlement,
        cursor: invoiceNextCursor,
      });
      if (ledgerStartDate) {
        params.set("startDate", toEnglishDigits(ledgerStartDate.convert(gregorian).format("YYYY-MM-DD")));
      }
      if (ledgerEndDate) {
        params.set("endDate", toEnglishDigits(ledgerEndDate.convert(gregorian).format("YYYY-MM-DD")));
      }
      const response = await fetch(
        `/api/contacts/${ledgerContact.id}/invoices?${params}`,
        { cache: "no-store" },
      );
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "دریافت فاکتورهای طرف حساب ناموفق بود.");
      }
      if (data.offlineIncomplete) {
        throw new Error(
          data.message ??
            "اطلاعات فاکتورهای طرف حساب آفلاین کامل نیست.",
        );
      }
      setLedgerInvoices((current) => [...current, ...(data.invoices ?? [])]);
      setInvoiceNextCursor(data.nextCursor ?? null);
    } catch (err) {
      setInvoiceListError(err instanceof Error ? err.message : "دریافت فاکتورهای طرف حساب ناموفق بود.");
    } finally {
      setInvoiceLoading(false);
    }
  }

  async function filterLedgerInvoices(value: "all" | "settled" | "outstanding") {
    setInvoiceSettlement(value);
    setInvoiceNextCursor(null);
    setLedgerInvoices([]);
    setExpandedInvoiceId(null);
    if (ledgerContact) {
      const params = new URLSearchParams({
        limit: "50",
        settlement: value,
      });
      if (ledgerStartDate) {
        params.set("startDate", toEnglishDigits(ledgerStartDate.convert(gregorian).format("YYYY-MM-DD")));
      }
      if (ledgerEndDate) {
        params.set("endDate", toEnglishDigits(ledgerEndDate.convert(gregorian).format("YYYY-MM-DD")));
      }
      setInvoiceLoading(true);
      setInvoiceListError("");
      try {
        const response = await fetch(
          `/api/contacts/${ledgerContact.id}/invoices?${params}`,
          { cache: "no-store" },
        );
        const data = await response.json();
        if (!response.ok) {
          throw new Error(data.error || "اعمال فیلتر فاکتورها ناموفق بود.");
        }
        if (data.offlineIncomplete) {
          throw new Error(
            data.message ??
              "اطلاعات فاکتورهای طرف حساب آفلاین کامل نیست.",
          );
        }
        setLedgerInvoices(data.invoices ?? []);
        setInvoiceNextCursor(data.nextCursor ?? null);
      } catch (err) {
        setInvoiceListError(err instanceof Error ? err.message : "اعمال فیلتر فاکتورها ناموفق بود.");
      } finally {
        setInvoiceLoading(false);
      }
    }
  }

  async function openLedgerInvoice(invoice: LedgerInvoice) {
    setExpandedInvoiceId(invoice.id);
    setLedgerInvoiceDetail(null);
    setLedgerInvoiceDetailError("");
    try {
      const response = await fetch(`/api/invoices/${invoice.id}`, { cache: "no-store" });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.message || data.error || "دریافت جزئیات فاکتور ناموفق بود.");
      }
      if (data.offlineIncomplete) {
        throw new Error(
          data.message ?? "جزئیات فاکتور در snapshot کامل آفلاین موجود نیست.",
        );
      }
      setLedgerInvoiceDetail({
        ...data.invoice,
        paidAmount: invoice.paidAmount,
        balanceDue: invoice.balanceDue,
      });
    } catch (err) {
      setLedgerInvoiceDetailError(err instanceof Error ? err.message : "دریافت جزئیات فاکتور ناموفق بود.");
    } finally {
      setExpandedInvoiceId(null);
    }
  }

  const activeCount = listStats.active;
  const customerCount = listStats.customers;
  const supplierCount = listStats.suppliers;

  return (
    <section dir="rtl" className="space-y-7">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
        <div>
          <h1 className="text-2xl font-bold text-white">مدیریت مخاطبین</h1>
          <p className="mt-2 text-sm text-slate-400">
            مشتریان و تأمین‌کنندگان کسب‌وکار خود را مدیریت کنید.
          </p>
        </div>

        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => window.print()}
            className="flex items-center justify-center gap-2 rounded-xl border border-[#293642] px-4 py-3 text-sm text-slate-300 transition hover:bg-white/5"
          >
            <Printer size={17} />
            چاپ فهرست
          </button>
          <button
            type="button"
            onClick={openCreateModal}
            className="flex items-center justify-center gap-2 rounded-xl bg-green-500 px-5 py-3 text-sm font-bold text-black transition hover:bg-green-400"
          >
            <Plus size={18} />
            افزودن مخاطب
          </button>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <div className="rounded-2xl border border-[#293642] bg-[#17232d] p-5">
          <div className="flex items-center justify-between">
            <span className="text-sm text-slate-400">مخاطبین نمایش‌داده‌شده</span>
            <Users className="text-green-400" size={21} />
          </div>
          <p className="mt-3 text-2xl font-bold text-white">
            {contacts.length.toLocaleString("fa-IR")}
          </p>
        </div>

        <div className="rounded-2xl border border-[#293642] bg-[#17232d] p-5">
          <div className="flex items-center justify-between">
            <span className="text-sm text-slate-400">مشتریان</span>
            <UserRound className="text-blue-400" size={21} />
          </div>
          <p className="mt-3 text-2xl font-bold text-white">
            {customerCount.toLocaleString("fa-IR")}
          </p>
        </div>

        <div className="rounded-2xl border border-[#293642] bg-[#17232d] p-5">
          <div className="flex items-center justify-between">
            <span className="text-sm text-slate-400">تأمین‌کنندگان</span>
            <Truck className="text-amber-400" size={21} />
          </div>
          <p className="mt-3 text-2xl font-bold text-white">
            {supplierCount.toLocaleString("fa-IR")}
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
              placeholder="جست‌وجوی نام، شماره تماس یا ایمیل..."
              className={`${inputClass} pr-11`}
            />
          </div>

          <select
            value={typeFilter}
            onChange={(event) =>
              {
                paging.resetPages();
                setTypeFilter(event.target.value as FilterType);
              }
            }
            className={`${inputClass} lg:w-48`}
          >
            <option value="ALL">همه انواع</option>
            <option value="CUSTOMER">مشتریان</option>
            <option value="SUPPLIER">تأمین‌کنندگان</option>
            <option value="BOTH">مشترک</option>
          </select>

          <select
            value={statusFilter}
            onChange={(event) =>
              {
                paging.resetPages();
                setStatusFilter(event.target.value as "active" | "all");
              }
            }
            className={`${inputClass} lg:w-44`}
          >
            <option value="active">مخاطبین فعال</option>
            <option value="all">همه مخاطبین</option>
          </select>

          <button
            type="button"
            onClick={() => void loadContacts()}
            disabled={loading}
            title="بروزرسانی"
            className="flex items-center justify-center rounded-xl border border-[#293642] px-4 text-slate-300 hover:bg-white/5 disabled:opacity-50"
          >
            <RefreshCw size={18} className={loading ? "animate-spin" : ""} />
          </button>
        </div>
      </div>

      <div className="overflow-hidden rounded-2xl border border-[#293642] bg-[#17232d]">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[850px] text-right">
            <thead className="border-b border-[#293642] bg-[#111b24]">
              <tr className="text-xs text-slate-400">
                <th className="px-5 py-4 font-medium">نام مخاطب</th>
                <th className="px-5 py-4 font-medium">نوع</th>
                <th className="px-5 py-4 font-medium">شماره تماس</th>
                <th className="px-5 py-4 font-medium">ایمیل</th>
                <th className="px-5 py-4 font-medium">وضعیت</th>
                <th className="px-5 py-4 font-medium">عملیات</th>
              </tr>
            </thead>

            <tbody className="divide-y divide-[#293642]">
              {loading ? (
                <tr>
                  <td colSpan={6} className="py-14 text-center text-slate-400">
                    <Loader2 className="mx-auto mb-3 animate-spin" size={23} />
                    در حال دریافت مخاطبین...
                  </td>
                </tr>
              ) : contacts.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-14 text-center">
                    <Users className="mx-auto mb-3 text-slate-600" size={32} />
                    <p className="text-sm text-slate-400">
                      مخاطبی برای نمایش وجود ندارد.
                    </p>
                  </td>
                </tr>
              ) : (
                contacts.map((contact) => (
                  <tr
                    key={contact.id}
                    className="text-sm transition hover:bg-white/[0.02]"
                  >
                    <td className="px-5 py-4">
                      <div className="font-medium text-white">
                        {contact.name}
                      </div>
                      {contact.offlineSyncStatus && contact.offlineSyncStatus !== "synced" && (
                        <div className="mt-1 text-xs text-amber-400">
                          در انتظار همگام‌سازی؛ ثبت نهایی نشده است
                        </div>
                      )}
                      {contact.address && (
                        <div className="mt-1 flex items-center gap-1 text-xs text-slate-500">
                          <MapPin size={12} />
                          <span className="max-w-48 truncate">
                            {contact.address}
                          </span>
                        </div>
                      )}
                    </td>

                    <td className="px-5 py-4">
                      <span
                        className={`inline-flex rounded-lg border px-2.5 py-1 text-xs ${typeColor(contact.type)}`}
                      >
                        {typeLabel(contact.type)}
                      </span>
                    </td>

                    <td className="px-5 py-4 text-slate-300" dir="ltr">
                      <span className="flex items-center justify-end gap-2">
                        {contact.phone || "—"}
                        {contact.phone && (
                          <Phone size={14} className="text-slate-500" />
                        )}
                      </span>
                    </td>

                    <td className="px-5 py-4 text-slate-400" dir="ltr">
                      {contact.email || "—"}
                    </td>

                    <td className="px-5 py-4">
                      <span
                        className={`rounded-lg px-2.5 py-1 text-xs ${
                          contact.isActive
                            ? "bg-green-500/10 text-green-400"
                            : "bg-red-500/10 text-red-400"
                        }`}
                      >
                        {contact.isActive ? "فعال" : "آرشیوشده"}
                      </span>
                    </td>

                    <td className="px-5 py-4">
                      <div className="flex items-center gap-2">
                        <button
  type="button"
  title="مشاهده دفتر حساب"
  onClick={() => {
    ledgerPaging.resetPages();
    void openLedger(contact, ledgerStartDate, ledgerEndDate, null);
  }}
  className="rounded-lg border border-[#293642] p-2 text-blue-400 transition hover:border-blue-500/50 hover:bg-blue-500/10"
>
  <BookOpen size={16} />
</button>
                        {contact.isActive ? (
                          <>
                            <button
                              type="button"
                              title="ویرایش مخاطب"
                              onClick={() => startEditing(contact)}
                              className="rounded-lg border border-[#293642] p-2 text-slate-300 hover:border-green-500/50 hover:text-green-400"
                            >
                              <Pencil size={16} />
                            </button>
                            <button
                              type="button"
                              title="آرشیو مخاطب"
                              onClick={() => void archiveContact(contact)}
                              className="rounded-lg border border-[#293642] p-2 text-red-400 hover:border-red-500/50"
                            >
                              <Archive size={16} />
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            title="فعال‌سازی مجدد"
                            onClick={() => void restoreContact(contact)}
                            className="flex items-center gap-2 rounded-lg border border-green-500/30 px-3 py-2 text-xs text-green-400 hover:bg-green-500/10"
                          >
                            <RotateCcw size={15} />
                            فعال‌سازی
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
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

      <p className="text-xs text-slate-500">
        تعداد مخاطبین فعال در نتایج: {activeCount.toLocaleString("fa-IR")}
      </p>

      {modalOpen && (
        <Modal
          title={editingContact ? "ویرایش مخاطب" : "افزودن مخاطب جدید"}
          onClose={() => {
            setModalOpen(false);
            setEditingContact(null);
            setError("");
          }}
        >
          <form onSubmit={submitContact} className="space-y-4">
            {error && (
              <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-400">
                {error}
              </div>
            )}

            <Field label="نام مخاطب *">
              <input
                required
                minLength={2}
                maxLength={150}
                value={form.name}
                onChange={(event) => updateForm("name", event.target.value)}
                placeholder="نام شخص یا شرکت"
                className={inputClass}
              />
            </Field>

            <Field label="نوع مخاطب *">
              <select
                required
                value={form.type}
                onChange={(event) =>
                  updateForm("type", event.target.value as ContactType)
                }
                className={inputClass}
              >
                <option value="CUSTOMER">مشتری</option>
                <option value="SUPPLIER">تأمین‌کننده</option>
                <option value="BOTH">مشتری و تأمین‌کننده</option>
              </select>
            </Field>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="شماره تماس">
                <input
                  maxLength={30}
                  value={form.phone}
                  onChange={(event) => updateForm("phone", event.target.value)}
                  placeholder="09..."
                  className={inputClass}
                  dir="ltr"
                />
              </Field>

              <Field label="ایمیل">
                <input
                  type="email"
                  maxLength={150}
                  value={form.email}
                  onChange={(event) => updateForm("email", event.target.value)}
                  placeholder="example@email.com"
                  className={inputClass}
                  dir="ltr"
                />
              </Field>
            </div>

            <Field label="آدرس">
              <input
                maxLength={1000}
                value={form.address}
                onChange={(event) => updateForm("address", event.target.value)}
                placeholder="آدرس کامل مخاطب"
                className={inputClass}
              />
            </Field>

            <Field label="توضیحات">
              <textarea
                rows={3}
                maxLength={2000}
                value={form.description}
                onChange={(event) =>
                  updateForm("description", event.target.value)
                }
                placeholder="توضیحات تکمیلی..."
                className={`${inputClass} resize-none`}
              />
            </Field>

            <div className="flex justify-end gap-3 border-t border-[#293642] pt-4">
              {!isOnline && editingContact && (
                <p role="status" className="ml-auto text-sm text-amber-400">
                  ویرایش مخاطب آفلاین غیرفعال است؛ برای جلوگیری از بازنویسی تغییرات هم‌زمان، آنلاین شوید.
                </p>
              )}
              <button
                type="button"
                onClick={() => {
                  setModalOpen(false);
                  setEditingContact(null);
                  setError("");
                }}
                className="rounded-xl border border-[#293642] px-5 py-3 text-sm text-slate-300"
              >
                انصراف
              </button>

              <button
                type="submit"
                disabled={saving || (!isOnline && Boolean(editingContact))}
                className="flex items-center gap-2 rounded-xl bg-green-500 px-5 py-3 text-sm font-bold text-black hover:bg-green-400 disabled:opacity-50"
              >
                {saving && <Loader2 size={16} className="animate-spin" />}
                {editingContact ? "ذخیره تغییرات" : "ثبت مخاطب"}
              </button>
            </div>
          </form>
        </Modal>
      )}
      {ledgerContact && (
  <Modal
    title={`دفتر حساب: ${ledgerContact.name}`}
    onClose={() => {
      setLedgerContact(null);
      setLedgerData(null);
      setLedgerInvoices([]);
      setInvoiceNextCursor(null);
      setExpandedInvoiceId(null);
      setLedgerInvoiceDetail(null);
      setLedgerInvoiceDetailError("");
      setLedgerError("");
      setInvoiceListError("");
    }}
  >
    <div className="space-y-4">
      {ledgerLoading ? (
        <div className="py-12 text-center text-slate-400">
          <Loader2 className="mx-auto mb-3 animate-spin" size={25} />
          در حال دریافت دفتر حساب...
        </div>
      ) : ledgerError ? (
        <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-400">
          {ledgerError}
        </div>
      ) : ledgerData ? (
        <div className="space-y-4">
          <div className="overflow-hidden rounded-xl border border-[#293642]">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#293642] p-4">
              <p className="font-bold text-white">فاکتورهای طرف حساب</p>
              <select
                value={invoiceSettlement}
                onChange={(event) => {
                  void filterLedgerInvoices(event.target.value as typeof invoiceSettlement);
                }}
                className="rounded-lg border border-[#344452] bg-[#111b24] px-3 py-2 text-sm text-white"
              >
                <option value="all">همه فاکتورها</option>
                <option value="outstanding">دارای مانده</option>
                <option value="settled">تسویه‌شده</option>
              </select>
            </div>
            {invoiceListError ? (
              <p className="p-4 text-sm text-red-400">{invoiceListError}</p>
            ) : invoiceLoading ? (
              <p className="p-4 text-center text-sm text-slate-400">در حال دریافت فاکتورها...</p>
            ) : ledgerInvoices.length === 0 ? (
              <p className="p-4 text-center text-sm text-slate-500">فاکتوری با این وضعیت پیدا نشد.</p>
            ) : (
              <div className="divide-y divide-[#293642]">
                {ledgerInvoices.map((invoice) => {
                  const expanded = expandedInvoiceId === invoice.id;
                  return (
                    <div key={invoice.id}>
                      <button
                        type="button"
                        onClick={() => void openLedgerInvoice(invoice)}
                        className="flex w-full flex-wrap items-center justify-between gap-2 p-4 text-right transition hover:bg-white/5"
                      >
                        <span>
                          <span className="block font-semibold text-white">
                            {invoice.type === "SALE" ? "فروش" : "خرید"} · {invoice.invoiceNumber}
                          </span>
                          <span className="mt-1 block text-xs text-slate-400">
                            {formatInvoiceDate(invoice.invoiceDate)}
                          </span>
                        </span>
                        <span className={`text-sm font-semibold ${BigInt(invoice.balanceDue) > 0n ? "text-amber-400" : "text-green-400"}`}>
                          {expanded ? "در حال دریافت جزئیات..." : BigInt(invoice.balanceDue) > 0n ? "دارای مانده · مشاهده جزئیات" : "تسویه‌شده · مشاهده جزئیات"}
                        </span>
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            {invoiceNextCursor && (
              <button
                type="button"
                onClick={() => void loadMoreLedgerInvoices()}
                disabled={invoiceLoading}
                className="w-full border-t border-[#293642] px-4 py-3 text-sm text-green-400 hover:bg-white/5 disabled:opacity-50"
              >
                {invoiceLoading ? "در حال دریافت..." : "نمایش فاکتورهای بیشتر"}
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-[#293642] bg-[#111b24] p-4">
              <p className="text-xs text-slate-400">بدهکار</p>
              <p className="mt-2 font-bold text-red-400">
                {formatLedgerAmount(ledgerData.summary.totalDebit)}
              </p>
            </div>
            <div className="rounded-xl border border-[#293642] bg-[#111b24] p-4">
              <p className="text-xs text-slate-400">اعتبار قابل استفاده مشتری</p>
              <p className="mt-2 font-bold text-cyan-300">
                {formatLedgerAmount(ledgerData.customerCredit?.availableAmount ?? "0")}
              </p>
            </div>

            <div className="rounded-xl border border-[#293642] bg-[#111b24] p-4">
              <p className="text-xs text-slate-400">پرداختی</p>
              <p className="mt-2 font-bold text-green-400">
                {formatLedgerAmount(ledgerData.summary.totalCredit)}
              </p>
              <p className="mt-1 text-[11px] text-slate-500">
                شامل تراکنش‌های کاهنده مانده، از جمله مرجوعی‌ها
              </p>
            </div>
          </div>

          <div className="rounded-xl border border-[#293642] bg-[#111b24] p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-slate-400">مانده</p>
              {ledgerData.offlineSnapshotAt && (
                <p className="text-[11px] text-amber-300">
                  آفلاین · آخرین دریافت کامل: {new Date(ledgerData.offlineSnapshotAt).toLocaleString("fa-IR")}
                  {" "}— تغییرات پس از دریافت یا هم‌زمان بین درخواست‌ها ممکن است منعکس نشده باشد.
                </p>
              )}
              <button
                type="button"
                onClick={() => void printLedger()}
                disabled={ledgerPrintLoading}
                className="inline-flex items-center gap-2 rounded-lg border border-[#344452] px-3 py-2 text-sm text-slate-200 transition hover:bg-[#1c2a36] disabled:opacity-50"
              >
                {ledgerPrintLoading ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Printer className="size-4" />
                )}
                {ledgerPrintLoading ? "آماده‌سازی چاپ..." : "چاپ دفتر حساب"}
              </button>
            </div>
            {ledgerPrintError && (
              <p role="alert" className="mt-2 text-sm text-red-400">
                {ledgerPrintError}
              </p>
            )}
            <p className="mt-2 text-xl font-bold text-white">
              {formatLedgerAmount(ledgerData.summary.balance)}
            </p>
            <p className="mt-2 text-sm text-slate-300">
              {BigInt(ledgerData.summary.balance) > 0n
                ? "طرف حساب به ما بدهکار است."
                : BigInt(ledgerData.summary.balance) < 0n
                  ? "ما به طرف حساب بدهکاریم."
                  : "حساب تسویه است."}
            </p>
          </div>

          <div className="overflow-hidden rounded-xl border border-[#293642]">
  <div className="border-b border-[#293642] p-4">
    <p className="font-bold text-white">گردش حساب</p>
  </div>
<div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
  <div>
    <label className="mb-2 block text-sm text-slate-400">
      از تاریخ
    </label>
    <DatePicker
      calendar={persian}
      locale={persian_fa}
      value={ledgerStartDate}
      onChange={(date) => {
  setLedgerStartDate(date);
}}
      calendarPosition="bottom-right"
      inputClass="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-sm text-white"
      placeholder="انتخاب تاریخ شروع"
    />
  </div>

  <div>
    <label className="mb-2 block text-sm text-slate-400">
      تا تاریخ
    </label>
    <DatePicker
      calendar={persian}
      locale={persian_fa}
      value={ledgerEndDate}
     onChange={(date) => {
  setLedgerEndDate(date);
}}
      calendarPosition="bottom-right"
      inputClass="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-sm text-white"
      placeholder="انتخاب تاریخ پایان"
    />
  </div>

    <button
  type="button"
  onClick={() => {
    if (ledgerContact) {
      ledgerPaging.resetPages();
      openLedger(ledgerContact, ledgerStartDate, ledgerEndDate, null);
    }
  }}
  style={{justifyItems : "center"}}
  disabled={ledgerLoading}
  className="col-span-2 w-[89%] m-auto rounded-xl bg-emerald-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-emerald-500 disabled:opacity-50"
>
  {ledgerLoading ? "در حال اعمال..." : "اعمال فیلتر"}
</button>
</div>

<div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#293642] bg-[#111b24] p-4">
  <div>
    <p className="text-sm text-slate-400">مانده اول دوره</p>
    <p className="mt-1 font-semibold text-white">
      {formatLedgerAmount(ledgerData.summary.openingBalance)}{" "}
      {currencyUnit === "TOMAN" ? "تومان" : "ریال"}
    </p>
  </div>

  <button
    type="button"
    onClick={() => {
      setLedgerStartDate(null);
      setLedgerEndDate(null);

      if (ledgerContact) {
        ledgerPaging.resetPages();
        openLedger(ledgerContact, null, null, null);
      }
    }}
    className="rounded-lg border border-[#344452] px-4 py-2 text-sm text-slate-300 transition hover:bg-[#1c2a36]"
  >
    پاک‌کردن فیلتر تاریخ
  </button>
</div>
  {ledgerData.entries.length === 0 ? (
    <p className="py-10 text-center text-sm text-slate-500">
      هنوز تراکنشی ثبت نشده است.
    </p>
  ) : (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[650px] text-right text-sm">
        <thead className="bg-[#111b24] text-xs text-slate-400">
          <tr>
            <th className="p-3">تاریخ</th>
            <th className="p-3">شرح</th>
            <th className="p-3">بدهکار</th>
            <th className="p-3">پرداختی</th>
            <th className="p-3">مانده</th>
          </tr>
        </thead>

        <tbody className="divide-y divide-[#293642]">
          {ledgerData.entries.map((entry) => (
            <tr key={entry.id} className="text-slate-300">
              <td className="whitespace-nowrap p-3">
                {formatInvoiceDate(entry.date)}
              </td>
              <td className="p-3">
                <p>{entry.title}</p>
                {entry.reference && <p className="text-xs text-slate-500">{entry.reference}</p>}
                {entry.description && <p className="text-xs text-slate-500">{entry.description}</p>}
                {entry.paymentMethod && (
                  <p className="text-xs text-slate-400">
                    روش پرداخت: {paymentMethodLabels[entry.paymentMethod] ?? entry.paymentMethod}
                    {entry.trackingNumber ? ` — پیگیری: ${entry.trackingNumber}` : ""}
                  </p>
                )}
                {entry.direction === "INFO" && (
                  <p className="text-xs text-slate-400">
                    {entry.kind === "CUSTOMER_CREDIT"
                      ? `اعتبار ثبت‌شده: ${formatLedgerAmount(entry.amount)} (اثر مانده در تراکنش مبدأ محاسبه شده است)`
                      : entry.kind === "CUSTOMER_CREDIT_APPLICATION"
                        ? `اعتبار مصرف‌شده: ${formatLedgerAmount(entry.amount)} (بدون دوباره‌شماری در مانده دفتر)`
                        : entry.paymentMethod === "CHECK" && !entry.paymentDetails?.checkClearedAt
                      ? `چک در انتظار پاس‌شدن است؛ ${formatLedgerAmount(entry.amount)} هنوز از بدهی کسر نشده است.`
                      : `مبلغ حساب دفتری: ${formatLedgerAmount(entry.amount)} (بدون اثر نقدی بر مانده)`}
                  </p>
                )}
                {entry.paymentDetails && Object.entries(entry.paymentDetails)
                  .map(([key, value]) => {
                    if (typeof value !== "string" || !value) return null;
                    const labels: Record<string, string> = {
                      checkNumber: "شماره چک",
                      checkIssuedAt: "تاریخ صدور",
                      checkDueAt: "سررسید",
                      checkClearedAt: "تاریخ پاس‌شدن",
                      payableTo: "در وجه",
                      destinationDetails: "حساب/کارت مقصد",
                    };
                    return (
                      <p key={key} className="text-xs text-slate-500">
                        {labels[key] ?? key}: {value}
                      </p>
                    );
                  })}
              </td>
              <td className="p-3 font-medium text-red-400">
                {entry.direction === "DEBIT"
                  ? formatLedgerAmount(entry.amount)
                  : "—"}
              </td>
              <td className="p-3 font-medium text-green-400">
                {entry.direction === "CREDIT"
                  ? formatLedgerAmount(entry.amount)
                  : "—"}
              </td>
              <td className="p-3">
                {formatLedgerAmount(entry.balance)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )}
  <CursorPagination
    total={ledgerData.total ?? 0}
    page={ledgerPaging.page}
    hasNext={Boolean(ledgerPaging.nextCursor)}
    loading={ledgerLoading}
    onPrevious={() => {
      const cursor = ledgerPaging.previousPage();
      if (ledgerContact) {
        void openLedger(ledgerContact, ledgerStartDate, ledgerEndDate, cursor);
      }
    }}
    onNext={() => {
      const cursor = ledgerPaging.nextPage();
      if (ledgerContact && cursor) {
        void openLedger(ledgerContact, ledgerStartDate, ledgerEndDate, cursor);
      }
    }}
  />
</div>
        </div>
      ) : null}
    </div>
  </Modal>
)}
{ledgerInvoiceDetailError && (
  <Modal
    title="جزئیات فاکتور"
    onClose={() => setLedgerInvoiceDetailError("")}
  >
    <p role="alert" className="text-sm text-red-400">{ledgerInvoiceDetailError}</p>
  </Modal>
)}
{ledgerInvoiceDetail && (
  <Modal
    title={`${ledgerInvoiceDetail.type === "SALE" ? "جزئیات فاکتور فروش" : "جزئیات فاکتور خرید"} · ${ledgerInvoiceDetail.invoiceNumber}`}
    onClose={() => setLedgerInvoiceDetail(null)}
  >
    <div className="space-y-4">
      <div className="grid gap-3 text-sm sm:grid-cols-2">
        <p className="text-slate-400">
          تاریخ: <span className="text-white">{formatInvoiceDate(ledgerInvoiceDetail.invoiceDate)}</span>
        </p>
        <p className="text-slate-400">
          وضعیت: <span className="text-white">{ledgerInvoiceDetail.status === "ISSUED" ? "صادرشده" : ledgerInvoiceDetail.status === "DRAFT" ? "پیش‌نویس" : "لغوشده"}</span>
        </p>
      </div>

      <div className="overflow-x-auto rounded-xl border border-[#293642]">
        <p className="px-3 pt-3 text-xs text-slate-400">
          تعداد اقلام فاکتور: {new Intl.NumberFormat("fa-IR").format(ledgerInvoiceDetail.items.length)} قلم
        </p>
        <table className="w-full min-w-[560px] text-right text-sm">
          <thead className="bg-[#111b24] text-xs text-slate-400">
            <tr>
              <th className="p-3">ردیف</th>
              <th className="p-3">کالا</th>
              <th className="p-3">تعداد</th>
              <th className="p-3">قیمت واحد</th>
              <th className="p-3">مبلغ</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#293642]">
            {ledgerInvoiceDetail.items.map((item, index) => (
              <tr key={item.id} className="text-slate-300">
                <td className="p-3 text-slate-500">{new Intl.NumberFormat("fa-IR").format(index + 1)}</td>
                <td className="p-3 text-white">{item.product.name}</td>
                <td className="p-3">{new Intl.NumberFormat("fa-IR", { maximumFractionDigits: 0 }).format(Number(item.quantity))} {item.product.unit}</td>
                <td className="p-3">{formatLedgerAmount(item.unitPrice)}</td>
                <td className="p-3">{formatLedgerAmount(item.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="space-y-2 rounded-xl border border-[#293642] bg-[#111b24] p-4 text-sm">
        <div className="flex justify-between text-slate-300"><span>جمع کالاها</span><span>{formatLedgerAmount(ledgerInvoiceDetail.subtotal)}</span></div>
        <div className="flex justify-between text-slate-300"><span>تخفیف{ledgerInvoiceDetail.discountPercent ? ` (${ledgerInvoiceDetail.discountPercent}٪)` : ""}</span><span>{formatLedgerAmount(ledgerInvoiceDetail.discount)}</span></div>
        <div className="flex justify-between text-slate-300"><span>هزینه جانبی</span><span>{formatLedgerAmount(ledgerInvoiceDetail.extraCosts)}</span></div>
        <div className="flex justify-between border-t border-[#293642] pt-2 font-bold text-white"><span>مبلغ نهایی</span><span>{formatLedgerAmount(ledgerInvoiceDetail.total)}</span></div>
        <div className="flex justify-between text-green-400"><span>پرداخت واقعی ثبت‌شده</span><span>{formatLedgerAmount(ledgerInvoiceDetail.paidAmount)}</span></div>
        {ledgerInvoiceDetail.creditAppliedAmount && BigInt(ledgerInvoiceDetail.creditAppliedAmount) > 0n && (
          <div className="flex justify-between text-cyan-300"><span>اعتبار مشتری مصرف‌شده</span><span>{formatLedgerAmount(ledgerInvoiceDetail.creditAppliedAmount)}</span></div>
        )}
        <div className="flex justify-between font-semibold text-amber-400"><span>{ledgerInvoiceDetail.type === "SALE" ? "مانده بدهی مشتری پس از مرجوعی‌ها" : "مانده بدهی به تأمین‌کننده پس از مرجوعی‌ها"}</span><span>{formatLedgerAmount(ledgerInvoiceDetail.balanceDue)}</span></div>
      </div>

      <section className="rounded-xl border border-[#293642] p-4">
        <h3 className="mb-2 font-bold text-white">پرداخت‌ها و اطلاعات تکمیلی</h3>
        {ledgerInvoiceDetail.payments.length === 0 ? (
          <p className="text-sm text-slate-500">پرداختی برای این فاکتور ثبت نشده است.</p>
        ) : ledgerInvoiceDetail.payments.map((payment, index) => (
          <div key={`${payment.method}-${index}`} className="border-t border-[#293642] py-3 text-sm text-slate-300">
            <p className="font-semibold text-white">
              {paymentMethodLabels[payment.method] ?? payment.method} · {formatLedgerAmount(payment.amount)}
              {payment.status === "PENDING" ? " · در انتظار تأیید" : ""}
              {payment.method === "CHECK" ? payment.checkClearedAt ? " · پاس‌شده" : " · پاس‌نشده" : ""}
            </p>
            {payment.description && <p className="mt-1 text-xs text-slate-400">شرح: {payment.description}</p>}
            {payment.checkNumber && <p className="mt-1 text-xs text-slate-400">شماره چک: {payment.checkNumber}</p>}
            {payment.checkIssuedAt && <p className="mt-1 text-xs text-slate-400">تاریخ صدور: {formatInvoiceDate(payment.checkIssuedAt)}</p>}
            {payment.checkDueAt && <p className="mt-1 text-xs text-slate-400">تاریخ سررسید: {formatInvoiceDate(payment.checkDueAt)}</p>}
            {payment.checkClearedAt && <p className="mt-1 text-xs text-slate-400">تاریخ واقعی پاس‌شدن: {formatInvoiceDate(payment.checkClearedAt)}</p>}
            {payment.payableTo && <p className="mt-1 text-xs text-slate-400">در وجه: {payment.payableTo}</p>}
            {payment.destinationDetails && <p className="mt-1 text-xs text-slate-400">مقصد: {payment.destinationDetails}</p>}
          </div>
        ))}
      </section>
      {ledgerInvoiceDetail.description && (
        <p className="rounded-xl border border-[#293642] p-4 text-sm text-slate-300">توضیحات: {ledgerInvoiceDetail.description}</p>
      )}
    </div>
  </Modal>
)}
<section className="print-only" dir="rtl">
  <h1>فهرست مخاطبین</h1>
  <p>تاریخ چاپ: {formatInvoiceDate(new Date())}</p>
  <table className="print-invoice-table">
    <thead>
      <tr>
        <th>ردیف</th><th>نام</th><th>نوع</th><th>تلفن</th><th>ایمیل</th><th>آدرس</th>
      </tr>
    </thead>
    <tbody>
      {contacts.map((contact, index) => (
        <tr key={contact.id}>
          <td>{new Intl.NumberFormat("fa-IR").format(index + 1)}</td>
          <td>{contact.name}</td>
          <td>{typeLabel(contact.type)}</td>
          <td>{contact.phone || "—"}</td>
          <td>{contact.email || "—"}</td>
          <td>{contact.address || "—"}</td>
        </tr>
      ))}
    </tbody>
  </table>
</section>
{ledgerPrintData && (
  <section className="print-only print-ledger-root" dir="rtl">
    <h1 className="print-ledger-title">دفتر حساب مشتری</h1>
    <div className="print-ledger-customer">
      <p><strong>نام مشتری:</strong> {ledgerPrintData.contact.name}</p>
      <p><strong>نوع حساب:</strong> {typeLabel(ledgerPrintData.contact.type)}</p>
      <p><strong>تلفن:</strong> {ledgerPrintData.contact.phone || "—"}</p>
      <p><strong>بازه:</strong> {ledgerPrintData.startDate ?? "ابتدا"} تا {ledgerPrintData.endDate ?? "امروز"}</p>
      <p><strong>واحد پول:</strong> {currencyUnit === "TOMAN" ? "تومان" : "ریال"}</p>
      <p><strong>تاریخ چاپ:</strong> {formatInvoiceDate(new Date())}</p>
      {ledgerPrintData.offlineComplete === true && (
        <p>
          <strong>نوع گزارش:</strong>{" "}
          دریافت آفلاین تکمیل‌شده
          {" — "}
          زمان تکمیل دریافت:{" "}
          {ledgerPrintData.offlineSnapshotAt
            ? new Date(ledgerPrintData.offlineSnapshotAt).toLocaleString("fa-IR")
            : "نامشخص"}
          {" — ممکن است تغییرات پس از دریافت یا تغییرات هم‌زمان بین درخواست‌ها را شامل نشود."}
        </p>
      )}
    </div>
    <div className="print-ledger-summary">
      <p><strong>مانده اول دوره:</strong> {formatLedgerAmount(ledgerPrintData.summary.openingBalance)}</p>
      <p><strong>مجموع بدهکاری:</strong> {formatLedgerAmount(ledgerPrintData.summary.totalDebit)}</p>
      <p><strong>مجموع بستانکاری:</strong> {formatLedgerAmount(ledgerPrintData.summary.totalCredit)}</p>
      <p><strong>اعتبار قابل استفاده مشتری:</strong> {formatLedgerAmount(ledgerPrintData.customerCredit?.availableAmount ?? "0")}</p>
      <p><strong>مانده حساب:</strong> {formatLedgerAmount(ledgerPrintData.summary.balance)}</p>
      <p>
        <strong>وضعیت:</strong>{" "}
        {BigInt(ledgerPrintData.summary.balance) > 0n
          ? "مشتری به کسب‌وکار بدهکار است"
          : BigInt(ledgerPrintData.summary.balance) < 0n
            ? "کسب‌وکار به مشتری بدهکار است"
            : "حساب تسویه است"}
      </p>
    </div>
    <table className="print-invoice-table">
      <thead>
        <tr>
          <th>ردیف</th>
          <th>تاریخ</th>
          <th>شرح و مرجع</th>
          <th>بدهکاری</th>
          <th>بستانکاری</th>
          <th>مانده</th>
        </tr>
      </thead>
      <tbody>
        {ledgerPrintData.entries.length === 0 ? (
          <tr><td colSpan={6}>در این بازه تراکنشی ثبت نشده است.</td></tr>
        ) : ledgerPrintData.entries.map((entry, index) => (
          <tr key={entry.id}>
            <td>{new Intl.NumberFormat("fa-IR").format(index + 1)}</td>
            <td>{formatInvoiceDate(entry.date)}</td>
            <td>
              {entry.title}
              {entry.reference ? ` · ${entry.reference}` : ""}
              {entry.description ? ` · ${entry.description}` : ""}
              {entry.direction === "INFO" && entry.kind?.startsWith("CUSTOMER_CREDIT")
                ? ` · مبلغ: ${formatLedgerAmount(entry.amount)}`
                : ""}
              {entry.paymentMethod
                ? ` · روش پرداخت: ${paymentMethodLabels[entry.paymentMethod] ?? entry.paymentMethod}`
                : ""}
            </td>
            <td>{entry.direction === "DEBIT" ? formatLedgerAmount(entry.amount) : "—"}</td>
            <td>{entry.direction === "CREDIT" ? formatLedgerAmount(entry.amount) : "—"}</td>
            <td>{formatLedgerAmount(entry.balance)}</td>
          </tr>
        ))}
      </tbody>
    </table>
    <p className="print-ledger-count">
      تعداد تراکنش‌ها: {new Intl.NumberFormat("fa-IR").format(ledgerPrintData.summary.transactionCount)}
    </p>
  </section>
)}
    </section>
  );
}