import { env } from "@/server/config";

/** True when `tz` is a valid IANA time-zone id. */
export function isValidTimezone(tz: unknown): tz is string {
  if (typeof tz !== "string" || !tz || tz.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The server's own zone (container TZ env, usually UTC). */
export function serverTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/**
 * Picks the timezone to reason in: request (browser) → settings → env TZ → server zone.
 * Invalid candidates are skipped silently.
 */
export function resolveTimezone(...candidates: Array<string | null | undefined>): string {
  for (const c of [...candidates, env().APP_TIMEZONE]) if (c && isValidTimezone(c)) return c;
  return serverTimezone();
}

export interface ZonedParts {
  timezone: string;
  /** YYYY-MM-DD in `timezone`. */
  date: string;
  /** HH:mm (24h) in `timezone`. */
  time: string;
  weekday: string;
  year: number;
  month: number;
  day: number;
  /** Offset like "+00:00". */
  offset: string;
}

export function zonedParts(now: Date, timezone: string): ZonedParts {
  const tz = isValidTimezone(timezone) ? timezone : "UTC";
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "long", timeZoneName: "longOffset" });
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
  const rawOffset = (p.timeZoneName ?? "GMT").replace("GMT", "");
  return {
    timezone: tz,
    date: `${p.year}-${p.month}-${p.day}`,
    time: `${p.hour === "24" ? "00" : p.hour}:${p.minute}`,
    weekday: p.weekday,
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    offset: rawOffset || "+00:00",
  };
}

/** Today's calendar date (YYYY-MM-DD) in `timezone`. */
export function todayIn(timezone: string, now: Date = new Date()): string {
  return zonedParts(now, timezone).date;
}

/** "Today is Thursday 2026-10-01, 00:00 (UTC, UTC+00:00)." — for prompts. */
export function describeNow(timezone: string, now: Date = new Date()): string {
  const z = zonedParts(now, timezone);
  return `${z.weekday} ${z.date}, ${z.time} (${z.timezone}, UTC${z.offset})`;
}
