import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { MerchantApplication, ObCall } from "@/types/merchant";

// The onboarding-call actions with every adapter mocked: who may book, the
// refusals, the Graph → HubSpot → DB order, and a HubSpot failure leaving the
// booking in place. Nothing here reaches Graph or HubSpot.

const getEffectiveRole = vi.fn();
const getCustomerSession = vi.fn();
const getApplication = vi.fn();
const getApplicationForCustomer = vi.fn();
const saveObCall = vi.fn();
const resolveSender = vi.fn();
const getDealAioBuddyOwnerId = vi.fn();
const getOwnerById = vi.fn();
const createDealMeeting = vi.fn();
const updateMeeting = vi.fn();
const findContactIdByEmail = vi.fn();
const getBusyIntervals = vi.fn();
const createCalendarEvent = vi.fn();
const rescheduleCalendarEvent = vi.fn();
const cancelCalendarEvent = vi.fn();

vi.mock("@/lib/auth/getEffectiveRole", () => ({ getEffectiveRole }));
vi.mock("@/lib/auth/getCustomerSession", () => ({ getCustomerSession }));
vi.mock("@/lib/storage/postgresAdapter", () => ({
  postgresStorage: { getApplication, getApplicationForCustomer, saveObCall },
}));
vi.mock("@/lib/billing/publishBillingQuote", () => ({ resolveSender }));
vi.mock("@/lib/adapters/hubspot", () => ({
  getDealAioBuddyOwnerId, getOwnerById, createDealMeeting, updateMeeting, findContactIdByEmail,
  tenantCompanyId: (app: MerchantApplication) => app.tenantLink?.hubspotCompanyId ?? null,
}));
// These cover the rep and customer paths kept for when the booker opens up;
// the admin-only switch itself is tested in obCallAdminOnly.test.ts.
vi.mock("@/lib/obCall", async (orig) => ({ ...(await orig<typeof import("@/lib/obCall")>()), OB_CALL_ADMIN_ONLY: false }));
vi.mock("@/lib/adapters/graphCalendar", () => ({
  getBusyIntervals, createCalendarEvent, rescheduleCalendarEvent, cancelCalendarEvent,
}));

const { bookObCallAction, rescheduleObCallAction, cancelObCallAction, getObCallSlotsAction } =
  await import("@/lib/actions/obCall");

const NOW = new Date("2026-12-14T15:00:00Z"); // Monday 10:00 ET
const SLOT = "2026-12-16T14:00:00.000Z"; // Wednesday 9:00 ET
const REP = { role: "rep", userId: "rep-1", name: "Sam Rep", isDebug: false };

const app = (over: Partial<MerchantApplication> = {}): MerchantApplication =>
  ({
    id: "app-1",
    ownerUserId: "rep-1",
    hubspotDealId: "deal-9",
    hubspotIds: { contactId: "c-5" },
    tenantLink: { hubspotCompanyId: "co-3" },
    business: { dba: "Torta Palace", legalName: "Torta Palace LLC" },
    ownerContact: { firstName: "Ana", lastName: "Ruiz", title: "", email: "ana@tortas.com", phone: "" },
    quoteAcceptedAt: "2026-12-10T00:00:00Z",
    obCall: null,
    ...over,
  }) as MerchantApplication;

const booked = (): ObCall => ({
  status: "booked",
  startIso: SLOT,
  endIso: "2026-12-16T15:00:00.000Z",
  buddy: { ownerId: "o-7", email: "buddy@aioapp.com", name: "Bo Buddy" },
  attendees: ["growth@aioapp.com"],
  graph: { eventId: "ev-1", iCalUId: "ical-1", joinUrl: "https://teams/x" },
  hubspot: { meetingId: "m-1", dealId: "deal-9" },
  bookedBy: { kind: "staff", userId: "rep-1" },
  bookedAt: "2026-12-14T00:00:00Z",
  updatedAt: "2026-12-14T00:00:00Z",
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  getEffectiveRole.mockResolvedValue(REP);
  getCustomerSession.mockResolvedValue(null);
  getApplication.mockResolvedValue(app());
  saveObCall.mockResolvedValue(true);
  resolveSender.mockResolvedValue({ ok: true, email: "sam@aioapp.com", firstName: "Sam", lastName: "Rep", ownerId: "o-1" });
  getDealAioBuddyOwnerId.mockResolvedValue("o-7");
  getOwnerById.mockResolvedValue({ id: "o-7", email: "buddy@aioapp.com", firstName: "Bo", lastName: "Buddy" });
  getBusyIntervals.mockResolvedValue([]);
  createCalendarEvent.mockResolvedValue({ eventId: "ev-1", iCalUId: "ical-1", joinUrl: "https://teams/x" });
  createDealMeeting.mockResolvedValue("m-1");
});
afterEach(() => vi.useRealTimers());

describe("bookObCallAction", () => {
  it("invites growth@, the rep and the customer from the buddy's calendar, logs it in HubSpot, then saves", async () => {
    const r = await bookObCallAction("app-1", SLOT);
    expect(r.ok).toBe(true);

    expect(createCalendarEvent).toHaveBeenCalledWith("buddy@aioapp.com", expect.objectContaining({
      startIso: SLOT,
      endIso: "2026-12-16T15:00:00.000Z",
      attendees: ["growth@aioapp.com", "sam@aioapp.com", "ana@tortas.com"],
      subject: "AIO Onboarding Call: Torta Palace",
    }));
    expect(createDealMeeting).toHaveBeenCalledWith(expect.objectContaining({
      dealId: "deal-9", contactId: "c-5", companyId: "co-3", ownerId: "o-7", location: "https://teams/x",
    }));
    const order = [createCalendarEvent, createDealMeeting, saveObCall].map(f => f.mock.invocationCallOrder[0]);
    expect(order).toEqual([...order].sort((a, b) => a - b));

    const [writer, id, stored] = saveObCall.mock.calls[0];
    expect(writer).toEqual({ kind: "staff", scope: { userId: "rep-1", role: "rep" } });
    expect(id).toBe("app-1");
    expect(stored).toMatchObject({ status: "booked", hubspot: { meetingId: "m-1", dealId: "deal-9" }, hubspotError: null });
  });

  it("keeps the booking when HubSpot refuses, and says so", async () => {
    createDealMeeting.mockRejectedValue(new Error("HubSpot meeting create failed: 403"));
    const r = await bookObCallAction("app-1", SLOT);
    expect(r).toMatchObject({ ok: true, warning: expect.stringContaining("HubSpot") });
    expect(saveObCall.mock.calls[0][2]).toMatchObject({ status: "booked", hubspot: null, hubspotError: expect.stringContaining("403") });
  });

  it("leaves an unverified rep off the invite", async () => {
    resolveSender.mockResolvedValue({ ok: false, code: "not_a_portal_owner" });
    await bookObCallAction("app-1", SLOT);
    expect(createCalendarEvent.mock.calls[0][1].attendees).toEqual(["growth@aioapp.com", "ana@tortas.com"]);
  });

  it("refuses with nothing sent when the deal has no AiO Buddy", async () => {
    getDealAioBuddyOwnerId.mockResolvedValue(null);
    const r = await bookObCallAction("app-1", SLOT);
    expect(r).toEqual({ ok: false, error: expect.stringContaining("AiO Buddy") });
    expect(createCalendarEvent).not.toHaveBeenCalled();
  });

  it("refuses a slot the buddy has since filled", async () => {
    getBusyIntervals.mockResolvedValue([{ start: Date.parse(SLOT), end: Date.parse(SLOT) + 1_800_000 }]);
    const r = await bookObCallAction("app-1", SLOT);
    expect(r).toEqual({ ok: false, error: expect.stringContaining("just taken") });
    expect(createCalendarEvent).not.toHaveBeenCalled();
  });

  it("refuses a time outside the policy", async () => {
    const r = await bookObCallAction("app-1", "2026-12-19T14:00:00.000Z"); // Saturday
    expect(r.ok).toBe(false);
    expect(createCalendarEvent).not.toHaveBeenCalled();
  });

  it("refuses a second booking", async () => {
    getApplication.mockResolvedValue(app({ obCall: booked() }));
    const r = await bookObCallAction("app-1", SLOT);
    expect(r).toEqual({ ok: false, error: expect.stringContaining("Reschedule") });
  });

  it("a rep can't book someone else's account (getApplication scopes it away)", async () => {
    getApplication.mockResolvedValue(null);
    expect(await bookObCallAction("app-1", SLOT)).toEqual({ ok: false, error: "Application not found" });
  });
});

describe("customer booking", () => {
  beforeEach(() => {
    getEffectiveRole.mockResolvedValue(null);
    getCustomerSession.mockResolvedValue({ userId: "cust-1" });
  });

  it("books their own accepted application, written as the customer", async () => {
    getApplicationForCustomer.mockResolvedValue(app());
    const r = await bookObCallAction("app-1", SLOT);
    expect(r.ok).toBe(true);
    expect(getApplicationForCustomer).toHaveBeenCalledWith("cust-1", "app-1");
    expect(saveObCall.mock.calls[0][0]).toEqual({ kind: "customer", userId: "cust-1" });
  });

  it("can't book before the quote is accepted", async () => {
    getApplicationForCustomer.mockResolvedValue(app({ quoteAcceptedAt: null }));
    const r = await getObCallSlotsAction("app-1");
    expect(r).toEqual({ ok: false, error: expect.stringContaining("quote is signed") });
  });

  it("can't cancel", async () => {
    getApplicationForCustomer.mockResolvedValue(app({ obCall: booked() }));
    expect(await cancelObCallAction("app-1")).toEqual({ ok: false, error: "Not authenticated" });
    expect(cancelCalendarEvent).not.toHaveBeenCalled();
  });
});

describe("reschedule and cancel", () => {
  it("moves the event and the HubSpot meeting, ignoring the booking's own busy block", async () => {
    getApplication.mockResolvedValue(app({ obCall: booked() }));
    getBusyIntervals.mockResolvedValue([{ start: Date.parse(SLOT), end: Date.parse("2026-12-16T15:00:00Z") }]);
    rescheduleCalendarEvent.mockResolvedValue({ eventId: "ev-1", iCalUId: "ical-1", joinUrl: null });
    const next = "2026-12-16T15:00:00.000Z";
    const r = await rescheduleObCallAction("app-1", next);
    expect(r.ok).toBe(true);
    expect(rescheduleCalendarEvent).toHaveBeenCalledWith("buddy@aioapp.com", "ev-1", next, "2026-12-16T16:00:00.000Z");
    expect(updateMeeting).toHaveBeenCalledWith("m-1", expect.objectContaining({ hs_meeting_start_time: next }));
    expect(saveObCall.mock.calls[0][2]).toMatchObject({ startIso: next, graph: { joinUrl: "https://teams/x" } });
  });

  it("cancel sends the cancellation and marks the meeting canceled", async () => {
    getApplication.mockResolvedValue(app({ obCall: booked() }));
    const r = await cancelObCallAction("app-1");
    expect(r.ok).toBe(true);
    expect(cancelCalendarEvent).toHaveBeenCalledWith("buddy@aioapp.com", "ev-1", expect.any(String));
    expect(updateMeeting).toHaveBeenCalledWith("m-1", { hs_meeting_outcome: "CANCELED" });
    expect(saveObCall.mock.calls[0][2]).toMatchObject({ status: "cancelled" });
  });
});
