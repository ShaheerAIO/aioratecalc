// Types for the admin "Hardware Commissions" report (lib/commissionReport.ts).
// The math lives there; this file is shapes only, plus the two lists the
// filter UI needs to offer its choices.

/** One HubSpot line item, as the report reads it. */
export type ReportLineInput = {
  companyId: string; companyName: string;
  dealId: string; dealName: string | null;
  dealType: string | null; dealStage: string | null; dealClosedWon: boolean;
  closeDate: string | null;           // ISO date of the date field the admin filtered on
  ownerId: string | null; ownerName: string | null;  // deal owner = AE
  lineItemId: string; name: string; productId: string | null;
  unitPrice: number; quantity: number; netPrice: number; discountPct: number | null;
  recurring: boolean | null;          // true when the line has a recurring billing period
};

export type PlanKey = "order_pay_only" | "all_in_one" | "marketing_only" | "marketing_partial";

export type CommissionAdjustment =
  | { kind: "waive_company"; companyId: string; reason: string; scope: "hardware" | "hardware_and_platform" }
  | { kind: "waive_line"; lineItemId: string; reason: string }
  | { kind: "plan_override"; companyId: string; plan: PlanKey }
  | { kind: "exclude_company"; companyId: string; reason: string }
  | { kind: "exclude_rep"; ownerId: string; ownerName: string; reason: string }
  | { kind: "flag"; companyId: string; note: string };

/**
 * The rates `lineHardwareCommission` hard-codes, in basis points. "Default" is
 * what HARDWARE WITH NO RATE OF ITS OWN earns (60/10 today); a product that
 * carries its own rate in HubSpot keeps it — unless `applyToRatedProducts`,
 * which puts the default rates on every one-time hardware line (not platform,
 * install/training or pre-auth). The first kiosk's flat rate is 45/5.
 */
export type CommissionRates = {
  defaultAeBps: number; defaultRsmBps: number; firstKioskAeBps: number; firstKioskRsmBps: number;
  applyToRatedProducts: boolean;
};

export const PRODUCT_CATEGORIES = [
  "kiosk", "pos", "cfd", "kds", "printer", "drawer", "terminal", "menuboard", "wifi", "tablet",
  "install", "training", "platform", "other",
] as const;
export type ProductCategory = (typeof PRODUCT_CATEGORIES)[number];

export const PLAN_LABELS: Record<PlanKey, string> = {
  all_in_one: "All-in-One",
  order_pay_only: "Order & Pay",
  marketing_only: "Marketing Only",
  marketing_partial: "Marketing Partial Ordering",
};

/** Why a row produced the figure it did, or none. `reason` on the row is the readable form. */
export type ReportLineStatus =
  /** Hardware, (net − cost × qty) × rate. Can be negative. */
  | "computed"
  /** The company's first kiosk: one unit at the flat first-kiosk rate, floored at 0. */
  | "computed_first_kiosk"
  /** A recurring line with a cost and a rate: one billing period's net, no floor (outside EasyOB's one-time rule). */
  | "computed_recurring"
  /** A kit, the plan, or a $0 install/training covers it. Earns nothing. */
  | "included"
  /** Never a sale: the pre-auth, the rate disclosure, the $0 QSR Kit SKU. */
  | "not_commissionable"
  /** Recurring, and the product carries no rate. */
  | "recurring_no_rate"
  /** No Cost to Rep on the product. Commission is BLANK (null), never 0. */
  | "no_cost"
  /** Cost on file but no rate, and not hardware (so no default either). */
  | "no_rate"
  /** An admin waiver: AE and RSM exactly 0. */
  | "waived"
  /** The line item has no product id. */
  | "unmatched"
  /** The product id is not in the catalog the report was given. */
  | "not_in_catalog";

/** One output row. A line item a kit or the first kiosk covers only part of is split into several rows. */
export type ReportLine = {
  /** Unique per row: the line item id, with "#2", "#3" … on the later rows of a split. */
  key: string;
  companyId: string; companyName: string;
  dealId: string; dealName: string | null; dealType: string | null; dealStage: string | null; dealClosedWon: boolean;
  closeDate: string | null;
  ownerId: string | null; ownerName: string | null;
  lineItemId: string; name: string; productId: string | null;
  unitPrice: number;
  /** This row's quantity (the whole line's unless split). */
  quantity: number;
  /** This row's net (the line's net split by quantity when split). */
  netPrice: number;
  discountPct: number | null;
  /** Whether the report treated the line as recurring. */
  recurring: boolean;
  plan: PlanKey;
  category: ProductCategory;
  status: ReportLineStatus;
  /** Readable status, e.g. "included (QSR Kit)", "waived — signed Sept, hardware free". */
  reason: string;
  /** The kit or plan that covers it, when status is "included" because of one. */
  includedBy: string | null;
  costToRep: number | null;
  /** Effective rates used, in basis points (null where none applies). */
  aeBps: number | null;
  rsmBps: number | null;
  /** Dollars, rounded to cents. null = no figure (unknown or not applicable), which is not 0. */
  ae: number | null;
  rsm: number | null;
  splitNote: string | null;
  firstKiosk: boolean;
};

export type CompanyTotal = {
  companyId: string;
  companyName: string;
  plan: PlanKey;
  planSource: "inferred" | "override";
  planReason: string;
  dealCount: number;
  lineCount: number;
  ae: number;
  rsm: number;
  noCostLines: number;
  waiver: { reason: string; scope: "hardware" | "hardware_and_platform" } | null;
  flags: string[];
};

export type RepTotal = {
  ownerId: string | null;
  ownerName: string | null;
  companyCount: number;
  dealCount: number;
  lineCount: number;
  ae: number;
  rsm: number;
  noCostLines: number;
};

export type ReportTotals = {
  ae: number;
  rsm: number;
  companyCount: number;
  dealCount: number;
  lineCount: number;
  noCostLines: number;
};

/** companyId prefix for a deal with no company: `no-company:<dealId>`, one per deal. */
export const NO_COMPANY_PREFIX = "no-company:";

export type ReportWarningCode =
  | "no_company"
  | "plan_ambiguous"
  | "no_product"
  | "not_in_catalog"
  | "bad_quantity"
  | "net_mismatch"
  | "legacy_bundle_without_kit"
  | "adjustment_unmatched";

export type ReportWarning = { code: ReportWarningCode; message: string; companyId?: string; lineItemId?: string };

export type ExcludedCompany = { companyId: string; companyName: string; reason: string; lineCount: number };

export type CommissionReport = {
  lines: ReportLine[];
  byCompany: CompanyTotal[];
  byRep: RepTotal[];
  totals: ReportTotals;
  warnings: ReportWarning[];
  excluded: ExcludedCompany[];
  /** Deal owners who never earn commission; ae/rsm are what their lines would have earned (information only). */
  excludedReps: Array<{ ownerId: string; ownerName: string; reason: string; lineCount: number; ae: number; rsm: number }>;
  rates: CommissionRates;
  /** True when `rates` differ from today's constants: the figures are a what-if, not what is owed. */
  isWhatIf: boolean;
};

/** Every field optional; an empty array or an absent field means "don't filter on this". */
export type ReportFilters = {
  dealTypes?: string[];
  plans?: PlanKey[];
  stages?: string[];
  ownerIds?: string[];
  categories?: ProductCategory[];
  productIds?: string[];
  /** One-time hardware units on the DEAL (every row of it, before other filters), inclusive. */
  minHardwareUnits?: number;
  maxHardwareUnits?: number;
  /** One-time kiosks on the DEAL. */
  kioskCount?: "0" | "1" | "2+";
};
