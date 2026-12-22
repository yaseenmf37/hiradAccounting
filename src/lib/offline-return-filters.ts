export function filterOfflineReturnsByDate<T extends { createdAt: string }>(
  returns: readonly T[],
  fromDay: string | null,
  toDay: string | null,
) {
  return returns.filter((entry) => {
    const timestamp = Date.parse(entry.createdAt);
    if (!Number.isFinite(timestamp)) {
      throw new Error("تاریخ ثبت مرجوعی ذخیره‌شده معتبر نیست.");
    }
    const day = new Date(timestamp).toISOString().slice(0, 10);
    return (!fromDay || day >= fromDay) && (!toDay || day <= toDay);
  });
}
