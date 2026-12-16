// The onboarding (OB) call booker, pure half: the slot rules, slot generation
// against the buddy's busy times, who is invited, and what the invite says.
// No I/O, no "use server", safe in the browser. See docs/claude/ob-call.md.

/**
 * Admin-only for now (product owner, 2026-12-16): reps and customers neither
 * see nor can use the booker while the Exchange calendar fence is open (see
 * docs/claude/ob-call.md). Gates the actions (actions/obCall.ts), the
 * dashboard panel and the customer page. The customer's module row has its
 * own switch, SHOW_OB_CALL_MODULE in onboardingModules.ts. Set false (and
 * that true) to open it to reps and customers.
 */
export const OB_CALL_ADMIN_ONLY: boolean = true;

export const OB_CALL_POLICY = {
  durationMin: 60,
  timeZone: "America/New_York",
  /** ET wall-clock hours a call may START in: 9:00 … 16:00, so the last one ends at 17:00. */
  firstStartHour: 9,
  lastEndHour: 17,
  /** Mon–Fri (Date#getUTCDay numbering on the ET calendar date). */
  weekdays: [1, 2, 3, 4, 5],
  /**
   * The earliest bookable day is this many calendar days after today (ET), so
   * tomorrow is never offered and every slot is more than 24 hours out. A
   * Thursday or Friday booking lands on Monday at the earliest.
   */
  leadDays: 2,
  /** No slot later than this many calendar days after today (ET). */
  horizonDays: 21,
} as const;

export type ObCallPolicy = typeof OB_CALL_POLICY;
export type Interval = { start: number; end: number }; // epoch ms
export type Slot = { startIso: string; endIso: string };

/** The fixed address that is copied on every OB call. Overridable for testing. */
export function growthEmail(): string {
  return (process.env.OB_CALL_GROWTH_EMAIL || "growth@aioapp.com").trim().toLowerCase();
}

// ── Time zone arithmetic ───────────────────────────────────────────────────

/** Offset of `timeZone` from UTC at `epochMs`, in ms (ET in winter: -5h). */
function tzOffsetMs(epochMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(epochMs));
  const n = (t: string) => Number(parts.find(p => p.type === t)?.value);
  const asUtc = Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second"));
  return asUtc - Math.floor(epochMs / 1000) * 1000;
}

/** A wall-clock time in `timeZone` → epoch ms. Correct across DST changes. */
export function zonedTimeToUtc(y: number, m: number, d: number, h: number, min: number, timeZone: string): number {
  const guess = Date.UTC(y, m - 1, d, h, min);
  const first = guess - tzOffsetMs(guess, timeZone);
  // Re-check at the result: the offset can differ across a DST boundary.
  return guess - tzOffsetMs(first, timeZone);
}

/** The calendar date in `timeZone` at `epochMs`, as a UTC-midnight Date (for day arithmetic). */
function zonedDate(epochMs: number, timeZone: string): Date {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(epochMs));
  const n = (t: string) => Number(parts.find(p => p.type === t)?.value);
  return new Date(Date.UTC(n("year"), n("month") - 1, n("day")));
}

const addDays = (d: Date, days: number) => new Date(d.getTime() + days * 86_400_000);

// ── Slots ──────────────────────────────────────────────────────────────────

/**
 * Every bookable slot from the first allowed day through the horizon, minus
 * any that overlap `busy`. Nothing today or tomorrow (ET), whatever the time
 * today; the first slot is on the first weekday from `leadDays` out.
 */
export function generateSlots(busy: Interval[], now: Date = new Date(), policy: ObCallPolicy = OB_CALL_POLICY): Slot[] {
  const tz = policy.timeZone;
  const today = zonedDate(now.getTime(), tz);
  const isWorkday = (d: Date) => (policy.weekdays as readonly number[]).includes(d.getUTCDay());

  const first = addDays(today, policy.leadDays);
  const last = addDays(today, policy.horizonDays);
  const durMs = policy.durationMin * 60_000;

  const slots: Slot[] = [];
  for (let day = first; day <= last; day = addDays(day, 1)) {
    if (!isWorkday(day)) continue;
    const [y, m, d] = [day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate()];
    for (let mins = policy.firstStartHour * 60; mins + policy.durationMin <= policy.lastEndHour * 60; mins += policy.durationMin) {
      const start = zonedTimeToUtc(y, m, d, Math.floor(mins / 60), mins % 60, tz);
      const end = start + durMs;
      if (start <= now.getTime()) continue;
      if (busy.some(b => b.start < end && b.end > start)) continue;
      slots.push({ startIso: new Date(start).toISOString(), endIso: new Date(end).toISOString() });
    }
  }
  return slots;
}

/** Whether `startIso` is exactly one of the slots the policy would offer (ignoring busy times). */
export function isOfferableStart(startIso: string, now: Date = new Date(), policy: ObCallPolicy = OB_CALL_POLICY): boolean {
  return generateSlots([], now, policy).some(s => s.startIso === startIso);
}

// ── Invite content ─────────────────────────────────────────────────────────

export function normalizeEmail(v: string | null | undefined): string | null {
  const e = (v ?? "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

/**
 * Everyone invited besides the buddy (who organizes, so is on the event
 * already): growth@, the rep and the customer. Deduped, blanks dropped.
 * `repEmail` must already be the VERIFIED rep address (resolveSender), so a
 * seeded dev row never lands on a merchant's invite.
 */
export function obCallAttendees(input: {
  growth: string;
  repEmail: string | null;
  customerEmail: string | null;
  buddyEmail: string;
}): string[] {
  const buddy = normalizeEmail(input.buddyEmail);
  const out: string[] = [];
  for (const raw of [input.growth, input.repEmail, input.customerEmail]) {
    const e = normalizeEmail(raw);
    if (e && e !== buddy && !out.includes(e)) out.push(e);
  }
  return out;
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export function obCallSubject(merchantName: string): string {
  const name = merchantName.trim();
  return name ? `AIO Onboarding Call: ${name}` : "AIO Onboarding Call";
}

/** The invite body (HTML). Also the HubSpot meeting body. Every value escaped. */
export function obCallBodyHtml(input: {
  merchantName: string;
  buddyName: string | null;
  repName: string | null;
  customerName: string | null;
}): string {
  const line = (label: string, v: string | null) => (v?.trim() ? `<p><strong>${label}:</strong> ${esc(v.trim())}</p>` : "");
  return [
    `<p>Welcome to AIO! This is your onboarding call, where we set up your account and walk you through your system.</p>`,
    line("Business", input.merchantName),
    line("Customer", input.customerName),
    line("AIO buddy", input.buddyName),
    line("Sales rep", input.repName),
    `<p>The Microsoft Teams link is in this invite. If this time no longer works, reply to let us know.</p>`,
  ].join("");
}
