import { describe, it, expect } from "vitest";
import { buildHardwareCommissionReport, DEFAULT_COMMISSION_RATES, filterHardwareCommissionReport } from "@/lib/commissionReport";
import type {
  CommissionAdjustment, CommissionReport, PlanKey, ReportLine, ReportLineInput,
} from "@/lib/commissionReportTypes";
import type { CatalogProduct } from "@/types/merchant";
import fixtureJson from "./fixtures/commissionReport-2026-11.json";

// The November 2026 run, reproduced from the finance-reviewed workbook
// (hardware-commissions-by-company-2026-11-v2.xlsx). `expected` is that
// workbook's own output. Companies are referred to by HubSpot id only.
type Fixture = {
  lines: ReportLineInput[];
  catalog: CatalogProduct[];
  adjustments: CommissionAdjustment[];
  expected: {
    totals: { ae: number; rsm: number; companyCount: number; dealCount: number };
    byCompany: Array<{ companyId: string; plan: PlanKey; dealCount: number; ae: number; rsm: number; noCostLines: number }>;
    lines: Array<{
      lineItemId: string; quantity: number; netPrice: number; costToRep: number | null;
      aeBps: number | null; ae: number | null; rsmBps: number | null; rsm: number | null;
      reason: string; splitNote: string | null;
    }>;
  };
};
const fx = fixtureJson as unknown as Fixture;

const build = (adjustments: CommissionAdjustment[] = fx.adjustments, lines: ReportLineInput[] = fx.lines) =>
  buildHardwareCommissionReport({ lines, catalog: fx.catalog, adjustments });
const company = (r: CommissionReport, id: string) => r.byCompany.find(c => c.companyId === id)!;
const linesOf = (r: CommissionReport, id: string) => r.lines.filter(l => l.companyId === id);
const sum = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;

const EXCLUDED = "343221575393";
const SEPT_WAIVED = "322876239595";
const LEGACY_BUNDLE_FLAGGED = "347865930475";
const MARKETING_ONLY_KIOSK = "348609900252";
const MPO_INFERRED = "366430673602";
const KIOSK_WAIVED = "357681122020";
const FOUR_BOARDS = "344355849939";
const PLATFORM_DISCOUNT_WAIVED = "303399945951";
const JOINT_DEAL = "353846376154";

describe("buildHardwareCommissionReport — November 2026 reconciliation", () => {
  const report = build();

  it("grand totals match the reviewed workbook exactly", () => {
    expect(report.totals.ae).toBe(-3522.6);
    expect(report.totals.rsm).toBe(-587.1);
    expect(report.totals.companyCount).toBe(45);
    expect(report.totals.dealCount).toBe(fx.expected.totals.dealCount);
    expect(report.isWhatIf).toBe(false);
  });

  it("omits the excluded company entirely and says so", () => {
    expect(report.lines.some(l => l.companyId === EXCLUDED)).toBe(false);
    expect(report.byCompany.some(c => c.companyId === EXCLUDED)).toBe(false);
    expect(report.excluded).toEqual([
      { companyId: EXCLUDED, companyName: `Company ${EXCLUDED}`, reason: "already paid in October", lineCount: 12 },
    ]);
  });

  it("every company's plan, AE and RSM total match the By Company sheet", () => {
    expect(report.byCompany.map(c => c.companyId)).toEqual(fx.expected.byCompany.map(c => c.companyId));
    for (const exp of fx.expected.byCompany) {
      const got = company(report, exp.companyId);
      expect({ id: got.companyId, plan: got.plan, ae: got.ae, rsm: got.rsm, deals: got.dealCount, noCost: got.noCostLines })
        .toEqual({ id: exp.companyId, plan: exp.plan, ae: exp.ae, rsm: exp.rsm, deals: exp.dealCount, noCost: exp.noCostLines });
    }
  });

  it("every row matches the Lines sheet: status, figures, cost, effective rates and splits", () => {
    const got = report.lines.map(l => ({
      lineItemId: l.lineItemId, quantity: l.quantity, netPrice: l.netPrice, costToRep: l.costToRep,
      aeBps: l.aeBps, ae: l.ae, rsmBps: l.rsmBps, rsm: l.rsm, reason: l.reason, splitNote: l.splitNote,
    }));
    expect(got).toEqual(fx.expected.lines);
  });

  it("missing cost is blank, not 0, and keys stay unique across split rows", () => {
    for (const l of report.lines.filter(x => x.status === "no_cost")) {
      expect(l.ae).toBeNull();
      expect(l.rsm).toBeNull();
    }
    expect(new Set(report.lines.map(l => l.key)).size).toBe(report.lines.length);
  });

  it("warns about the product-less row, the product not in the catalog and the CSV nets that disagree", () => {
    const codes = report.warnings.map(w => w.code);
    expect(codes.filter(c => c === "no_product")).toHaveLength(1);
    expect(codes.filter(c => c === "not_in_catalog")).toHaveLength(1);
    expect(codes.filter(c => c === "net_mismatch")).toHaveLength(6);
    expect(codes).not.toContain("plan_ambiguous"); // the one ambiguous company carries a plan override
  });
});

describe("buildHardwareCommissionReport — specific cases", () => {
  const report = build();

  it("a whole-company waiver reads 0/0, keeps the legacy bundle's one kit unit included, and its install/training included", () => {
    const c = company(report, SEPT_WAIVED);
    expect([c.ae, c.rsm]).toEqual([0, 0]);
    expect(c.waiver).toEqual({ reason: "signed Sept, hardware free", scope: "hardware" });
    const rows = linesOf(report, SEPT_WAIVED);
    expect(rows.filter(l => l.status === "waived").every(l => l.ae === 0 && l.rsm === 0)).toBe(true);
    const bundle = rows.filter(l => l.productId === "252941875920");
    expect(bundle.map(l => [l.status, l.quantity, l.includedBy])).toEqual([
      ["included", 1, "QSR Kit — legacy QSR POS Hardware Bundle"],
      ["waived", 1, null],
    ]);
    expect(rows.filter(l => l.status === "computed" || l.status === "no_cost")).toEqual([]);
  });

  it("legacy bundle = whole kit: the menu boards and WiFi are commissionable; the flag is a note only", () => {
    const c = company(report, LEGACY_BUNDLE_FLAGGED);
    expect([c.ae, c.rsm]).toEqual([-352.8, -58.8]);
    expect(c.flags).toEqual(["company may have churned (to confirm with Alex)"]);
    const kiosk = linesOf(report, LEGACY_BUNDLE_FLAGGED).find(l => l.productId === "223519571666")!;
    expect([kiosk.status, kiosk.ae, kiosk.rsm, kiosk.firstKiosk]).toEqual(["computed_first_kiosk", 0, 0, true]);
  });

  it("Marketing Only has no first kiosk: the kiosk earns its own rate, −597", () => {
    const c = company(report, MARKETING_ONLY_KIOSK);
    expect([c.plan, c.ae, c.rsm]).toEqual(["marketing_only", -597, -99.5]);
  });

  it("…and 0 on Marketing Partial Ordering: first kiosk floored, menu boards still free with its marketing", () => {
    const r = build([...fx.adjustments, { kind: "plan_override", companyId: MARKETING_ONLY_KIOSK, plan: "marketing_partial" }]);
    const c = company(r, MARKETING_ONLY_KIOSK);
    expect([c.plan, c.planSource, c.ae, c.rsm]).toEqual(["marketing_partial", "override", 0, 0]);
    const rows = linesOf(r, MARKETING_ONLY_KIOSK);
    expect(rows.find(l => l.productId === "222497165009")!.status).toBe("computed_first_kiosk");
    expect(rows.find(l => l.productId === "223511653103")!.includedBy).toBe("AIO Marketing Partial Ordering");
  });

  it("an inferred MPO company gets its tablet and printer from the Partial Ordering Kit", () => {
    const c = company(report, MPO_INFERRED);
    expect([c.plan, c.planSource, c.ae, c.rsm]).toEqual(["marketing_partial", "inferred", 0, 0]);
    const rows = linesOf(report, MPO_INFERRED);
    for (const id of ["276751313619", "223511653104"]) {
      const l = rows.find(x => x.productId === id)!;
      expect([l.status, l.includedBy]).toEqual(["included", "Partial Ordering Kit"]);
    }
  });

  it("a waived kiosk discount reads 0/0", () => {
    const c = company(report, KIOSK_WAIVED);
    expect([c.ae, c.rsm]).toEqual([0, 0]);
    const kiosk = linesOf(report, KIOSK_WAIVED).find(l => l.productId === "332617109238")!;
    expect([kiosk.status, kiosk.reason, kiosk.costToRep]).toEqual(["waived", "waived — kiosk discounted by Alex", 1100]);
  });

  it("Marketing Only's 3 free boards are counted across lines; the 4th earns +15.60", () => {
    const c = company(report, FOUR_BOARDS);
    expect([c.plan, c.planSource, c.ae, c.rsm]).toEqual(["marketing_only", "override", 15.6, 2.6]);
    const boards = linesOf(report, FOUR_BOARDS).filter(l => l.productId === "223511653103");
    expect(boards.map(l => [l.status, l.quantity, l.ae])).toEqual([["included", 3, null], ["computed", 1, 15.6]]);
  });

  it("without its plan override, that company is flagged as ambiguous", () => {
    const r = build(fx.adjustments.filter(a => !(a.kind === "plan_override" && a.companyId === FOUR_BOARDS)));
    expect(r.warnings).toContainEqual(expect.objectContaining({ code: "plan_ambiguous", companyId: FOUR_BOARDS }));
    expect(company(r, FOUR_BOARDS).plan).toBe("all_in_one");
  });

  it("scope hardware leaves a discounted platform line negative; hardware_and_platform zeroes the company", () => {
    expect([company(report, PLATFORM_DISCOUNT_WAIVED).ae, company(report, PLATFORM_DISCOUNT_WAIVED).rsm]).toEqual([-238.8, -39.8]);
    const r = build(fx.adjustments.map(a =>
      a.kind === "waive_company" && a.companyId === PLATFORM_DISCOUNT_WAIVED ? { ...a, scope: "hardware_and_platform" as const } : a));
    const c = company(r, PLATFORM_DISCOUNT_WAIVED);
    expect([c.ae, c.rsm]).toEqual([0, 0]);
    expect(linesOf(r, PLATFORM_DISCOUNT_WAIVED).find(l => l.productId === "335283119838")!.reason).toBe("waived — Alex's deal");
    expect(r.totals.ae).toBe(-3283.8);
  });

  it("waive_line zeroes one line and nothing else", () => {
    const r = build([...fx.adjustments, { kind: "waive_line", lineItemId: "350508311286", reason: "approved by admin" }]);
    const c = company(r, JOINT_DEAL);
    expect([c.ae, c.rsm]).toEqual([-1785 + 897, -297.5 + 149.5]);
    const mega = linesOf(r, JOINT_DEAL).find(l => l.lineItemId === "350508311286")!;
    expect([mega.status, mega.reason, mega.ae, mega.rsm]).toEqual(["waived", "waived — approved by admin", 0, 0]);
  });

  it("an adjustment that matches nothing is reported", () => {
    const r = build([...fx.adjustments, { kind: "flag", companyId: "1", note: "x" }]);
    expect(r.warnings).toContainEqual(expect.objectContaining({ code: "adjustment_unmatched" }));
  });
});

describe("buildHardwareCommissionReport — what-if rates", () => {
  // One All-in-One company: a 27" kiosk sold at $1,495 (cost $995) and an unrated $500 gadget (cost $300).
  const input = (over: Partial<ReportLineInput>): ReportLineInput => ({
    companyId: "1", companyName: "Company 1", dealId: "10", dealName: null, dealType: null, dealStage: null,
    dealClosedWon: true, closeDate: null, ownerId: null, ownerName: null,
    lineItemId: "100", name: "", productId: null, unitPrice: 0, quantity: 1, netPrice: 0, discountPct: null, recurring: null,
    ...over,
  });
  const lines = [
    input({ lineItemId: "101", name: "All-in-One Platform", productId: "335283119838", unitPrice: 399, netPrice: 399 }),
    input({ lineItemId: "102", name: "Kiosk 27\"", productId: "222497165009", unitPrice: 1495, netPrice: 1495 }),
    input({ lineItemId: "103", name: "Gadget", productId: "9", unitPrice: 500, netPrice: 500 }),
  ];
  const catalog: CatalogProduct[] = [
    ...fx.catalog.filter(p => p.hubspotProductId === "335283119838" || p.hubspotProductId === "222497165009"),
    { hubspotProductId: "9", name: "Gadget", price: 500, billingFrequency: "one_time", productType: "inventory", costToRep: 300, repCommissionBps: null, rsmCommissionBps: null },
  ];
  const at = (r: CommissionReport, id: string) => r.lines.find(l => l.lineItemId === id)!;

  it("default rates: first kiosk 45/5 of margin, unrated hardware 60/10", () => {
    const r = buildHardwareCommissionReport({ lines, catalog, adjustments: [] });
    expect(r.isWhatIf).toBe(false);
    expect(r.rates).toEqual(DEFAULT_COMMISSION_RATES);
    expect([at(r, "102").ae, at(r, "102").rsm, at(r, "102").reason]).toEqual([225, 25, "computed (first kiosk 45/5, floored at 0)"]);
    expect([at(r, "103").ae, at(r, "103").rsm, at(r, "103").aeBps]).toEqual([120, 20, 6000]);
  });

  it("other rates recompute and mark the report as a what-if", () => {
    const rates = { defaultAeBps: 5000, defaultRsmBps: 500, firstKioskAeBps: 3000, firstKioskRsmBps: 1000, applyToRatedProducts: false };
    const r = buildHardwareCommissionReport({ lines, catalog, adjustments: [], rates });
    expect(r.isWhatIf).toBe(true);
    expect(r.rates).toEqual(rates);
    expect([at(r, "102").ae, at(r, "102").rsm, at(r, "102").reason]).toEqual([150, 50, "computed (first kiosk 30/10, floored at 0)"]);
    expect([at(r, "103").ae, at(r, "103").rsm, at(r, "103").aeBps]).toEqual([100, 10, 5000]);
    expect(r.totals.ae).toBe(sum(r.lines.map(l => l.ae ?? 0)));
  });

  it("the November figures don't move under the default rates passed explicitly", () => {
    const r = buildHardwareCommissionReport({ lines: fx.lines, catalog: fx.catalog, adjustments: fx.adjustments, rates: { ...DEFAULT_COMMISSION_RATES } });
    expect([r.isWhatIf, r.totals.ae, r.totals.rsm]).toEqual([false, -3522.6, -587.1]);
  });

  const november = (rates: typeof DEFAULT_COMMISSION_RATES) =>
    buildHardwareCommissionReport({ lines: fx.lines, catalog: fx.catalog, adjustments: fx.adjustments, rates });

  it("applyToRatedProducts at 50/10 puts 50% on rated hardware: the (negative) AE total rises, RSM holds", () => {
    const r = november({ ...DEFAULT_COMMISSION_RATES, defaultAeBps: 5000, defaultRsmBps: 1000, applyToRatedProducts: true });
    expect(r.isWhatIf).toBe(true);
    expect(r.totals.ae).toBeGreaterThan(-3522.6);
    expect(r.totals.rsm).toBe(-587.1);
    // The Mega Kiosk given away on the joint deal: (0 − 1,495) × 50%, was × 60% = −897.
    const mega = r.lines.find(l => l.lineItemId === "350508311286")!;
    expect([mega.ae, mega.aeBps]).toEqual([-747.5, 5000]);
    // A recurring platform line keeps its own rate ($1 net against $399 cost, × 60%).
    const platform = r.lines.find(l => l.lineItemId === "351970866929")!;
    expect([platform.ae, platform.aeBps]).toEqual([-238.8, 6000]);
    // The first kiosk keeps its flat rate.
    expect(r.lines.filter(l => l.firstKiosk).every(l => l.aeBps === DEFAULT_COMMISSION_RATES.firstKioskAeBps)).toBe(true);
    // Only one-time hardware figures move.
    const base = november(DEFAULT_COMMISSION_RATES);
    const changed = r.lines.filter((l, i) => l.ae !== base.lines[i].ae);
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.every(l => !l.recurring && l.status === "computed")).toBe(true);
  });

  it("applyToRatedProducts at 60/10 reproduces November (every product is 60/10) but is still a what-if", () => {
    const r = november({ ...DEFAULT_COMMISSION_RATES, applyToRatedProducts: true });
    expect(r.isWhatIf).toBe(true);
    expect([r.totals.ae, r.totals.rsm]).toEqual([-3522.6, -587.1]);
    expect(r.byCompany.map(c => [c.companyId, c.ae, c.rsm])).toEqual(fx.expected.byCompany.map(c => [c.companyId, c.ae, c.rsm]));
  });
});

describe("filterHardwareCommissionReport", () => {
  // Owners, deal types and stages aren't in the export: give them some, by company.
  const owned = fx.lines.map((l, i) => ({
    ...l,
    ownerId: Number(l.companyId) % 2 ? "o1" : "o2",
    ownerName: Number(l.companyId) % 2 ? "Rep One" : "Rep Two",
    dealType: i % 3 ? "newbusiness" : "existingbusiness",
    dealStage: "closedwon",
  }));
  const report = build(fx.adjustments, owned);
  const lineTotals = (lines: ReportLine[]) => [sum(lines.map(l => l.ae ?? 0)), sum(lines.map(l => l.rsm ?? 0))];

  it("no filters changes nothing", () => {
    const f = filterHardwareCommissionReport(report, {});
    expect(f.totals).toEqual(report.totals);
    expect(f.lines).toHaveLength(report.lines.length);
  });

  it("byRep groups by owner and adds up to the totals", () => {
    expect(report.byRep.map(r => r.ownerId)).toEqual(["o1", "o2"]);
    expect(sum(report.byRep.map(r => r.ae))).toBe(report.totals.ae);
    expect(sum(report.byRep.map(r => r.rsm))).toBe(report.totals.rsm);
    const o1 = filterHardwareCommissionReport(report, { ownerIds: ["o1"] });
    expect(o1.byRep.map(r => r.ownerId)).toEqual(["o1"]);
    expect([o1.totals.ae, o1.totals.rsm]).toEqual([report.byRep[0].ae, report.byRep[0].rsm]);
  });

  it("plan filter keeps only that plan's companies and recomputes totals", () => {
    const f = filterHardwareCommissionReport(report, { plans: ["marketing_only"] });
    const exp = fx.expected.byCompany.filter(c => c.plan === "marketing_only");
    expect(f.byCompany.map(c => c.companyId)).toEqual(exp.map(c => c.companyId));
    expect([f.totals.ae, f.totals.rsm]).toEqual([sum(exp.map(c => c.ae)), sum(exp.map(c => c.rsm))]);
    expect([f.totals.ae, f.totals.rsm]).toEqual([15.6 - 597, 2.6 - 99.5]);
  });

  it("category and product filters work per line", () => {
    const boards = filterHardwareCommissionReport(report, { categories: ["menuboard"] });
    expect(boards.lines.every(l => l.productId === "223511653103")).toBe(true);
    expect([boards.totals.ae, boards.totals.rsm]).toEqual(lineTotals(report.lines.filter(l => l.category === "menuboard")));
    const byId = filterHardwareCommissionReport(report, { productIds: ["223511653103"] });
    expect(byId.totals).toEqual(boards.totals);
    const platform = filterHardwareCommissionReport(report, { categories: ["platform"] });
    expect(platform.lines.some(l => l.productId === "335283119838")).toBe(true);
    expect(platform.lines.every(l => l.category === "platform")).toBe(true);
  });

  it("deal type and stage filters", () => {
    const nb = filterHardwareCommissionReport(report, { dealTypes: ["newbusiness"] });
    const eb = filterHardwareCommissionReport(report, { dealTypes: ["existingbusiness"] });
    expect(nb.lines.length + eb.lines.length).toBe(report.lines.length);
    expect(sum([nb.totals.ae, eb.totals.ae])).toBe(report.totals.ae);
    expect(filterHardwareCommissionReport(report, { stages: ["appointmentscheduled"] }).lines).toEqual([]);
  });

  it("kiosk count is a deal property: the three buckets partition the report", () => {
    const k0 = filterHardwareCommissionReport(report, { kioskCount: "0" });
    const k1 = filterHardwareCommissionReport(report, { kioskCount: "1" });
    const k2 = filterHardwareCommissionReport(report, { kioskCount: "2+" });
    expect(k0.lines.length + k1.lines.length + k2.lines.length).toBe(report.lines.length);
    expect(sum([k0.totals.ae, k1.totals.ae, k2.totals.ae])).toBe(report.totals.ae);
    // A deal with a 27" kiosk and a Mega: all of its rows, kiosk or not, are in "2+".
    const deal = report.lines.filter(l => l.dealId === "349206196962");
    expect(k2.lines.filter(l => l.dealId === "349206196962")).toEqual(deal);
    expect(deal.some(l => l.category !== "kiosk")).toBe(true);
  });

  it("hardware units per deal, inclusive bounds; rows without hardware stay with their deal", () => {
    const units = new Map<string, number>();
    for (const l of report.lines) {
      const hw = !l.recurring && !["install", "training", "platform", "other"].includes(l.category);
      units.set(l.dealId, (units.get(l.dealId) ?? 0) + (hw ? l.quantity : 0));
    }
    const f = filterHardwareCommissionReport(report, { minHardwareUnits: 5, maxHardwareUnits: 10 });
    const keep = new Set([...units].filter(([, n]) => n >= 5 && n <= 10).map(([d]) => d));
    expect(keep.size).toBeGreaterThan(0);
    expect(new Set(f.lines.map(l => l.dealId))).toEqual(keep);
    expect(f.lines).toEqual(report.lines.filter(l => keep.has(l.dealId)));
    expect(f.totals.dealCount).toBe(keep.size);
  });

  it("filters combine, and company metadata survives", () => {
    const f = filterHardwareCommissionReport(report, { plans: ["all_in_one"], categories: ["kiosk"], ownerIds: ["o1"] });
    expect(f.lines.length).toBeGreaterThan(0);
    expect(f.lines.every(l => l.plan === "all_in_one" && l.category === "kiosk" && l.ownerId === "o1")).toBe(true);
    const waived = f.byCompany.find(c => c.companyId === SEPT_WAIVED)!;
    expect(waived.waiver?.reason).toBe("signed Sept, hardware free");
    expect(f.isWhatIf).toBe(false);
  });
});

describe("exclude_rep", () => {
  // The fixture has no owners: give some lines to rep 1001 and others (same company) to rep 1002.
  const base = build().lines;
  const target = base.find(l => l.ae !== null && l.ae !== 0)!;
  const sameCompany = fx.lines.filter(l => l.companyId === target.companyId);
  const mine = new Set(sameCompany.slice(0, 1).map(l => l.lineItemId));
  const otherCompany = fx.lines.find(l => l.companyId !== target.companyId)!;
  mine.add(otherCompany.lineItemId);
  const owned = fx.lines.map(l => ({ ...l, ownerId: mine.has(l.lineItemId) ? "1001" : "1002", ownerName: mine.has(l.lineItemId) ? "Rep One" : "Rep Two" }));
  const adjs: CommissionAdjustment[] = [...fx.adjustments, { kind: "exclude_rep", ownerId: "1001", ownerName: "Rep One", reason: "Left" }];
  const before = build(fx.adjustments, owned);
  const after = build(adjs, owned);

  it("drops exactly that rep's lines and the totals fall by their sum", () => {
    const dropped = before.lines.filter(l => l.ownerId === "1001");
    expect(dropped.length).toBeGreaterThan(0);
    expect(after.lines.some(l => l.ownerId === "1001")).toBe(false);
    expect(after.lines.length).toBe(before.lines.length - dropped.length);
    expect(after.totals.ae).toBeCloseTo(before.totals.ae - sum(dropped.map(l => l.ae ?? 0)), 2);
    expect(after.totals.rsm).toBeCloseTo(before.totals.rsm - sum(dropped.map(l => l.rsm ?? 0)), 2);
    expect(after.byRep.some(r => r.ownerId === "1001")).toBe(false);
  });

  it("reports the exclusion with what the lines would have earned", () => {
    const dropped = before.lines.filter(l => l.ownerId === "1001");
    expect(after.excludedReps).toEqual([{
      ownerId: "1001", ownerName: "Rep One", reason: "Left", lineCount: dropped.length,
      ae: sum(dropped.map(l => l.ae ?? 0)), rsm: sum(dropped.map(l => l.rsm ?? 0)),
    }]);
    expect(before.excludedReps).toEqual([]);
  });

  it("keeps a mixed company with the other rep's lines only", () => {
    const rest = after.lines.filter(l => l.companyId === target.companyId);
    expect(rest.length).toBe(sameCompany.length - 1);
    expect(after.byCompany.some(c => c.companyId === target.companyId)).toBe(true);
  });

  it("drops a company whose every line belongs to the rep, with no warning for an unmatched rep", () => {
    const all = build([{ kind: "exclude_rep", ownerId: "1002", ownerName: "Rep Two", reason: "x" }, { kind: "exclude_rep", ownerId: "9", ownerName: "Nobody", reason: "x" }], owned);
    expect(all.lines.every(l => l.ownerId === "1001")).toBe(true);
    expect(all.byCompany.every(c => linesOf(all, c.companyId).length > 0)).toBe(true);
    expect(all.warnings.some(w => w.message.includes("exclude_rep"))).toBe(false);
  });

  it("is kept by the filter", () => {
    expect(filterHardwareCommissionReport(after, { ownerIds: ["1002"] }).excludedReps).toEqual(after.excludedReps);
  });
});

describe("live-shaped input", () => {
  // The fixture has `recurring: null` on every line (the plan read from the
  // catalog); the live loader always sends true/false from the line's own
  // billing fields. Same lines, live-shaped, must give the same report.
  it("recurring as true/false from the line gives the reviewed totals", () => {
    const freq = new Map(fx.catalog.map(p => [p.hubspotProductId, p.billingFrequency]));
    const live = fx.lines.map(l => ({ ...l, recurring: (freq.get(l.productId ?? "") ?? "one_time") !== "one_time" }));
    const r = build(fx.adjustments, live);
    expect(r.totals.ae).toBe(-3522.6);
    expect(r.totals.rsm).toBe(-587.1);
    expect(r.lines.map(l => [l.key, l.ae, l.rsm, l.status])).toEqual(report().lines.map(l => [l.key, l.ae, l.rsm, l.status]));
  });

  // A platform line HubSpot holds without a billing frequency reads one-time.
  // It is labelled "computed" rather than "computed_recurring", but earns the
  // same dollars (same formula, no floor either way).
  it("a platform line flagged one-time earns what it would as recurring", () => {
    const platform = fx.lines.find(l => l.productId === "335283119838" && l.netPrice > 0)!;
    const r = build([], [{ ...platform, recurring: false }]);
    const asRecurring = build([], [{ ...platform, recurring: true }]);
    expect([r.lines[0].ae, r.lines[0].rsm]).toEqual([asRecurring.lines[0].ae, asRecurring.lines[0].rsm]);
  });

  it("deals with no company are calculated one by one, never pooled", () => {
    const [a, b] = [...new Set(fx.lines.map(l => l.companyId))]
      .filter(id => fx.adjustments.every(x => !("companyId" in x) || x.companyId !== id))
      .map(id => fx.lines.filter(l => l.companyId === id))
      .filter(rows => new Set(rows.map(r => r.dealId)).size === 1)
      .slice(0, 2);
    const orphan = (rows: ReportLineInput[]) => rows.map(l => ({ ...l, companyId: `no-company:${l.dealId}`, companyName: "(no company on deal)" }));
    const separate = build([], [...a, ...b]);
    const orphaned = build([], [...orphan(a), ...orphan(b)]);
    expect(orphaned.totals.ae).toBe(separate.totals.ae);
    expect(orphaned.totals.companyCount).toBe(2);
    expect(orphaned.warnings.filter(w => w.code === "no_company")).toHaveLength(2);
  });
});

const report = () => build();
