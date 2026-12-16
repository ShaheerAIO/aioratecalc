// Microsoft Graph calendar access for the onboarding (OB) call booker
// (2026-12-15). App-only (client credentials), with the APPLICATION permission
// Calendars.ReadWrite on the `AIO Document Send` registration: the same
// MAIL_GRAPH_* tenant/client/secret transactional email uses (adapters/email.ts).
// Moved there from `EasyOB Staff Sign-In` on 2026-12-16 (product owner), so
// the staff sign-in secret no longer carries tenant-wide calendar access.
//
// The event is created on the AIO BUDDY's calendar, so the buddy is the
// organizer; Graph sends the invites to the attendees itself. Nothing here
// sends mail any other way.
//
// Application Calendars.ReadWrite is tenant-wide unless an Exchange
// ApplicationAccessPolicy / RBAC-for-Applications scope fences it. See
// docs/claude/ob-call.md.

const GRAPH = "https://graph.microsoft.com/v1.0";

function config() {
  const tenant = process.env.MAIL_GRAPH_TENANT_ID;
  const client = process.env.MAIL_GRAPH_CLIENT_ID;
  const secret = process.env.MAIL_GRAPH_CLIENT_SECRET;
  if (!tenant || !client || !secret) {
    throw new Error("Calendar access isn't configured (MAIL_GRAPH_TENANT_ID, _CLIENT_ID and _CLIENT_SECRET are needed).");
  }
  return { tenant, client, secret };
}

// Same caching rationale as graphToken() in adapters/email.ts.
let cachedToken: { value: string; expiresAtMs: number } | null = null;

async function token(): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.expiresAtMs - 60_000) return cachedToken.value;
  const { tenant, client, secret } = config();
  const res = await fetch(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: client,
      client_secret: secret,
      scope: "https://graph.microsoft.com/.default",
      grant_type: "client_credentials",
    }),
  });
  if (!res.ok) throw new Error(`Graph token request failed (${res.status}): ${await res.text()}`);
  const data = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = { value: data.access_token, expiresAtMs: Date.now() + data.expires_in * 1000 };
  return data.access_token;
}

async function graph(path: string, init: RequestInit & { prefer?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${await token()}`,
    "Content-Type": "application/json",
  };
  if (init.prefer) headers.Prefer = init.prefer;
  return fetch(`${GRAPH}${path}`, { ...init, headers });
}

async function graphErr(prefix: string, res: Response): Promise<Error> {
  return new Error(`${prefix} (${res.status}): ${(await res.text()).slice(0, 500)}`);
}

const user = (email: string) => `/users/${encodeURIComponent(email)}`;

// Graph's dateTimeTimeZone without a zone suffix: "2026-12-16T14:00:00".
const utcStamp = (iso: string) => new Date(iso).toISOString().slice(0, 19);
const fromUtcStamp = (s: string) => Date.parse(/[zZ]|[+-]\d\d:\d\d$/.test(s) ? s : `${s}Z`);

/** Statuses that make a slot unavailable. "free" and "workingElsewhere" don't. */
const BLOCKING = new Set(["busy", "oof", "tentative"]);

/** The mailbox's busy intervals (epoch ms) between two instants. */
export async function getBusyIntervals(email: string, fromIso: string, toIso: string): Promise<Array<{ start: number; end: number }>> {
  const res = await graph(`${user(email)}/calendar/getSchedule`, {
    method: "POST",
    prefer: 'outlook.timezone="UTC"',
    body: JSON.stringify({
      schedules: [email],
      startTime: { dateTime: utcStamp(fromIso), timeZone: "UTC" },
      endTime: { dateTime: utcStamp(toIso), timeZone: "UTC" },
      availabilityViewInterval: 30,
    }),
  });
  if (!res.ok) throw await graphErr(`Couldn't read ${email}'s calendar`, res);
  const data = (await res.json()) as {
    value?: Array<{
      error?: { message?: string };
      scheduleItems?: Array<{ status: string; start: { dateTime: string }; end: { dateTime: string } }>;
    }>;
  };
  const schedule = data.value?.[0];
  if (!schedule) throw new Error(`Graph returned no schedule for ${email}`);
  // A per-schedule error (e.g. the mailbox doesn't exist) comes back as 200.
  if (schedule.error) throw new Error(`Couldn't read ${email}'s calendar: ${schedule.error.message ?? "unknown error"}`);
  return (schedule.scheduleItems ?? [])
    .filter(i => BLOCKING.has(i.status))
    .map(i => ({ start: fromUtcStamp(i.start.dateTime), end: fromUtcStamp(i.end.dateTime) }));
}

export type CalendarEvent = { eventId: string; iCalUId: string | null; joinUrl: string | null };

type EventResponse = { id: string; iCalUId?: string | null; onlineMeeting?: { joinUrl?: string | null } | null };
const toEvent = (e: EventResponse): CalendarEvent => ({
  eventId: e.id,
  iCalUId: e.iCalUId ?? null,
  joinUrl: e.onlineMeeting?.joinUrl ?? null,
});

/**
 * Creates the event on the organizer's calendar with a Teams link; Graph
 * sends the invites. `transactionId` makes a retry of the same booking return
 * the existing event instead of creating a second one.
 */
export async function createCalendarEvent(organizerEmail: string, input: {
  subject: string;
  bodyHtml: string;
  startIso: string;
  endIso: string;
  attendees: string[];
  transactionId: string;
}): Promise<CalendarEvent> {
  const res = await graph(`${user(organizerEmail)}/events`, {
    method: "POST",
    body: JSON.stringify({
      subject: input.subject,
      body: { contentType: "HTML", content: input.bodyHtml },
      start: { dateTime: utcStamp(input.startIso), timeZone: "UTC" },
      end: { dateTime: utcStamp(input.endIso), timeZone: "UTC" },
      attendees: input.attendees.map(address => ({ emailAddress: { address }, type: "required" })),
      isOnlineMeeting: true,
      onlineMeetingProvider: "teamsForBusiness",
      allowNewTimeProposals: false,
      transactionId: input.transactionId,
    }),
  });
  if (!res.ok) throw await graphErr("Couldn't create the calendar invite", res);
  return toEvent((await res.json()) as EventResponse);
}

/** Moves the event; Graph sends the update to every attendee. */
export async function rescheduleCalendarEvent(organizerEmail: string, eventId: string, startIso: string, endIso: string): Promise<CalendarEvent> {
  const res = await graph(`${user(organizerEmail)}/events/${encodeURIComponent(eventId)}`, {
    method: "PATCH",
    body: JSON.stringify({
      start: { dateTime: utcStamp(startIso), timeZone: "UTC" },
      end: { dateTime: utcStamp(endIso), timeZone: "UTC" },
    }),
  });
  if (!res.ok) throw await graphErr("Couldn't move the calendar invite", res);
  return toEvent((await res.json()) as EventResponse);
}

/** Cancels the event; Graph sends the cancellation. A 404 (already gone) counts as done. */
export async function cancelCalendarEvent(organizerEmail: string, eventId: string, comment: string): Promise<void> {
  const res = await graph(`${user(organizerEmail)}/events/${encodeURIComponent(eventId)}/cancel`, {
    method: "POST",
    body: JSON.stringify({ comment }),
  });
  if (res.status === 404) return;
  if (!res.ok) throw await graphErr("Couldn't cancel the calendar invite", res);
}
