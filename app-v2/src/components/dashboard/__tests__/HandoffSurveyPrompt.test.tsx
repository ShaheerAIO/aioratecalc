// @vitest-environment jsdom
//
// The handoff survey popup after a quote's first send: opens with the form
// expanded, "Fill in later" closes it, and it is skipped once posted.
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import type { MerchantApplication } from "@/types/merchant";

vi.mock("@/lib/actions/handoffSurvey", () => ({
  saveHandoffSurveyAction: vi.fn(), postHandoffSurveyAction: vi.fn(), uploadHandoffPhotoAction: vi.fn(),
}));

const { default: HandoffSurveyPrompt, shouldPromptHandoffSurvey } = await import("../HandoffSurveyPrompt");

const app = (over: Partial<MerchantApplication> = {}): MerchantApplication =>
  ({
    id: "app-1",
    ownerUserId: "rep-1",
    hubspotDealId: "deal-9",
    quoteType: "all_in_one",
    quoteLines: [{ hubspotProductId: "k1", name: "Kiosk", qty: 1, unitPrice: 1, billingFrequency: "one_time", productType: "inventory" }],
    business: { dba: "Torta Palace", legalName: "Torta Palace LLC" },
    handoffSurvey: null,
    ...over,
  }) as MerchantApplication;

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("HandoffSurveyPrompt", () => {
  it("opens with the survey form already expanded", () => {
    render(<HandoffSurveyPrompt app={app()} onUpdated={() => {}} onClose={() => {}} />);
    expect(screen.getByRole("dialog", { name: "Sales handoff survey" })).toBeTruthy();
    expect(screen.getByText(/Torta Palace/)).toBeTruthy();
    expect(screen.getByLabelText(/Go-live timeline: Kiosk/)).toBeTruthy();
  });

  it("Fill in later closes it", () => {
    const onClose = vi.fn();
    render(<HandoffSurveyPrompt app={app()} onUpdated={() => {}} onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "Fill in later" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("prompts until the survey is posted to HubSpot", () => {
    expect(shouldPromptHandoffSurvey(app())).toBe(true);
    const posted = { hubspot: { noteId: "n1", dealId: "deal-9", postedAt: "2026-12-03T00:00:00Z", postedByUserId: "rep-1" } };
    expect(shouldPromptHandoffSurvey(app({ handoffSurvey: posted } as unknown as Partial<MerchantApplication>))).toBe(false);
  });
});
