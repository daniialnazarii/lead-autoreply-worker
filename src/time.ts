// UK date/time helpers. All stored times are ISO UTC; these convert for display and "today".

const TZ = "Europe/London";

const partsFmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function londonParts(d: Date) {
  const p = Object.fromEntries(partsFmt.formatToParts(d).map((x) => [x.type, x.value]));
  return { y: p.year!, m: p.month!, d: p.day!, h: p.hour!, min: p.minute!, s: p.second! };
}

/** "2026-12-05T14:32:00Z" -> "05/12/2026 14:32" (day first, UK time, GMT/BST handled). */
export function formatUk(iso: string | null): string {
  if (!iso) return "";
  const p = londonParts(new Date(iso));
  return `${p.d}/${p.m}/${p.y} ${p.h}:${p.min}`;
}

/** The London calendar date, e.g. "2026-12-05". */
export function londonDate(now: Date): string {
  const p = londonParts(now);
  return `${p.y}-${p.m}-${p.d}`;
}

/** How far London is ahead of UTC at instant `d` (0 in winter, 1 h in summer). */
function londonOffsetMs(d: Date): number {
  const p = londonParts(d);
  const asUtc = Date.UTC(+p.y, +p.m - 1, +p.d, +p.h, +p.min, +p.s);
  return asUtc - Math.floor(d.getTime() / 1000) * 1000;
}

/** Midnight London on the given date, as a UTC instant. Correct on clock-change days. */
function londonMidnight(y: number, m: number, d: number): number {
  const wall = Date.UTC(y, m - 1, d);
  let t = wall - londonOffsetMs(new Date(wall));
  const off = londonOffsetMs(new Date(t));
  if (wall - off !== t) t = wall - off;
  return t;
}

/** Start (inclusive) and end (exclusive) of "today" in London, as ISO UTC strings. */
export function londonDayBounds(now: Date): { start: string; end: string } {
  const p = londonParts(now);
  const start = londonMidnight(+p.y, +p.m, +p.d);
  const next = new Date(Date.UTC(+p.y, +p.m - 1, +p.d + 1));
  const end = londonMidnight(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate());
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
}

/** e.g. "Sat 5 Dec" for the summary heading. */
export function ukDayLabel(now: Date): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: TZ, weekday: "short", day: "numeric", month: "short" }).format(now);
}
