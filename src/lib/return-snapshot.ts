export type ReturnItemSnapshotSource = {
  productName: string | null;
  productSku: string | null;
  unitPrice: bigint | null;
  quantity: string;
  amount: bigint;
  product: { name: string; sku: string | null; unit: string } | null;
};

function quantityToThousandths(quantity: string): bigint {
  const [sign, rest] = quantity.startsWith("-")
    ? ["-", quantity.slice(1)]
    : ["", quantity];
  const [whole = "0", fraction = ""] = rest.split(".");
  const units = BigInt(whole || "0") * 1000n + BigInt(fraction.padEnd(3, "0").slice(0, 3) || "0");
  return sign === "-" ? -units : units;
}

export function resolveReturnItemSnapshot(item: ReturnItemSnapshotSource) {
  const quantityUnits = quantityToThousandths(item.quantity);
  const derivedUnitPrice =
    item.unitPrice ??
    (quantityUnits > 0n
      ? (item.amount * 1000n + quantityUnits / 2n) / quantityUnits
      : null);

  return {
    productName: item.productName ?? item.product?.name ?? "—",
    productSku: item.productSku ?? item.product?.sku ?? null,
    unitPrice: derivedUnitPrice?.toString() ?? null,
    productUnit: item.product?.unit ?? "",
  };
}
