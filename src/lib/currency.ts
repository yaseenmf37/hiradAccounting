
import type { CurrencyUnit } from "@prisma/client";

const RIAL_PER_TOMAN = 10;
export const MAX_CURRENCY_RIAL = 9_223_372_036_854_775_807n;

const persianNumberFormat = new Intl.NumberFormat("fa-IR");

/**
 * تبدیل مبلغ ورودی به واحد پایه دیتابیس (ریال)
 */
export function toRial(
  amount: bigint,
  unit: CurrencyUnit
): bigint {
  return unit === "TOMAN"
    ? amount * BigInt(RIAL_PER_TOMAN)
    : amount;
}

export function currencyInputToRial(
  amount: string,
  unit: CurrencyUnit
): bigint {
  if (unit === "RIAL") {
    if (!/^\d{1,18}$/.test(amount)) {
      throw new Error("INVALID_CURRENCY_AMOUNT");
    }

    return BigInt(amount);
  }

  if (!/^\d{1,18}(\.\d)?$/.test(amount)) {
    throw new Error("INVALID_CURRENCY_AMOUNT");
  }

  const [whole, fraction = "0"] = amount.split(".");
  const converted = BigInt(whole) * BigInt(RIAL_PER_TOMAN) + BigInt(fraction);
  if (converted > MAX_CURRENCY_RIAL) {
    throw new Error("INVALID_CURRENCY_AMOUNT");
  }

  return converted;
}

/**
 * تبدیل مبلغ ریالی به واحد نمایشی کسب‌وکار (BigInt)
 */
export function fromRial(
  amount: bigint,
  unit: CurrencyUnit
): bigint {
  return unit === "TOMAN"
    ? amount / BigInt(RIAL_PER_TOMAN)
    : amount;
}

/**
 * تبدیل مبلغ ریالی به واحد نمایشی کسب‌وکار با حفظ اعشار (string)
 * برای TOMAN: بخش اعشار (۱ رقم) حفظ می‌شود، صفرهای انتهایی حذف می‌شوند
 * برای RIAL: بدون تغییر
 */
export function fromRialWithFraction(
  amount: bigint,
  unit: CurrencyUnit
): { whole: bigint; fraction: bigint; isNegative: boolean } {
  const isNegative = amount < 0n;
  const absolute = isNegative ? -amount : amount;

  if (unit === "RIAL") {
    return { whole: absolute, fraction: 0n, isNegative };
  }

  const whole = absolute / 10n;
  const fraction = absolute % 10n;
  return { whole, fraction, isNegative };
}

/**
 * فرمت مبلغ برای نمایش در رابط کاربری
 * اعشار تومان (۱ رقم) حفظ می‌شوند، صفرهای پایان حذف می‌شوند
 */
export function formatCurrency(
  amountInRial: bigint,
  unit: CurrencyUnit
): string {
  const { whole, fraction, isNegative } = fromRialWithFraction(amountInRial, unit);
  const sign = isNegative ? "−" : "";
  const formattedWhole = persianNumberFormat.format(whole);

  if (unit === "RIAL") {
    return `${sign}${formattedWhole}`;
  }

  const fractionalPart = fraction !== 0n ? `٫${fraction}` : "";
  return `${sign}${formattedWhole}${fractionalPart}`;
}

/**
 * عنوان واحد پول
 */
export function getCurrencyLabel(unit: CurrencyUnit): string {
  return unit === "TOMAN" ? "تومان" : "ریال";
}

/**
 * نمایش مبلغ همراه با واحد پول
 */
export function formatMoney(
  amountInRial: bigint,
  unit: CurrencyUnit
): string {
  return `${formatCurrency(amountInRial, unit)} ${getCurrencyLabel(unit)}`;
}

/**
 * تبدیل مبلغ تومان (string) به ریال (bigint)
 * ورودی: "10000000.1" -> خروجی: 100000001n
 */
export function tomanStringToRial(tomanStr: string): bigint {
  if (!/^\d{1,18}(\.\d)?$/.test(tomanStr)) {
    throw new Error("INVALID_TOMAN_AMOUNT");
  }
  const [whole, fraction = "0"] = tomanStr.split(".");
  return BigInt(whole) * 10n + BigInt(fraction);
}
