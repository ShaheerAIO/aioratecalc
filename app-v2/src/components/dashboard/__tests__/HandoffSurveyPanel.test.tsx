// @vitest-environment jsdom
//
// The sales handoff survey panel: the collapsed completeness summary, a
// partial save, "Save & post" saving before it posts, and the no-deal state.
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { emptyHandoffSurvey } from "@/lib/handoffSurvey";
import type { MerchantApplication } from "@/types/merchant";

const saveHandoffSurveyAction = vi.fn();
const postHandoffSurveyAction = vi.fn();
const uploadHandoffPhotoAction = vi.fn();
vi.mock("@/lib/actions/handoffSurvey", () => ({ saveHandoffSurveyAction, postHandoffSurveyAction, uploadHandoffPhotoAction }));

const { default: HandoffSurveyPanel } = await import("../HandoffSurveyPanel");

const app = (over: Partial<MerchantApplication> = {}): MerchantApplication =>
  ({
    id: "app-1",
    ownerUserId: "rep-1",
    hubspotDealId: "deal-9",
    quoteType: "all_in_one",
    quoteLines: [{ hubspotProductId: "k1", name: "Kiosk", qty: 1, unitPrice: 1, billingFrequency: "one_time", productType: "inventory" }],
    handoffSurvey: null,
    ...over,
  }) as MerchantApplication;

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("HandoffSurveyPanel", () => {
  it("summarises completeness while closed", () => {
    render(<HandoffSurveyPanel app={app()} onUpdated={() => {}} />);
    expect(screen.getByText(/0 of 5 sections complete/)).toBeTruthy();
    expect(screen.getByText(/Not posted to HubSpot yet/)).toBeTruthy();
  });

  it("saves a partial survey", async () => {
    const onUpdated = vi.fn();
    saveHandoffSurveyAction.mockImplementation(async (_id: string, s: unknown) => ({ ok: true, survey: s }));
    render(<HandoffSurveyPanel app={app()} onUpdated={onUpdated} />);
    fireEvent.click(screen.getByText("Start survey"));
    expect(screen.getByLabelText(/Go-live timeline: Kiosk/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Where they want to focus first/), { target: { value: "Online ordering" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(screen.getByText("Saved.")).toBeTruthy());
    expect(saveHandoffSurveyAction.mock.calls[0][1].why.focusFirst).toBe("Online ordering");
    expect(onUpdated).toHaveBeenCalled();
  });

  it("Save & post saves first, then posts", async () => {
    saveHandoffSurveyAction.mockImplementation(async (_id: string, s: unknown) => ({ ok: true, survey: s }));
    postHandoffSurveyAction.mockResolvedValue({
      ok: true,
      survey: { ...emptyHandoffSurvey(), hubspot: { noteId: "n1", dealId: "deal-9", postedAt: "2026-12-03T00:00:00Z", postedByUserId: "rep-1" } },
    });
    render(<HandoffSurveyPanel app={app()} onUpdated={() => {}} />);
    fireEvent.click(screen.getByText("Start survey"));
    fireEvent.click(screen.getByText("Save & post to HubSpot"));
    await waitFor(() => expect(screen.getByText("Posted and pinned on the HubSpot deal.")).toBeTruthy());
    expect(saveHandoffSurveyAction.mock.invocationCallOrder[0]).toBeLessThan(postHandoffSurveyAction.mock.invocationCallOrder[0]);
  });

  it("can't post without a deal, and says why", () => {
    render(<HandoffSurveyPanel app={app({ hubspotDealId: null })} onUpdated={() => {}} />);
    fireEvent.click(screen.getByText("Start survey"));
    expect((screen.getByText("Save & post to HubSpot") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/no HubSpot deal yet/)).toBeTruthy();
  });

  it("shows an action's refusal", async () => {
    saveHandoffSurveyAction.mockResolvedValue({ ok: false, error: "\"ftp://x\" isn't a web link." });
    render(<HandoffSurveyPanel app={app()} onUpdated={() => {}} />);
    fireEvent.click(screen.getByText("Start survey"));
    fireEvent.click(screen.getByText("Add install area"));
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("isn't a web link"));
  });
});
