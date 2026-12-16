import { describe, it, expect, vi, beforeEach } from "vitest";

// OB_CALL_ADMIN_ONLY at its real value: reps and customers are refused before
// anything is read; an admin gets through to the application lookup.

const getEffectiveRole = vi.fn();
const getCustomerSession = vi.fn();
const getApplication = vi.fn();
const getApplicationForCustomer = vi.fn();

vi.mock("@/lib/auth/getEffectiveRole", () => ({ getEffectiveRole }));
vi.mock("@/lib/auth/getCustomerSession", () => ({ getCustomerSession }));
vi.mock("@/lib/storage/postgresAdapter", () => ({
  postgresStorage: { getApplication, getApplicationForCustomer, saveObCall: vi.fn() },
}));
vi.mock("@/lib/billing/publishBillingQuote", () => ({ resolveSender: vi.fn() }));
vi.mock("@/lib/adapters/hubspot", () => ({}));
vi.mock("@/lib/adapters/graphCalendar", () => ({}));

const { OB_CALL_ADMIN_ONLY } = await import("@/lib/obCall");
const { bookObCallAction, getObCallSlotsAction } = await import("@/lib/actions/obCall");
const SLOT = "2026-12-16T14:00:00.000Z";
const REFUSED = { ok: false, error: "Onboarding call booking is admin-only for now." };

beforeEach(() => {
  vi.clearAllMocks();
  getEffectiveRole.mockResolvedValue(null);
  getCustomerSession.mockResolvedValue(null);
  getApplication.mockResolvedValue(null);
});

describe("OB call booker: admin-only", () => {
  it("is switched on", () => expect(OB_CALL_ADMIN_ONLY).toBe(true));

  it("refuses a rep, even on their own account", async () => {
    getEffectiveRole.mockResolvedValue({ role: "rep", userId: "rep-1", name: "Sam", isDebug: false });
    expect(await getObCallSlotsAction("app-1")).toEqual(REFUSED);
    expect(await bookObCallAction("app-1", SLOT)).toEqual(REFUSED);
    expect(getApplication).not.toHaveBeenCalled();
  });

  it("refuses a customer", async () => {
    getCustomerSession.mockResolvedValue({ userId: "cust-1" });
    expect(await bookObCallAction("app-1", SLOT)).toEqual(REFUSED);
    expect(getApplicationForCustomer).not.toHaveBeenCalled();
  });

  it("lets an admin through to the application", async () => {
    getEffectiveRole.mockResolvedValue({ role: "admin", userId: "adm-1", name: "Cole", isDebug: false });
    expect(await getObCallSlotsAction("app-1")).toEqual({ ok: false, error: "Application not found" });
    expect(getApplication).toHaveBeenCalledWith({ userId: "adm-1", role: "admin" }, "app-1");
  });
});
