// ---------------------------------------------------------------------------
// Utility: human-readable file size (fast arithmetic loop, avoids Math.log)
// ---------------------------------------------------------------------------
const FILE_SIZE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

export function formatFileSize(bytes: unknown): string {
  const n = Number(bytes);
  if (!n || !isFinite(n) || n <= 0) return "—";
  if (n < 1024) return `${n} B`;
  let i = 0;
  let val = n;
  while (val >= 1024 && i < 4) {
    val /= 1024;
    i++;
  }
  return `${val.toFixed(val >= 100 || i === 0 ? 0 : val >= 10 ? 1 : 2)} ${FILE_SIZE_UNITS[i]}`;
}

// ---------------------------------------------------------------------------
// Utility: cached date formatting
// Reusing Intl instances eliminates thousands of heavy ICU engine initializations.
// ---------------------------------------------------------------------------
const shortDateFormatterCache = new Map<string, Intl.DateTimeFormat>();
const fullDateFormatterCache = new Map<string, Intl.DateTimeFormat>();

export function formatShortDate(timestamp: number, locale: string): string {
  let fmt = shortDateFormatterCache.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" });
    shortDateFormatterCache.set(locale, fmt);
  }
  return fmt.format(timestamp);
}

export function formatFullDate(timestamp: number, locale: string): string {
  let fmt = fullDateFormatterCache.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale);
    fullDateFormatterCache.set(locale, fmt);
  }
  return fmt.format(timestamp);
}
