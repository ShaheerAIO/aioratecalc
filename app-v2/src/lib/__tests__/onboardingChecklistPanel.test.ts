import { describe, it, expect } from "vitest";
import Link from "next/link";
import ModuleChecklist from "@/components/customer/ModuleChecklist";
import { withSignInOverride } from "@/components/customer/OnboardingChecklistPanel";
import type { OnboardingModule } from "@/lib/onboardingModules";

// The one piece of host-aware logic the shared checklist renderer adds on top
// of the dumb ModuleChecklist row renderer: on the public /lead/[token] host,
// any unlocked module other than quote can't use its own href (Adyen,
// payroll, and Foodbuy are all session-only), so it's swapped for a "Continue"
// CTA to /lead/[token]/continue instead. quote/locked rows are untouched.

const CONTINUE = "/lead/tok-1/continue";

const mod = (over: Partial<OnboardingModule> = {}): OnboardingModule => ({
  key: "payroll", label: "Payroll (Check)", status: "in_progress", description: "…",
  href: "/customer/applications/app-1/payroll/continue", ctaLabel: "Continue Payroll Setup",
  ...over,
});

describe("withSignInOverride", () => {
  it("passes modules through unchanged when no signInHref is given (the authenticated host)", () => {
    const modules = [mod()];
    expect(withSignInOverride(modules)).toBe(modules);
  });

  it("swaps an unlocked non-quote module's href for the sign-in link", () => {
    const [result] = withSignInOverride([mod()], CONTINUE);
    expect(result.href).toBe(CONTINUE);
    expect(result.ctaLabel).toBe("Continue");
  });

  // Null: the public host before acceptance, when its link can't sign in yet.
  it("locks an open row when there is no sign-in yet, leaving quote and publicCta rows alone", () => {
    const quote = mod({ key: "quote", href: "/lead/tok-1/quote" });
    const repair = mod({ key: "adyen", href: "/lead/tok-1?fix=details", publicCta: true });
    const [foodbuy, ...rest] = withSignInOverride([mod({ key: "foodbuy" }), quote, repair], null);
    expect(foodbuy.locked).toEqual({ reason: "billing", message: "Available once your billing details are in" });
    expect(rest).toEqual([quote, repair]);
  });

  it("drops a finished row's CTA rather than locking it when there is no sign-in yet", () => {
    const [done] = withSignInOverride([mod({ key: "foodbuy", status: "complete" })], null);
    expect(done.locked).toBeUndefined();
    expect(done.href).toBeUndefined();
  });

  // GET /lead/[token]/continue signs in and sends email, so a prefetch of it
  // would do both. next/link prefetches; a plain <a> can't.
  it("renders the sign-in CTA as a plain <a>, and other CTAs as next/link", () => {
    const ctas = (modules: OnboardingModule[]) => {
      const found: Array<{ type: unknown; props: Record<string, unknown> }> = [];
      const walk = (node: unknown): void => {
        if (Array.isArray(node)) return node.forEach(walk);
        if (!node || typeof node !== "object") return;
        const el = node as { type: unknown; props?: Record<string, unknown> };
        if (el.props?.href) found.push({ type: el.type, props: el.props });
        walk(el.props?.children);
      };
      walk(ModuleChecklist({ modules }));
      return found;
    };
    const [signIn] = ctas(withSignInOverride([mod()], CONTINUE));
    expect(signIn).toMatchObject({ type: "a", props: { href: CONTINUE } });
    expect(ctas([mod()])[0].type).toBe(Link);
  });

  it("leaves the quote module's href alone — it's a route the token host itself serves", () => {
    const quote = mod({ key: "quote", label: "Quote", href: "/lead/tok-1/quote", ctaLabel: "Review & Sign" });
    const [result] = withSignInOverride([quote], CONTINUE);
    expect(result.href).toBe("/lead/tok-1/quote");
  });

  it("leaves a locked module alone — it already has no usable href", () => {
    const locked = mod({ locked: { reason: "quote", message: "Available after your quote is signed" } });
    const [result] = withSignInOverride([locked], CONTINUE);
    expect(result.href).toBe("/customer/applications/app-1/payroll/continue");
    expect(result.locked).toEqual({ reason: "quote", message: "Available after your quote is signed" });
  });

  // The missing-details repair (2026-10-14). The merchant it exists for has
  // PAID and is one field short, and the dialog asks for that field alone.
  it("leaves a publicCta module's href alone — this host serves it without a session", () => {
    const repair = mod({ key: "adyen", href: "/lead/tok-1?fix=details", ctaLabel: "Finish Your Details", publicCta: true });
    const [result] = withSignInOverride([repair], CONTINUE);
    expect(result.href).toBe("/lead/tok-1?fix=details");
    expect(result.ctaLabel).toBe("Finish Your Details");
  });

  it("still overrides the SAME module when it has no publicCta", () => {
    const authed = mod({ key: "adyen", href: "/customer/applications/app-1/edit", ctaLabel: "Finish Your Details" });
    const [result] = withSignInOverride([authed], CONTINUE);
    expect(result.href).toBe(CONTINUE);
  });

  it("leaves a module with no href alone", () => {
    const noHref = mod({ href: undefined, ctaLabel: undefined });
    const [result] = withSignInOverride([noHref], CONTINUE);
    expect(result.href).toBeUndefined();
  });
});
