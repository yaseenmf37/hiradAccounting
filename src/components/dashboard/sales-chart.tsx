"use client";

import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { getCurrencyLabel } from "@/lib/currency";

type Props = {
  data: { month: string; sales: number }[];
  currencyUnit: "RIAL" | "TOMAN";
};

function toDisplayNumber(amount: number, unit: Props["currencyUnit"]): number {
  const value = BigInt(Math.round(amount));
  if (unit === "RIAL") return Number(value);
  const absolute = value < 0n ? -value : value;
  const rounded = (absolute + 5n) / 10n;
  return Number(value < 0n ? -rounded : rounded);
}

export default function SalesChart({ data, currencyUnit }: Props) {
  const currencyLabel = getCurrencyLabel(currencyUnit);

  const displayData = data.map((item) => ({
    month: item.month,
    sales: toDisplayNumber(item.sales, currencyUnit),
  }));

  return (
    <ResponsiveContainer width="100%" height="100%">
      <AreaChart data={displayData}>
        <defs>
          <linearGradient
            id="salesGradient"
            x1="0"
            y1="0"
            x2="0"
            y2="1"
          >
            <stop offset="0%" stopColor="#22c55e" stopOpacity={0.25} />
            <stop offset="95%" stopColor="#22c55e" stopOpacity={0} />
          </linearGradient>
        </defs>

        <CartesianGrid
          stroke="#26323d"
          strokeDasharray="4 4"
          vertical={false}
        />

        <XAxis
          dataKey="month"
          stroke="#64748b"
          tick={{ fontSize: 10 }}
          axisLine={false}
          tickLine={false}
        />

        <YAxis
          stroke="#64748b"
          tick={{ fontSize: 10 }}
          axisLine={false}
          tickLine={false}
          tickFormatter={(value) =>
            new Intl.NumberFormat("fa-IR", {
              notation: "compact",
              maximumFractionDigits: 0,
            }).format(value)
          }
        />

        <Tooltip
          contentStyle={{
            background: "#18222d",
            border: "1px solid #344454",
            borderRadius: 12,
            color: "#fff",
            fontSize: 12,
          }}
          formatter={(value) => [`${new Intl.NumberFormat("fa-IR").format(Number(value ?? 0))} ${currencyLabel}`, "فروش"]}
        />

        <Area
          type="monotone"
          dataKey="sales"
          stroke="#22c55e"
          strokeWidth={2.5}
          fill="url(#salesGradient)"
        />
      </AreaChart>
    </ResponsiveContainer>
  );
}
