"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  getMaxDiscountPercent, getQuoteLimits, updateMaxDiscountPercentAction, updateQuoteLimitsAction,
} from "@/lib/actions/pricing";
import { listQuotableProductsAction } from "@/lib/actions/catalog";
import { kitFor, kitProductIds } from "@/lib/quotePackages";
import {
  DEFAULT_DISCOUNT_CAPS, DEFAULT_INCLUDED_PRODUCTS, DEFAULT_MAX_DISCOUNT_PERCENT, DEFAULT_UNIT_CAPS, INCLUDED_SERVICE_PRODUCTS,
  MAX_BILLING_DELAY_DAYS, NEVER_DISCOUNTED_PRODUCT_IDS, PAYROLL_PRODUCT_ID, PLATFORM_PRODUCTS,
  PRE_AUTH_PRODUCT, QUOTE_TYPES, SOFTWARE_LICENSE_PRODUCT, defaultHiddenProducts, hiddenProductsOf,
  includedProductsOf, isAllowedForQuoteType, isPickable, nonDiscountableOf, type QuoteLimits,
} from "@/lib/quoting";
import type { CatalogProduct, QuoteType } from "@/types/merchant";
import styles from "./quote-limits.module.css";

/**
 * Everything an admin sets about what a rep may put on a quote without
 * asking: how many of each product, which plans offer it, how far it may be
 * discounted, and how long billing may be delayed.
 *
 * The discount control is one three-way choice stored in two fields:
 *   None     ⇔ the id is in `nonDiscountable`
 *   Any      ⇔ `discountCaps[id] === 100`
 *   Up to X% ⇔ `discountCaps[id] = X`; no entry means the default max
 *              discount (`margin_policy.maxDiscountPercent`).
 *
 * The product list comes from the live catalog. A cap SAVED against a product
 * since retired is kept rather than dropped — silently discarding policy
 * because a catalog read failed is how every cap disappears on a bad
 * afternoon. Those rows are listed under Retired by their raw id.
 */

/** Short pill labels for the plans. */
const PLAN_SHORT: Record<QuoteType, string> = {
  all_in_one: "AiO", order_pay_only: "O&P", marketing_partial: "MPO", marketing_only: "Mktg",
};
/** A plan's kit products are always offered on it (ProductConfigurator's `selectable`), so they can't be hidden. */
const KIT_IDS = Object.fromEntries(
  QUOTE_TYPES.map(t => { const k = kitFor(t.id); return [t.id, k ? kitProductIds(k) : []]; })
) as Record<QuoteType, string[]>;

type SectionKey = "plan" | "auto" | "hardware" | "software" | "retired";
const SECTIONS: Array<{ key: SectionKey; title: string; caption: string }> = [
  { key: "plan", title: "Plan fees", caption: "Added automatically, one per plan." },
  { key: "auto", title: "Added automatically", caption: "Put on the quote by the rest of what's on it." },
  { key: "hardware", title: "Hardware", caption: "Picked by the rep." },
  { key: "software", title: "Software & services", caption: "Recurring add-ons." },
  { key: "retired", title: "Retired", caption: "No longer sold. Hidden on every plan." },
];

const PLAN_FEES = QUOTE_TYPES.map(t => PLATFORM_PRODUCTS[t.id]);
const AUTO_ADDED = [...INCLUDED_SERVICE_PRODUCTS, SOFTWARE_LICENSE_PRODUCT, PRE_AUTH_PRODUCT];

type Row = {
  id: string;
  name: string;
  section: SectionKey;
  product: CatalogProduct | null;
  /** auto: the quote decides where it lands. plans: toggled per plan. payroll: nothing to set. */
  kind: "plan" | "auto" | "plans" | "payroll";
};

type Mode = "none" | "upto" | "any";
type Settings = { limits: QuoteLimits; maxDiscount: number };
type Filter = "all" | "changed" | "hidden" | "free" | "approval";
/** A plan pill's three states: offered, offered with one unit at $0, or not offered. */
type Offer = "shown" | "free" | "hidden";
const NEXT_OFFER: Record<Offer, Offer> = { shown: "free", free: "hidden", hidden: "shown" };

const canCarry = (row: Row, plan: QuoteType) =>
  !!row.product && isPickable(row.product) && isAllowedForQuoteType(row.product, plan);
const isKit = (row: Row, plan: QuoteType) => canCarry(row, plan) && KIT_IDS[plan].includes(row.id);
/** The plans an admin can actually hide this row from. */
const toggleable = (row: Row) => QUOTE_TYPES.filter(t => canCarry(row, t.id) && !isKit(row, t.id)).map(t => t.id);
const hiddenOn = (row: Row, hidden: Record<string, string[]>) =>
  toggleable(row).filter(p => (hidden[row.id] ?? []).includes(p));
/** The plans this row is free on. Hidden wins over free. */
const freeOn = (row: Row, included: Record<string, string[]>, hidden: Record<string, string[]>) =>
  row.kind !== "plans" ? [] : toggleable(row).filter(p =>
    (included[row.id] ?? []).includes(p) && !(hidden[row.id] ?? []).includes(p));

const discountOf = (limits: QuoteLimits, id: string): { mode: Mode; pct: number | null } => {
  if ((limits.nonDiscountable ?? []).includes(id)) return { mode: "none", pct: null };
  const cap = limits.discountCaps[id] ?? null;
  return cap === 100 ? { mode: "any", pct: null } : { mode: "upto", pct: cap };
};

const defaultDiscountOf = (id: string): { mode: Mode; pct: number | null } => {
  if (NEVER_DISCOUNTED_PRODUCT_IDS.includes(id)) return { mode: "none", pct: null };
  const cap = DEFAULT_DISCOUNT_CAPS[id] ?? null;
  return cap === 100 ? { mode: "any", pct: null } : { mode: "upto", pct: cap };
};

/** Everything settable on a row, as one comparable string. */
const rowKey = (row: Row, cap: number | undefined, hidden: string[], free: string[], d: { mode: Mode; pct: number | null }) =>
  row.kind === "payroll" ? "" : JSON.stringify([row.kind === "plan" ? null : cap ?? null, hidden, free, d.mode, d.pct]);
const keyOf = (row: Row, limits: QuoteLimits) =>
  rowKey(row, limits.unitCaps[row.id], hiddenOn(row, limits.hiddenProducts ?? {}),
    freeOn(row, limits.includedProducts ?? {}, limits.hiddenProducts ?? {}), discountOf(limits, row.id));
const aioKeyOf = (row: Row) =>
  rowKey(row, DEFAULT_UNIT_CAPS[row.id], hiddenOn(row, defaultHiddenProducts(false)),
    freeOn(row, DEFAULT_INCLUDED_PRODUCTS, defaultHiddenProducts(false)), defaultDiscountOf(row.id));

function buildRows(catalog: CatalogProduct[], saved: QuoteLimits): Row[] {
  const byId = new Map(catalog.map(p => [p.hubspotProductId, p]));
  const fixed = (list: ReadonlyArray<{ name: string; hubspotProductId: string }>, section: SectionKey, kind: Row["kind"]): Row[] =>
    list.map(p => ({
      id: p.hubspotProductId,
      name: byId.get(p.hubspotProductId)?.name.trim() ?? p.name,
      section,
      kind,
      product: byId.get(p.hubspotProductId) ?? null,
    }));
  const rows = [...fixed(PLAN_FEES, "plan", "plan"), ...fixed(AUTO_ADDED, "auto", "auto")];

  const picked: Row[] = catalog
    .filter(p => isPickable(p) && p.hubspotProductId !== PAYROLL_PRODUCT_ID)
    .map(p => {
      const row: Row = {
        id: p.hubspotProductId, name: p.name.trim(), product: p, kind: "plans",
        section: p.productType === "inventory" ? "hardware" : "software",
      };
      // Grouped by what is SAVED, so a row doesn't jump into Retired mid-edit.
      const offered = QUOTE_TYPES.some(t =>
        canCarry(row, t.id) && (isKit(row, t.id) || !(saved.hiddenProducts?.[row.id] ?? []).includes(t.id)));
      return offered ? row : { ...row, section: "retired" as const };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  rows.push(...picked);

  if (byId.has(PAYROLL_PRODUCT_ID)) {
    rows.push({
      id: PAYROLL_PRODUCT_ID, name: byId.get(PAYROLL_PRODUCT_ID)!.name.trim(),
      section: "software", kind: "payroll", product: byId.get(PAYROLL_PRODUCT_ID)!,
    });
  }

  const listed = new Set(rows.map(r => r.id));
  const orphans = [...new Set([...Object.keys(saved.unitCaps), ...Object.keys(saved.discountCaps)])]
    .filter(id => !byId.has(id) && !listed.has(id));
  rows.push(...orphans.map((id): Row => ({
    id, name: `Not in the catalog · ${id}`, section: "retired", kind: "plans", product: null,
  })));
  return rows;
}

const PRICE_SUFFIX: Record<CatalogProduct["billingFrequency"], string> = {
  one_time: "", weekly: "/wk", biweekly: "/2 wks", monthly: "/mo", quarterly: "/qtr",
  per_six_months: "/6 mos", annually: "/yr", per_two_years: "/2 yrs", per_three_years: "/3 yrs",
  per_four_years: "/4 yrs", per_five_years: "/5 yrs",
};
const priceLabel = (p: CatalogProduct) =>
  `$${p.price.toLocaleString("en-US", { maximumFractionDigits: 2 })}${PRICE_SUFFIX[p.billingFrequency] ?? ""}`;

const LockIcon = () => (
  <svg viewBox="0 0 10 12" aria-hidden="true" className={styles.lockIcon}>
    <path d="M2 5V3.5a3 3 0 0 1 6 0V5h1v7H1V5zm1.5 0h3V3.5a1.5 1.5 0 0 0-3 0z" />
  </svg>
);

export default function QuoteLimitsSettingsPage() {
  const [limits, setLimits] = useState<QuoteLimits | null>(null);
  const [maxDiscount, setMaxDiscount] = useState<number>(DEFAULT_MAX_DISCOUNT_PERCENT);
  // What is stored: the baseline for the change count, Discard, and whether
  // Save needs to write the default discount at all.
  const [savedLimits, setSavedLimits] = useState<QuoteLimits | null>(null);
  const [savedMaxDiscount, setSavedMaxDiscount] = useState<number>(DEFAULT_MAX_DISCOUNT_PERCENT);
  const [catalog, setCatalog] = useState<CatalogProduct[]>([]);
  const [loadError, setLoadError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [retiredOpen, setRetiredOpen] = useState(false);

  useEffect(() => {
    // The visibility, free and can't-discount lists are resolved here, so the page
    // shows (and on Save stores) the defaults in code when nothing is saved yet.
    getQuoteLimits()
      .then(l => {
        const resolved = {
          ...l, hiddenProducts: hiddenProductsOf(l), includedProducts: includedProductsOf(l),
          nonDiscountable: [...nonDiscountableOf(l)],
        };
        setLimits(resolved);
        setSavedLimits(resolved);
      })
      .catch(() => setLoadError("Could not load the saved limits"));
    getMaxDiscountPercent()
      .then(n => { setMaxDiscount(n); setSavedMaxDiscount(n); })
      .catch(() => setLoadError("Could not load the discount cap"));
    listQuotableProductsAction()
      .then(res => {
        setCatalog(res.all);
        if (res.error) setLoadError(res.error);
      })
      .catch(() => setLoadError("Could not load the product catalog"));
  }, []);

  if (!limits || !savedLimits) {
    return <div className={styles.loading}>{loadError || "Loading…"}</div>;
  }

  const rows = buildRows(catalog, savedLimits);
  const hidden = limits.hiddenProducts ?? {};

  const edit = (change: (prev: QuoteLimits) => QuoteLimits) => {
    setJustSaved(false);
    setLimits(prev => prev && change(prev));
  };

  const setCap = (id: string, raw: string) => edit(prev => {
    const unitCaps = { ...prev.unitCaps };
    const n = raw.trim() === "" ? null : Math.floor(Number(raw));
    // Blank is how a cap is REMOVED — a cap of 0 would refuse every quote
    // carrying the product.
    if (n === null || !Number.isFinite(n) || n < 1) delete unitCaps[id];
    else unitCaps[id] = n;
    return { ...prev, unitCaps };
  });

  /** `cap` undefined = use the default max discount. */
  const setDiscount = (id: string, none: boolean, cap?: number) => edit(prev => {
    const discountCaps = { ...prev.discountCaps };
    if (cap === undefined) delete discountCaps[id];
    else discountCaps[id] = cap;
    const list = (prev.nonDiscountable ?? []).filter(x => x !== id);
    return { ...prev, discountCaps, nonDiscountable: none ? [...list, id] : list };
  });

  const setPct = (id: string, raw: string) => {
    const n = raw.trim() === "" ? undefined : Math.floor(Number(raw));
    setDiscount(id, false, n === undefined || !Number.isFinite(n) ? undefined : Math.min(100, Math.max(0, n)));
  };

  /** `map` with `plan` added to or removed from the list under `id`. */
  const withPlan = <T extends string>(map: Record<string, T[]>, id: string, plan: T, on: boolean) => {
    const next = { ...map };
    const plans = (next[id] ?? []).filter(p => p !== plan);
    if (on) plans.push(plan);
    if (plans.length) next[id] = plans;
    else delete next[id];
    return next;
  };

  const setOffer = (id: string, plan: QuoteType, offer: Offer) => edit(prev => ({
    ...prev,
    hiddenProducts: withPlan(prev.hiddenProducts ?? {}, id, plan, offer === "hidden"),
    includedProducts: withPlan(prev.includedProducts ?? {}, id, plan, offer === "free"),
  }));

  const reset = (row: Row) => {
    const d = defaultDiscountOf(row.id);
    setDiscount(row.id, d.mode === "none", d.mode === "any" ? 100 : d.pct ?? undefined);
    if (row.kind === "plan") return;
    setCap(row.id, String(DEFAULT_UNIT_CAPS[row.id] ?? ""));
    if (row.kind !== "plans") return;
    edit(prev => {
      const hiddenProducts = { ...(prev.hiddenProducts ?? {}) };
      const def = defaultHiddenProducts(false)[row.id];
      if (def) hiddenProducts[row.id] = def;
      else delete hiddenProducts[row.id];
      const includedProducts = { ...(prev.includedProducts ?? {}) };
      const free = DEFAULT_INCLUDED_PRODUCTS[row.id];
      if (free) includedProducts[row.id] = free;
      else delete includedProducts[row.id];
      return { ...prev, hiddenProducts, includedProducts };
    });
  };

  const isChanged = (row: Row) => keyOf(row, limits) !== aioKeyOf(row);
  const needsApproval = (row: Row) => {
    if (row.kind === "payroll") return false;
    const d = discountOf(limits, row.id);
    return (row.kind !== "plan" && limits.unitCaps[row.id] !== undefined)
      || (d.mode === "upto" && (d.pct ?? maxDiscount) < 100);
  };
  const filters: Array<{ key: Filter; label: string; match: (row: Row) => boolean }> = [
    { key: "all", label: "All", match: () => true },
    { key: "changed", label: "Changed from AIO default", match: isChanged },
    { key: "hidden", label: "Hidden on a plan", match: row => hiddenOn(row, hidden).length > 0 },
    { key: "free", label: "Free on a plan", match: row => freeOn(row, limits.includedProducts ?? {}, hidden).length > 0 },
    { key: "approval", label: "Needs approval", match: needsApproval },
  ];
  const match = filters.find(f => f.key === filter)!.match;
  const search = query.trim().toLowerCase();
  const shown = rows.filter(row => match(row) && row.name.toLowerCase().includes(search));

  const changes =
    rows.filter(row => keyOf(row, limits) !== keyOf(row, savedLimits)).length +
    Number(maxDiscount !== savedMaxDiscount) +
    Number(limits.maxBillingDelayDays !== savedLimits.maxBillingDelayDays);

  const discard = () => {
    setLimits(savedLimits);
    setMaxDiscount(savedMaxDiscount);
    setSaveError("");
    setJustSaved(false);
  };

  const save = async () => {
    setSaving(true);
    setSaveError("");
    try {
      if (maxDiscount !== savedMaxDiscount) {
        await updateMaxDiscountPercentAction(maxDiscount);
        setSavedMaxDiscount(maxDiscount);
      }
      await updateQuoteLimitsAction(limits);
      setSavedLimits(limits);
      setJustSaved(true);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Could not save the limits");
    } finally {
      setSaving(false);
    }
  };

  const plansCell = (row: Row) => {
    if (row.kind !== "plans") return <div className={styles.auto}>Auto</div>;
    return (
      <div className={styles.plans}>
        {QUOTE_TYPES.map(t => {
          if (!canCarry(row, t.id)) {
            return (
              <button key={t.id} type="button" className={`${styles.pill} ${styles.pillNa}`}
                title="This plan can't carry it" aria-label={`${row.name}: ${t.label} can't carry it`} aria-disabled="true">
                —
              </button>
            );
          }
          if (isKit(row, t.id)) {
            return (
              <button key={t.id} type="button" className={`${styles.pill} ${styles.pillKit}`}
                title="Part of this plan's kit" aria-label={`${row.name} is part of the ${t.label} kit`} aria-disabled="true">
                <LockIcon />{PLAN_SHORT[t.id]}
              </button>
            );
          }
          const offer: Offer = (hidden[row.id] ?? []).includes(t.id) ? "hidden"
            : (limits.includedProducts?.[row.id] ?? []).includes(t.id) ? "free" : "shown";
          const next = NEXT_OFFER[offer];
          const label = `${row.name}: ${offer} on ${PLAN_SHORT[t.id]} — click to ${
            next === "free" ? "make it free" : next === "hidden" ? "hide" : "show"}`;
          return (
            <button key={t.id} type="button" aria-pressed={offer !== "hidden"}
              className={offer === "free" ? `${styles.pill} ${styles.pillFree}` : styles.pill}
              title={label} aria-label={label} onClick={() => setOffer(row.id, t.id, next)}>
              {PLAN_SHORT[t.id]}{offer === "free" && " $0"}
            </button>
          );
        })}
      </div>
    );
  };

  const discountCell = (row: Row) => {
    const d = discountOf(limits, row.id);
    const pct = d.pct ?? maxDiscount;
    const sentence = d.mode === "none" ? "Reps can't discount this."
      : d.mode === "any" ? "Any discount, no approval."
      : pct >= 100 ? "Reps can take up to 100% off, no approval."
      : `Reps can take up to ${pct}% off; more needs approval.`;
    return (
      <div className={styles.disc}>
        <div className={styles.seg} role="group" aria-label={`Discount for ${row.name}`}>
          <button type="button" aria-pressed={d.mode === "none"} onClick={() => setDiscount(row.id, true)}>None</button>
          <span className={styles.upto} data-on={d.mode === "upto"}>
            <button type="button" aria-pressed={d.mode === "upto"}
              onClick={() => { if (d.mode !== "upto") setDiscount(row.id, false); }}>
              Up to
            </button>
            <input
              type="number" step="1" min="0" max="100"
              value={d.mode === "upto" ? d.pct ?? "" : ""}
              placeholder={`${maxDiscount} (default)`}
              onChange={e => setPct(row.id, e.target.value)}
              aria-label={`Maximum discount percent for ${row.name}`}
            />
            %
          </span>
          <button type="button" aria-pressed={d.mode === "any"} onClick={() => setDiscount(row.id, false, 100)}>Any</button>
        </div>
        <div className={styles.line}>{sentence}</div>
      </div>
    );
  };

  const rowView = (row: Row) => {
    const changed = isChanged(row);
    return (
      <div key={row.id} className={styles.row}>
        <div>
          <div className={styles.name}>
            {changed && <span className={styles.dot} title="Changed from AIO default" />}
            {row.name}
          </div>
          <div className={styles.meta}>
            {row.product && <span className={styles.muted}>{priceLabel(row.product)}</span>}
            {(row.kind === "plan" || row.kind === "auto") && <span className={styles.tag}>Auto-added</span>}
            {QUOTE_TYPES.some(t => isKit(row, t.id)) && <span className={styles.tag}>In a kit</span>}
            {row.section === "retired" && <span className={styles.tag}>Retired</span>}
            {changed && (
              <button type="button" className={styles.reset} aria-label={`Reset ${row.name} to the AIO default`}
                onClick={() => reset(row)}>
                Reset
              </button>
            )}
          </div>
        </div>
        {row.kind === "payroll" ? (
          <div className={styles.locked}><LockIcon /> Billed separately — always 100% off on the quote</div>
        ) : (
          <>
            {plansCell(row)}
            {row.kind === "plan" ? <div /> : (
              <div>
                <input
                  type="number" step="1" min="1"
                  className={styles.capInput}
                  value={limits.unitCaps[row.id] ?? ""}
                  placeholder="No cap"
                  onChange={e => setCap(row.id, e.target.value)}
                  aria-label={`Maximum quantity of ${row.name} on one quote`}
                />
                {limits.unitCaps[row.id] !== undefined && <div className={styles.note}>Over this needs approval</div>}
              </div>
            )}
            {discountCell(row)}
          </>
        )}
      </div>
    );
  };

  return (
    <div className={styles.page}>
      <div className={styles.wrap}>
        <Link href="/admin" className={styles.back}>← Back to Admin</Link>
        <h1 className={styles.title}>Quote Rules</h1>
        <p className={styles.subtitle}>
          What a rep can put on a quote, and what needs admin approval before it can be sent. Sent
          quotes become HubSpot documents that can&apos;t be edited.
        </p>

        <div className={`${styles.card} ${styles.pad}`}>
          <h2 className={styles.h2}>Defaults</h2>
          <div className={styles.defaults}>
            <div>
              <label className={styles.label} htmlFor="default-discount">Default max discount (%)</label>
              <input
                id="default-discount"
                type="number" step="1" min="0" max="100"
                className={styles.numInput}
                value={maxDiscount}
                onChange={e => {
                  setJustSaved(false);
                  setMaxDiscount(Math.min(100, Math.max(0, Math.floor(Number(e.target.value) || 0))));
                }}
              /> %
              <p className={styles.muted}>Used by any product set to &quot;Up to&quot; the default.</p>
            </div>
            <div>
              <label className={styles.label} htmlFor="delay">Maximum billing delay (days)</label>
              <input
                id="delay"
                type="number" step="1" min="1" max={MAX_BILLING_DELAY_DAYS}
                className={styles.numInput}
                value={limits.maxBillingDelayDays}
                onChange={e => edit(prev => ({ ...prev, maxBillingDelayDays: Math.floor(Number(e.target.value) || 0) }))}
              /> days
              <p className={styles.muted}>
                Up to {MAX_BILLING_DELAY_DAYS}. A quote that delays billing past this is refused.
              </p>
            </div>
          </div>
        </div>

        <details className={`${styles.card} ${styles.pad} ${styles.help}`}>
          <summary>How these rules work</summary>
          <dl>
            <dt>Approval</dt>
            <dd>The quote waits for an admin to approve it before it can be sent.</dd>
            <dt>Unit cap</dt>
            <dd>The most of a product one quote carries without approval. Going over it needs approval. Blank means no cap.</dd>
            <dt>Discount</dt>
            <dd>None stops reps discounting. Up to sets how far they go alone; more needs approval. Any allows every discount.</dd>
            <dt>Plan lines</dt>
            <dd>Each plan adds its own fee line. You can&apos;t choose where it appears, but you can set how it&apos;s discounted.</dd>
            <dt>Offered on</dt>
            <dd>Filled: reps can add it. Lock: part of that plan&apos;s kit, so always offered. Dash: that plan can&apos;t carry it. Hiding a product leaves existing quotes alone.</dd>
            <dt>Changed dot</dt>
            <dd>The row differs from the AIO default. Reset puts it back.</dd>
          </dl>
        </details>

        {loadError && <div className={styles.notice}>{loadError}</div>}

        <div className={styles.toolbar}>
          <input type="search" className={styles.search} value={query} onChange={e => setQuery(e.target.value)}
            placeholder="Search products" aria-label="Search products" />
          {filters.map(f => (
            <button key={f.key} type="button" className={styles.chip} aria-pressed={filter === f.key}
              onClick={() => setFilter(f.key)}>
              {f.label} {rows.filter(f.match).length}
            </button>
          ))}
        </div>
        <p className={styles.muted}>
          Plan pills, click to change: Shown (reps can add it) → Free (1 included at $0) → Hidden.
        </p>

        {SECTIONS.map(section => {
          const list = shown.filter(row => row.section === section.key);
          if (!list.length) return null;
          const heading = (
            <>
              <h2 className={styles.h2}>{section.title}</h2> <span className={styles.muted}>{list.length}</span>
              <p className={styles.muted}>{section.caption}</p>
            </>
          );
          const body = (
            <>
              <div className={styles.colhead}>
                <span>Product</span><span>Offered on</span><span>Unit cap</span><span>Discount</span>
              </div>
              {list.map(rowView)}
            </>
          );
          if (section.key !== "retired") {
            return (
              <section key={section.key} className={styles.card}>
                <div className={styles.shead}>{heading}</div>
                {body}
              </section>
            );
          }
          // A search or filter that matches a retired row has to show it.
          const forced = !!search || filter !== "all";
          return (
            <details key={section.key} className={styles.card} open={retiredOpen || forced}
              onToggle={e => { if (!forced) setRetiredOpen(e.currentTarget.open); }}>
              <summary className={styles.shead}>{heading}</summary>
              {body}
            </details>
          );
        })}
        {shown.length === 0 && (
          <div className={`${styles.card} ${styles.empty}`}>No products match. Clear the search or choose All.</div>
        )}
        {catalog.length === 0 && (
          <p className={styles.muted}>
            The catalog isn&apos;t loaded, so not every product is listed. Any limits already saved are
            still in force.
          </p>
        )}

        <div className={styles.bar}>
          {saveError && <div className={styles.notice}>{saveError}</div>}
          <div className={styles.barRow}>
            <span role="status">
              {changes ? `${changes} unsaved change${changes > 1 ? "s" : ""}` : justSaved ? "Saved" : "No unsaved changes"}
            </span>
            <button type="button" className={styles.btn} disabled={!changes || saving} onClick={discard}>Discard</button>
            <button type="button" className={`${styles.btn} ${styles.go}`} disabled={!changes || saving} onClick={save}>
              {saving ? "Saving…" : "Save rules"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
