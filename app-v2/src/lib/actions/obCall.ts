"use server";

// The onboarding (OB) call booker (2026-12-15). Either the rep (or an admin)
// or the customer picks a slot from the AIO buddy's free time; EasyOB then:
//   1. re-checks that hour is still free on the buddy's calendar,
//   2. creates the Outlook event on the BUDDY's calendar through Graph, which
//      invites growth@, the rep and the customer (with a Teams link),
//   3. logs a scheduled "Onboarding Call" meeting on the HubSpot deal,
//   4. stores the booking (one column-only write).
// A HubSpot failure at step 3 does NOT undo the booking — the invites are
// already out — it is stored as `hubspotError` and staff can retry it.
// See docs/claude/ob-call.md.
//
// Who may call: staff through getEffectiveRole + getApplication (a rep sees
// only their own rows), a customer through getCustomerSession +
// getApplicationForCustomer, and only once the quote is accepted. Cancel and
// the HubSpot retry are staff-only. Every action answers { ok: false, error }
// rather than throwing (Next masks thrown messages in production).

import { createHash } from "node:crypto";
import { getEffectiveRole } from "@/lib/auth/getEffectiveRole";
import { getCustomerSession } from "@/lib/auth/getCustomerSession";
import { postgresStorage } from "@/lib/storage/postgresAdapter";
import type { ObCallWriter } from "@/lib/storage/storageInterface";
import { resolveSender } from "@/lib/billing/publishBillingQuote";
import {
  createDealMeeting, findContactIdByEmail, getDealAioBuddyOwnerId, getOwnerById, tenantCompanyId, updateMeeting,
} from "@/lib/adapters/hubspot";
import {
  cancelCalendarEvent, createCalendarEvent, getBusyIntervals, rescheduleCalendarEvent,
} from "@/lib/adapters/graphCalendar";
import {
  generateSlots, growthEmail, isOfferableStart, normalizeEmail, obCallAttendees, obCallBodyHtml, obCallSubject,
  OB_CALL_ADMIN_ONLY, OB_CALL_POLICY, type Slot,
} from "@/lib/obCall";
import type { MerchantApplication, ObCall } from "@/types/merchant";

export type ObCallSlotsResult =
  | { ok: true; slots: Slot[]; buddyName: string; timeZone: string }
  | { ok: false; error: string };
export type ObCallResult = { ok: true; obCall: ObCall; warning?: string } | { ok: false; error: string };

type Caller = { app: MerchantApplication; writer: ObCallWriter; userId: string; kind: "staff" | "customer" };
type Fail = { ok: false; error: string };

async function loadCaller(applicationId: string, opts: { staffOnly?: boolean } = {}): Promise<Caller | Fail> {
  const effective = await getEffectiveRole();
  if (OB_CALL_ADMIN_ONLY && effective?.role !== "admin") {
    return { ok: false, error: "Onboarding call booking is admin-only for now." };
  }
  if (effective) {
    const scope = { userId: effective.userId, role: effective.role === "admin" ? "admin" as const : "rep" as const };
    const app = await postgresStorage.getApplication(scope, applicationId);
    if (!app) return { ok: false, error: "Application not found" };
    return { app, writer: { kind: "staff", scope }, userId: effective.userId, kind: "staff" };
  }
  if (opts.staffOnly) return { ok: false, error: "Not authenticated" };
  const customer = await getCustomerSession();
  if (!customer) return { ok: false, error: "Not authenticated" };
  const app = await postgresStorage.getApplicationForCustomer(customer.userId, applicationId);
  if (!app) return { ok: false, error: "Application not found" };
  if (!app.quoteAcceptedAt) {
    return { ok: false, error: "You can book your onboarding call once your quote is signed and your billing details are in." };
  }
  return { app, writer: { kind: "customer", userId: customer.userId }, userId: customer.userId, kind: "customer" };
}

const isFail = (x: unknown): x is Fail => typeof x === "object" && x !== null && (x as Fail).ok === false;

function merchantName(app: MerchantApplication): string {
  return app.business?.dba || app.business?.legalName || app.analysis?.merchantName || "";
}

const personName = (first?: string | null, last?: string | null) =>
  [first, last].filter(Boolean).join(" ").trim() || null;

type Buddy = { ownerId: string; email: string; name: string | null };

/** The deal's AIO buddy, resolved to a mailbox. */
async function resolveBuddy(app: MerchantApplication, forCustomer: boolean): Promise<Buddy | Fail> {
  const dealId = app.hubspotDealId;
  // The customer gets one plain sentence; staff get the fix.
  const customerError = "Online booking isn't available for your account yet. Your AIO rep will reach out to schedule your onboarding call.";
  if (!dealId) {
    return { ok: false, error: forCustomer ? customerError : "This account has no HubSpot deal yet. Link its deal first." };
  }
  try {
    const ownerId = await getDealAioBuddyOwnerId(dealId);
    if (!ownerId) {
      return { ok: false, error: forCustomer ? customerError : "Set the AiO Buddy on the HubSpot company first (the deal copies it from there), then try again." };
    }
    const owner = await getOwnerById(ownerId);
    if (!owner) {
      return { ok: false, error: forCustomer ? customerError : "The deal's AiO Buddy has no email address in HubSpot." };
    }
    return { ownerId, email: owner.email, name: personName(owner.firstName, owner.lastName) };
  } catch (err) {
    console.error(`[ob-call] ${app.id}: buddy lookup failed`, err);
    return { ok: false, error: forCustomer ? customerError : "Couldn't read the AiO Buddy from HubSpot. Try again." };
  }
}

/** Busy times on the buddy's calendar, minus the current booking (so a reschedule can see around it). */
async function buddyBusy(buddyEmail: string, fromIso: string, toIso: string, ignore?: ObCall | null) {
  const busy = await getBusyIntervals(buddyEmail, fromIso, toIso);
  if (!ignore || ignore.status !== "booked") return busy;
  const s = Date.parse(ignore.startIso), e = Date.parse(ignore.endIso);
  return busy.filter(b => !(b.start >= s && b.end <= e));
}

/** The bookable slots on the buddy's calendar. */
export async function getObCallSlotsAction(applicationId: string): Promise<ObCallSlotsResult> {
  const caller = await loadCaller(applicationId);
  if (isFail(caller)) return caller;
  const buddy = await resolveBuddy(caller.app, caller.kind === "customer");
  if (isFail(buddy)) return buddy;

  const now = new Date();
  const until = new Date(now.getTime() + (OB_CALL_POLICY.horizonDays + 1) * 86_400_000);
  try {
    const busy = await buddyBusy(buddy.email, now.toISOString(), until.toISOString(), caller.app.obCall);
    return {
      ok: true,
      slots: generateSlots(busy, now),
      buddyName: buddy.name?.split(" ")[0] || "your AIO buddy",
      timeZone: OB_CALL_POLICY.timeZone,
    };
  } catch (err) {
    console.error(`[ob-call] ${applicationId}: availability read failed`, err);
    return { ok: false, error: "Couldn't load available times. Try again in a minute." };
  }
}

type Prepared = {
  slot: Slot;
  buddy: Buddy;
  attendees: string[];
  subject: string;
  bodyHtml: string;
  customerEmail: string | null;
};

/** Validates the slot against the policy and the buddy's calendar, and builds the invite. */
async function prepare(caller: Caller, startIso: string): Promise<Prepared | Fail> {
  const { app } = caller;
  const start = new Date(startIso);
  if (Number.isNaN(start.getTime()) || !isOfferableStart(start.toISOString())) {
    return { ok: false, error: "That time can't be booked. Pick another slot." };
  }
  const slot: Slot = {
    startIso: start.toISOString(),
    endIso: new Date(start.getTime() + OB_CALL_POLICY.durationMin * 60_000).toISOString(),
  };

  const buddy = await resolveBuddy(app, caller.kind === "customer");
  if (isFail(buddy)) return buddy;

  const customerEmail = normalizeEmail(app.ownerContact?.email);
  if (!customerEmail) {
    return {
      ok: false,
      error: caller.kind === "customer"
        ? "We don't have an email address on file for you. Contact your AIO rep to schedule."
        : "This account has no customer email on file. Add the contact's email first.",
    };
  }

  // The rep's VERIFIED address (a HubSpot owner), never a bare users.email.
  let rep: { email: string; name: string | null } | null = null;
  try {
    const r = await resolveSender(app.ownerUserId);
    if (r.ok) rep = { email: r.email, name: personName(r.firstName, r.lastName) };
  } catch (err) {
    console.error(`[ob-call] ${app.id}: rep lookup failed`, err);
  }

  try {
    const busy = await buddyBusy(buddy.email, slot.startIso, slot.endIso, app.obCall);
    const s = Date.parse(slot.startIso), e = Date.parse(slot.endIso);
    if (busy.some(b => b.start < e && b.end > s)) {
      return { ok: false, error: "That time was just taken. Pick another slot." };
    }
  } catch (err) {
    console.error(`[ob-call] ${app.id}: availability re-check failed`, err);
    return { ok: false, error: "Couldn't check that time is still free. Try again." };
  }

  const name = merchantName(app);
  const customerName = personName(app.ownerContact?.firstName, app.ownerContact?.lastName);
  return {
    slot,
    buddy,
    attendees: obCallAttendees({ growth: growthEmail(), repEmail: rep?.email ?? null, customerEmail, buddyEmail: buddy.email }),
    subject: obCallSubject(name),
    bodyHtml: obCallBodyHtml({ merchantName: name, buddyName: buddy.name, repName: rep?.name ?? null, customerName }),
    customerEmail,
  };
}

/** Logs the meeting in HubSpot. Returns the stored `hubspot`/`hubspotError` pair; never throws. */
async function logInHubspot(app: MerchantApplication, input: {
  buddy: Buddy; subject: string; bodyHtml: string; slot: Slot; joinUrl: string | null; customerEmail: string | null;
}): Promise<Pick<ObCall, "hubspot" | "hubspotError">> {
  const dealId = app.hubspotDealId;
  if (!dealId) return { hubspot: null, hubspotError: "No HubSpot deal" };
  try {
    let contactId = app.hubspotIds?.contactId ?? null;
    if (!contactId && input.customerEmail) contactId = await findContactIdByEmail(input.customerEmail).catch(() => null);
    const meetingId = await createDealMeeting({
      dealId,
      contactId,
      companyId: tenantCompanyId(app),
      ownerId: input.buddy.ownerId,
      title: input.subject,
      bodyHtml: input.bodyHtml,
      startIso: input.slot.startIso,
      endIso: input.slot.endIso,
      location: input.joinUrl,
    });
    return { hubspot: { meetingId, dealId }, hubspotError: null };
  } catch (err) {
    console.error(`[ob-call] ${app.id}: HubSpot meeting log failed`, err);
    return { hubspot: null, hubspotError: err instanceof Error ? err.message.slice(0, 300) : "HubSpot meeting log failed" };
  }
}

async function store(caller: Caller, obCall: ObCall): Promise<string | null> {
  try {
    return (await postgresStorage.saveObCall(caller.writer, caller.app.id, obCall)) ? null : "Application not found";
  } catch (err) {
    return err instanceof Error ? err.message : "Couldn't save the booking.";
  }
}

const HUBSPOT_WARNING = "The invite was sent, but the meeting couldn't be logged in HubSpot.";

/** Books the call: Outlook invite from the buddy's calendar, then the HubSpot meeting, then the row. */
export async function bookObCallAction(applicationId: string, startIso: string): Promise<ObCallResult> {
  const caller = await loadCaller(applicationId);
  if (isFail(caller)) return caller;
  if (caller.app.obCall?.status === "booked") {
    return { ok: false, error: "An onboarding call is already booked. Reschedule it instead." };
  }
  const p = await prepare(caller, startIso);
  if (isFail(p)) return p;

  let event;
  try {
    event = await createCalendarEvent(p.buddy.email, {
      subject: p.subject,
      bodyHtml: p.bodyHtml,
      startIso: p.slot.startIso,
      endIso: p.slot.endIso,
      attendees: p.attendees,
      // Same application + same slot → Graph returns the first event, not a second one.
      transactionId: createHash("sha256").update(`${applicationId}|${p.slot.startIso}`).digest("hex").slice(0, 32),
    });
  } catch (err) {
    console.error(`[ob-call] ${applicationId}: event create failed`, err);
    return { ok: false, error: "Couldn't send the calendar invite. Nothing was booked. Try again." };
  }

  const logged = await logInHubspot(caller.app, { ...p, joinUrl: event.joinUrl });
  const now = new Date().toISOString();
  const obCall: ObCall = {
    status: "booked",
    startIso: p.slot.startIso,
    endIso: p.slot.endIso,
    buddy: { ownerId: p.buddy.ownerId, email: p.buddy.email, name: p.buddy.name },
    attendees: p.attendees,
    graph: event,
    ...logged,
    bookedBy: { kind: caller.kind, userId: caller.userId },
    bookedAt: now,
    updatedAt: now,
  };
  const error = await store(caller, obCall);
  if (error) {
    return { ok: false, error: `The invite was sent (event ${event.eventId}), but saving the booking failed: ${error}` };
  }
  return { ok: true, obCall, warning: logged.hubspot ? undefined : HUBSPOT_WARNING };
}

/** Moves the booked call. The buddy stays the one on the booking (the event lives on their calendar). */
export async function rescheduleObCallAction(applicationId: string, startIso: string): Promise<ObCallResult> {
  const caller = await loadCaller(applicationId);
  if (isFail(caller)) return caller;
  const current = caller.app.obCall;
  if (current?.status !== "booked") return { ok: false, error: "There is no booked call to reschedule." };
  const p = await prepare(caller, startIso);
  if (isFail(p)) return p;
  if (p.buddy.email !== current.buddy.email) {
    return {
      ok: false,
      error: caller.kind === "customer"
        ? "This call can't be moved online. Contact your AIO rep to reschedule."
        : "The deal's AiO Buddy has changed since this call was booked. Cancel it and book a new one.",
    };
  }

  let event;
  try {
    event = await rescheduleCalendarEvent(current.buddy.email, current.graph.eventId, p.slot.startIso, p.slot.endIso);
  } catch (err) {
    console.error(`[ob-call] ${applicationId}: event reschedule failed`, err);
    return { ok: false, error: "Couldn't move the calendar invite. The call is still at its original time." };
  }

  let logged: Pick<ObCall, "hubspot" | "hubspotError">;
  if (current.hubspot) {
    try {
      await updateMeeting(current.hubspot.meetingId, {
        hs_timestamp: p.slot.startIso,
        hs_meeting_start_time: p.slot.startIso,
        hs_meeting_end_time: p.slot.endIso,
        hs_meeting_outcome: "SCHEDULED",
      });
      logged = { hubspot: current.hubspot, hubspotError: null };
    } catch (err) {
      console.error(`[ob-call] ${applicationId}: HubSpot meeting update failed`, err);
      logged = { hubspot: current.hubspot, hubspotError: err instanceof Error ? err.message.slice(0, 300) : "HubSpot update failed" };
    }
  } else {
    logged = await logInHubspot(caller.app, { ...p, joinUrl: event.joinUrl ?? current.graph.joinUrl });
  }

  const obCall: ObCall = {
    ...current,
    startIso: p.slot.startIso,
    endIso: p.slot.endIso,
    graph: { ...current.graph, ...event, joinUrl: event.joinUrl ?? current.graph.joinUrl },
    ...logged,
    updatedAt: new Date().toISOString(),
  };
  const error = await store(caller, obCall);
  if (error) return { ok: false, error: `The invite was moved, but saving the new time failed: ${error}` };
  return { ok: true, obCall, warning: logged.hubspotError ? "The invite was moved, but HubSpot wasn't updated." : undefined };
}

/** Staff only: cancels the call (Graph sends the cancellation) and marks the HubSpot meeting canceled. */
export async function cancelObCallAction(applicationId: string): Promise<ObCallResult> {
  const caller = await loadCaller(applicationId, { staffOnly: true });
  if (isFail(caller)) return caller;
  const current = caller.app.obCall;
  if (current?.status !== "booked") return { ok: false, error: "There is no booked call to cancel." };

  try {
    await cancelCalendarEvent(current.buddy.email, current.graph.eventId, "This onboarding call has been cancelled. AIO will be in touch to rebook.");
  } catch (err) {
    console.error(`[ob-call] ${applicationId}: event cancel failed`, err);
    return { ok: false, error: "Couldn't cancel the calendar invite. The call is still booked." };
  }

  let warning: string | undefined;
  if (current.hubspot) {
    try {
      await updateMeeting(current.hubspot.meetingId, { hs_meeting_outcome: "CANCELED" });
    } catch (err) {
      console.error(`[ob-call] ${applicationId}: HubSpot meeting cancel failed`, err);
      warning = "The invite was cancelled, but the HubSpot meeting still says scheduled.";
    }
  }
  const obCall: ObCall = { ...current, status: "cancelled", updatedAt: new Date().toISOString() };
  const error = await store(caller, obCall);
  if (error) return { ok: false, error: `The invite was cancelled, but saving that failed: ${error}` };
  return { ok: true, obCall, warning };
}

/** Staff only: retries logging a booked call in HubSpot after that step failed. */
export async function retryObCallHubspotAction(applicationId: string): Promise<ObCallResult> {
  const caller = await loadCaller(applicationId, { staffOnly: true });
  if (isFail(caller)) return caller;
  const current = caller.app.obCall;
  if (current?.status !== "booked") return { ok: false, error: "There is no booked call." };
  if (current.hubspot) return { ok: true, obCall: current };

  const name = merchantName(caller.app);
  const logged = await logInHubspot(caller.app, {
    buddy: current.buddy,
    subject: obCallSubject(name),
    bodyHtml: obCallBodyHtml({
      merchantName: name,
      buddyName: current.buddy.name,
      repName: null,
      customerName: personName(caller.app.ownerContact?.firstName, caller.app.ownerContact?.lastName),
    }),
    slot: { startIso: current.startIso, endIso: current.endIso },
    joinUrl: current.graph.joinUrl,
    customerEmail: normalizeEmail(caller.app.ownerContact?.email),
  });
  if (!logged.hubspot) return { ok: false, error: `HubSpot still refused: ${logged.hubspotError}` };
  const obCall: ObCall = { ...current, ...logged, updatedAt: new Date().toISOString() };
  const error = await store(caller, obCall);
  if (error) return { ok: false, error: `The meeting was logged (id ${logged.hubspot.meetingId}), but saving that failed: ${error}` };
  return { ok: true, obCall };
}
