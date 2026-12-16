"use client";

import { formatInvoiceDate } from "@/lib/invoice-dates";
import {
  getPrintEmptyRowCount,
  rialAmountToPersianTomanWords,
} from "@/lib/invoice-presentation";
import { formatMoney } from "@/lib/currency";

export type ReturnPrintItem = {
  id: string;
  productName: string;
  productSku: string | null;
  quantity: string;
  amount: string;
  unitPrice: string | null;
  productUnit?: string;
};

export type ReturnPrintData = {
  type: "SALE" | "PURCHASE";
  invoiceId: string;
  returnNumber: string;
  invoiceNumber: string;
  createdAt: string;
  invoiceDate?: string;
  total: string;
  description?: string | null;
  contactName: string;
  contactPhone?: string | null;
  contactAddress?: string | null;
  items: ReturnPrintItem[];
};

const moneyFormat = new Intl.NumberFormat("fa-IR");
const quantityFormat = new Intl.NumberFormat("fa-IR", {
  maximumFractionDigits: 0,
});

type CurrencyUnit = "RIAL" | "TOMAN";

function parseAmount(value: string | null | undefined): bigint | null {
  if (value === null || value === undefined || value.trim() === "") return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

function formatAmount(value: string | null | undefined, unit: CurrencyUnit) {
  const amount = parseAmount(value);
  return amount === null ? "نامشخص" : formatMoney(amount, unit);
}

function formatQuantity(value: string | null | undefined) {
  const number = Number(value);
  return value !== null && value !== undefined && Number.isFinite(number)
    ? quantityFormat.format(number)
    : "—";
}

export default function ReturnPrintView({
  returnData,
  currencyUnit = "TOMAN",
}: {
  returnData: ReturnPrintData;
  currencyUnit?: CurrencyUnit;
}) {
  const items = Array.isArray(returnData.items) ? returnData.items : [];
  const emptyRowCount = getPrintEmptyRowCount(items.length);
  const totalAmount = parseAmount(returnData.total);

  return (
    <section className="print-only print-invoice-root" dir="rtl">
      <h1 className="print-invoice-title">
        رسید مرجوعی {returnData.type === "SALE" ? "فروش" : "خرید"}
      </h1>
      <header className="print-invoice-header">
        <div className="print-invoice-header-column print-invoice-seller">
          <p>طرف حساب: {returnData.contactName || "-"}</p>
          <p>شماره تماس: {returnData.contactPhone || "-"}</p>
          <p>آدرس: {returnData.contactAddress || "-"}</p>
        </div>
        <div className="print-invoice-header-column print-invoice-brand">
          {returnData.description && <p>توضیحات مرجوعی: {returnData.description}</p>}
        </div>
        <div className="print-invoice-header-column print-invoice-meta">
          <p>شماره رسید مرجوعی: {returnData.returnNumber}</p>
          <p>شماره فاکتور اصلی: {returnData.invoiceNumber}</p>
          <p>تاریخ مرجوعی: {formatInvoiceDate(returnData.createdAt)}</p>
          {returnData.invoiceDate && (
            <p>تاریخ فاکتور اصلی: {formatInvoiceDate(returnData.invoiceDate)}</p>
          )}
        </div>
      </header>
      <table className="print-invoice-table">
        <caption>
          تعداد اقلام: {moneyFormat.format(items.length)} قلم
        </caption>
        <thead>
          <tr>
            <th>ردیف</th>
            <th>نام کالا</th>
            <th>کد کالا</th>
            <th>تعداد</th>
            <th>قیمت واحد</th>
            <th>مبلغ</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item, index) => (
            <tr key={item.id}>
              <td>{moneyFormat.format(index + 1)}</td>
              <td>{item.productName}</td>
              <td>{item.productSku ?? "—"}</td>
              <td>
                {formatQuantity(item.quantity)} {item.productUnit ?? ""}
              </td>
              <td>{formatAmount(item.unitPrice, currencyUnit)}</td>
              <td>{formatAmount(item.amount, currencyUnit)}</td>
            </tr>
          ))}
          {Array.from({ length: emptyRowCount }, (_, index) => (
            <tr key={`return-empty-${index}`} className="print-invoice-empty-row">
              <td></td>
              <td></td>
              <td></td>
              <td></td>
              <td></td>
              <td></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="print-invoice-bottom">
        <div className="print-invoice-totals">
          <strong>جمع مرجوعی: {formatAmount(returnData.total, currencyUnit)}</strong>
          <p className="print-invoice-total-words">
            به حروف:{" "}
            {totalAmount === null
              ? "نامشخص"
              : rialAmountToPersianTomanWords(totalAmount)}
          </p>
        </div>
        <footer className="print-invoice-footer">
          <div className="print-invoice-signatures">
            <span>امضای طرف حساب</span>
            <span>امضای کسب‌وکار</span>
          </div>
          <p className="print-invoice-thanks">ممنون از خرید شما</p>
        </footer>
      </div>
    </section>
  );
}
