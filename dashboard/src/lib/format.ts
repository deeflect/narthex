import type { Period, Stats } from "./api";

export const count = (n: number) => n.toLocaleString("en-US");
export const percent = (n: number, digits = 0) => `${n.toFixed(digits)}%`;
export const kilobytes = (n: number) => `${(n / 1000).toFixed(1)} KB`;
export const megabytes = (n: number) => (n >= 1e6 ? `${count(Math.round(n / 1e6))} MB` : kilobytes(n));

const sign = (n: number) => (n < 0 ? "−" : "+");
const before: Record<Period, string> = {
  "24h": "on the day before",
  "7d": "on last week",
  "30d": "on the 30 days before",
};
/** "+29%" and the words that follow it. Points for shares, percent for counts. */
export function change(value: number | null, period: Period, unit: "%" | "pts" = "%") {
  if (value === null) return null;
  const size = Math.abs(value);
  return {
    amount: unit === "%" ? `${sign(value)}${Math.round(size)}%` : `${sign(value)}${size.toFixed(1)} pts`,
    against: before[period],
  };
}
export const periodTitle: Record<Period, string> = {
  "24h": "Last 24 hours",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
};

const styles = {
  clock: { weekday: "short", day: "numeric", month: "short", hour: "2-digit", hourCycle: "h23" },
  day: { day: "numeric", month: "long", year: "numeric" },
} satisfies Record<string, Intl.DateTimeFormatOptions>;
const formats = new Map<string, Intl.DateTimeFormat>();
/** Kept, because making one is slow. */
function format(style: keyof typeof styles, tz: string) {
  const key = tz + " " + style;
  let f = formats.get(key);
  if (!f) formats.set(key, (f = new Intl.DateTimeFormat("en-GB", { timeZone: tz, ...styles[style] })));
  return f;
}
/** Wall-clock parts of a moment in the owner's time zone. */
export function clock(iso: string, tz: string) {
  const parts = format("clock", tz).formatToParts(new Date(iso));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return {
    weekday: get("weekday"),
    day: get("day"),
    month: get("month"),
    hour: Number(get("hour")),
  };
}
const oclock = (hour: number) => `${String(hour % 24).padStart(2, "0")}:00`;
/** The heading of a hover card: "Mon 21, 12:00 to 16:00". */
export function span(at: ReturnType<typeof clock>, hours: number) {
  if (hours >= 24) return `${at.weekday} ${at.day} ${at.month}`;
  return `${at.weekday} ${at.day}, ${oclock(at.hour)} to ${oclock(at.hour + hours)}`;
}
export const every = (hours: number) =>
  hours === 1 ? "every hour" : hours === 24 ? "per day" : hours < 24 ? `every ${hours} hours` : `every ${hours / 24} days`;
/** "Used today", "Active 19 December", and the year when it is another one. */
export function when(iso: string, now: string, tz: string) {
  const [day, today] = [iso, now].map((at) => format("day", tz).format(new Date(at)));
  const year = today.slice(-5);
  return day === today ? "today" : day.endsWith(year) ? day.slice(0, -5) : day;
}

export interface Tip {
  title: string;
  rows: { label: string; value: string; key?: "ink" | "grey" | "outline" | "dashed" | "accent" }[];
}
/** The biggest rows, then one row for the rest. One leftover is shown, not counted. */
export function fold<T extends { n: number }>(rows: T[], keep: number) {
  if (rows.length <= keep + 1) return { top: rows, more: null };
  const rest = rows.slice(keep);
  return {
    top: rows.slice(0, keep),
    more: { count: rest.length, n: rest.reduce((sum, r) => sum + r.n, 0) },
  };
}
/** Visits by agent or by site, most first. */
export function totals(flow: Stats["flow"], by: "agent" | "host") {
  const sums = new Map<string, number>();
  for (const row of flow) sums.set(row[by], (sums.get(row[by]) ?? 0) + row.n);
  return [...sums].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n);
}
/** A round axis with at most five steps. */
export function axis(max: number) {
  const base = 10 ** Math.floor(Math.log10(Math.max(max, 1)));
  const step = [0.1, 0.2, 0.25, 0.5, 1, 2].map((m) => m * base).find((s) => s >= 1 && max / s <= 5) ?? 1;
  const top = step * Math.max(1, Math.ceil(max / step));
  return { top, ticks: Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step) };
}
