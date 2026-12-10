import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { ChefHat } from "lucide-react";
import { ORDER_STATUS_LABELS } from "@/lib/chopmboa";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

export function KpiCard({
  label,
  value,
  sub,
  icon: Icon,
}: {
  label: string;
  value: string;
  sub?: string;
  icon: React.ComponentType<{ className?: string }>;
}) {
  return (
    <Card className="border-border/70 shadow-none">
      <CardContent className="pt-6">
        <div className="flex items-start justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {label}
              </p>
            <p className="mt-2 text-2xl font-extrabold tracking-tight">{value}</p>
            {sub && <p className="mt-1 text-xs text-muted-foreground">{sub}</p>}
          </div>
          <div className="rounded-xl bg-primary-muted p-2.5 text-primary">
            <Icon className="size-5" />
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

export function EmptyState({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-muted/30 px-6 py-12 text-center">
      <ChefHat className="size-8 text-muted-foreground/50" />
      <p className="mt-3 text-sm font-semibold">{title}</p>
      <p className="mt-1 max-w-sm text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}

export function RevenueBars({
  data,
}: {
  data: { day: string; totalFcfa: number }[];
}) {
  return (
    <div className="h-56 w-full sm:h-64">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 12, right: 12, left: 0, bottom: 0 }}>
          <defs>
            <linearGradient id="ownerRevenueFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#f97316" stopOpacity={0.28} />
              <stop offset="95%" stopColor="#f97316" stopOpacity={0.015} />
            </linearGradient>
          </defs>
          <CartesianGrid stroke="hsl(var(--border))" strokeDasharray="4 5" vertical={false} opacity={0.65} />
          <XAxis
            dataKey="day"
            axisLine={false}
            tickLine={false}
            tick={{ fontSize: 11, fill: "hsl(var(--muted-foreground))" }}
            interval={data.length > 10 ? Math.ceil(data.length / 8) - 1 : 0}
            tickMargin={10}
          />
          <YAxis
            axisLine={false}
            tickLine={false}
            width={64}
            tick={{ fontSize: 10, fill: "hsl(var(--muted-foreground))" }}
            tickFormatter={(value: number) => value >= 1_000_000 ? `${(value / 1_000_000).toLocaleString("fr-FR", { maximumFractionDigits: 1 })} M` : value >= 1_000 ? `${Math.round(value / 1_000)} k` : String(value)}
          />
          <Tooltip
            cursor={{ stroke: "hsl(var(--muted-foreground))", strokeDasharray: "4 4", opacity: 0.35 }}
            contentStyle={{ background: "hsl(var(--popover))", border: "1px solid hsl(var(--border))", borderRadius: 12, boxShadow: "0 8px 24px rgb(0 0 0 / 0.08)" }}
            labelStyle={{ color: "hsl(var(--foreground))", fontWeight: 600, marginBottom: 4 }}
            itemStyle={{ color: "hsl(var(--foreground))", fontSize: 12 }}
            formatter={(value) => [`${Number(value ?? 0).toLocaleString("fr-FR")} FCFA`, "Chiffre d’affaires"]}
            labelFormatter={(label) => `Le ${label}`}
          />
          <Area
            type="monotone"
            dataKey="totalFcfa"
            name="Chiffre d’affaires"
            stroke="#f97316"
            strokeWidth={3}
            fill="url(#ownerRevenueFill)"
            activeDot={{ r: 5, fill: "#f97316", stroke: "hsl(var(--card))", strokeWidth: 3 }}
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

const STATUS_STYLES: Record<string, string> = {
  pending: "bg-amber-100 text-amber-800 border-amber-200",
  confirmed: "bg-blue-100 text-blue-800 border-blue-200",
  in_kitchen: "bg-orange-100 text-orange-800 border-orange-200",
  ready: "bg-emerald-100 text-emerald-800 border-emerald-200",
  served: "bg-slate-100 text-slate-700 border-slate-200",
  delivered: "bg-emerald-100 text-emerald-800 border-emerald-200",
  cancelled: "bg-red-100 text-red-800 border-red-200",
};

export function StatusBadge({ status }: { status: string }) {
  return (
    <Badge variant="outline" className={STATUS_STYLES[status] ?? ""}>
      {ORDER_STATUS_LABELS[status] ?? status}
    </Badge>
  );
}
