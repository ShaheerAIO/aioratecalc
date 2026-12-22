"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  getMaxDiscountPercent, getQuoteLimits, updateMaxDiscountPercentAction, updateQuoteLimitsAction,
} from "@/lib/actions/pricing";
import { listQuotableProductsAction } from "@/lib/actions/catalog";
import { kitFor, kitProductIds } from "@/lib/quotePackages";
import {
  DEFAULT_MAX_DISCOUNT_PERCENT, DEFAULT_UNIT_CAPS, INCLUDED_SERVICE_PRODUCTS, MAX_BILLING_DELAY_DAYS,
  QUOTE_TYPES, hiddenProductsOf, isAllowedForQuoteType, isPickable, nonDiscountableOf, type QuoteLimits,
} from "@/lib/quoting";
import type { CatalogProduct, QuoteType } from "@/types/merchant";
import styles from "./quote-limits.module.css";

/**
 * Everything an admin sets about what a rep may put on a quote without
 * asking: how many of each product, how far they may discount each one, how
 * long billing may be delayed, and whether the tablets are offered at all.
 *
 * Unit caps and discount caps are ONE table (2026-10-21): Product | Unit cap |
 * Max discount %. A blank discount box means "the fallback" — the stored
 * `margin_policy.maxDiscountPercent` (default 50), which no longer has an
 * editor of its own and is shown as the box's placeholder.
 *
 * The product list comes from the live catalog, so a cap is always set against
 * a product that exists and is named the way HubSpot names it today. A cap
 * SAVED against a product since retired is kept rather than dropped — it costs
 * nothing, and silently discarding policy because a catalog read failed is how
 * every cap disappears on a bad afternoon. Those rows are shown last under
 * their raw id.
 *
 * 2026-12-21 (product owner: "People should not have to ask me to ask you to
 * change stuff"): the table also says which plans offer each product, whether
 * it can be discounted at all, and whether going over its max discount needs
 * an admin's approval or is simply allowed (stored as a 100% cap). The
 * fallback discount is editable again, at the top.
 */

/** Short column labels for the plans, in QUOTE_TYPES order. */
const PLAN_SHORT: Record<QuoteType, string> = {
  all_in_one: "AiO", order_pay_only: "O&P", marketing_partial: "MPO", marketing_only: "Mktg",
};
const INCLUDED_SERVICE_IDS: readonly string[] = INCLUDED_SERVICE_PRODUCTS.map(s => s.hubspotProductId);
/** A plan's kit products are always offered on it (ProductConfigurator's `selectable`), so they can't be hidden. */
const KIT_IDS = Object.fromEntries(
  QUOTE_TYPES.map(t => { const k = kitFor(t.id); return [t.id, k ? kitProductIds(k) : []]; })
) as Record<QuoteType, string[]>;
export default function QuoteLimitsSettingsPage() {
  const [limits, setLimits]   = useState<QuoteLimits | null>(null);
  // The fallback discount cap, for any product without its own. `savedMaxDiscount`
  // is what is stored, so Save only writes it when it changed.
  const [maxDiscount, setMaxDiscount] = useState<number>(DEFAULT_MAX_DISCOUNT_PERCENT);
  const [savedMaxDiscount, setSavedMaxDiscount] = useState<number>(DEFAULT_MAX_DISCOUNT_PERCENT);
  const [catalog, setCatalog] = useState<CatalogProduct[]>([]);
  const [loadError, setLoadError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved]   = useState(false);

  useEffect(() => {
    // The visibility and can't-discount lists are resolved here, so the page
    // shows (and on Save stores) the defaults in code when nothing is saved yet.
    getQuoteLimits()
      .then(l => setLimits({ ...l, hiddenProducts: hiddenProductsOf(l), nonDiscountable: [...nonDiscountableOf(l)] }))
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

  // Catalog order, so the page reads like the picker a rep sees.
  const rows = useMemo(() => {
    const named = [...catalog]
      .sort((a, b) => a.name.trim().localeCompare(b.name.trim()))
      .map(p => ({ id: p.hubspotProductId, name: p.name.trim(), product: p as CatalogProduct | null }));
    const known = new Set(named.map(r => r.id));
    const orphans = [...new Set([...Object.keys(limits?.unitCaps ?? {}), ...Object.keys(limits?.discountCaps ?? {})])]
      .filter(id => !known.has(id))
      .map(id => ({ id, name: `Not in the catalog · ${id}`, product: null as CatalogProduct | null }));
    return [...named, ...orphans];
  }, [catalog, limits]);

  const setCap = (productId: string, raw: string) => {
    setLimits(prev => {
      if (!prev) return prev;
      const next = { ...prev.unitCaps };
      const n = raw.trim() === "" ? null : Math.floor(Number(raw));
      // Blank is how a cap is REMOVED, which is the only way to uncap a
      // product — a cap of 0 would refuse every quote carrying it, with a
      // blocker reading "a merchant can only have 0".
      if (n === null || !Number.isFinite(n) || n < 1) delete next[productId];
      else next[productId] = n;
      return { ...prev, unitCaps: next };
    });
  };

  // Same interaction as setCap above — blank REMOVES the entry, which is how a
  // product falls back to the standing fallback cap rather than being capped
  // at 0%, the one discount a rep could never give.
  const setDiscountCap = (productId: string, raw: string) => {
    setLimits(prev => {
      if (!prev) return prev;
      const next = { ...prev.discountCaps };
      const n = raw.trim() === "" ? null : Math.floor(Number(raw));
      if (n === null || !Number.isFinite(n) || n < 0 || n > 100) delete next[productId];
      else next[productId] = n;
      return { ...prev, discountCaps: next };
    });
  };

  /** The cap a line of this product is held to today, as `discountCapFor` resolves it. */
  const effectiveCap = (productId: string): number =>
    limits?.discountCaps[productId] ?? (INCLUDED_SERVICE_IDS.includes(productId) ? 100 : maxDiscount);

  // Unticked = "no limit": stored as a 100% cap, which nothing can go over.
  // Ticked again = held to the fallback, stored explicitly so the included
  // services (uncapped by default in code) really are capped.
  const setNeedsApproval = (productId: string, needs: boolean) => {
    setLimits(prev => prev && ({ ...prev, discountCaps: { ...prev.discountCaps, [productId]: needs ? maxDiscount : 100 } }));
  };

  const setDiscountable = (productId: string, discountable: boolean) => {
    setLimits(prev => {
      if (!prev) return prev;
      const list = (prev.nonDiscountable ?? []).filter(id => id !== productId);
      return { ...prev, nonDiscountable: discountable ? list : [...list, productId] };
    });
  };

  const setOffered = (productId: string, plan: QuoteType, offered: boolean) => {
    setLimits(prev => {
      if (!prev) return prev;
      const hidden = { ...(prev.hiddenProducts ?? {}) };
      const plans = (hidden[productId] ?? []).filter(p => p !== plan);
      if (!offered) plans.push(plan);
      if (plans.length) hidden[productId] = plans;
      else delete hidden[productId];
      return { ...prev, hiddenProducts: hidden };
    });
  };

  const save = async () => {
    if (!limits) return;
    setSaving(true);
    setSaveError("");
    try {
      if (maxDiscount !== savedMaxDiscount) {
        await updateMaxDiscountPercentAction(maxDiscount);
        setSavedMaxDiscount(maxDiscount);
      }
      await updateQuoteLimitsAction(limits);
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Could not save the limits");
    } finally {
      setSaving(false);
    }
  };

  if (!limits) return <div className={styles.loading}>Loading…</div>;

  const capped = Object.keys(limits.unitCaps).length;
  const discountCapped = Object.keys(limits.discountCaps).length;
  const nonDiscountable = limits.nonDiscountable ?? [];
  const hidden = limits.hiddenProducts ?? {};

  return (
    <div className={styles.page}>
      <div className={styles.wrap}>
        <Link href="/admin" className={styles.back}>← Back to Admin</Link>

        <div className={styles.header}>
          <h1 className={styles.headerTitle}>Quote Limits</h1>
          <p className={styles.headerSubtitle}>
            What a rep can put on a quote, and what needs your approval. A quote over a unit cap or
            a max discount waits for an admin to approve it before it can be sent, because sending
            puts it onto a HubSpot document that can&apos;t be edited, deleted or voided afterwards.
          </p>
        </div>

        {/* Raising a ceiling IS the approval for going past it — deliberately
            not a request queue — so the delay ceiling sits above the long list. */}
        <div className={styles.panel}>
          <div className={styles.pair}>
            <div className={styles.field}>
              <label className={styles.label} htmlFor="delay">Maximum billing delay</label>
              <span className={styles.affix}>
                <input
                  id="delay"
                  type="number" step="1" min="1" max={MAX_BILLING_DELAY_DAYS}
                  className={styles.numInput}
                  value={limits.maxBillingDelayDays}
                  onChange={e =>
                    setLimits(prev => prev && ({ ...prev, maxBillingDelayDays: Math.floor(Number(e.target.value) || 0) }))
                  }
                />
                <span className={styles.unit}>days</span>
              </span>
              <p className={styles.hint}>
                The longest a rep may push a recurring line&apos;s first charge out. New All-in-One
                and Order &amp; Pay quotes start at 45 days. HubSpot itself refuses a start more
                than {MAX_BILLING_DELAY_DAYS} days out.
              </p>
            </div>
            <div className={styles.field}>
              <label className={styles.label} htmlFor="default-discount">Default max discount</label>
              <span className={styles.affix}>
                <input
                  id="default-discount"
                  type="number" step="1" min="0" max="100"
                  className={styles.numInput}
                  value={maxDiscount}
                  onChange={e => setMaxDiscount(Math.floor(Number(e.target.value) || 0))}
                />
                <span className={styles.unit}>%</span>
              </span>
              <p className={styles.hint}>
                The most a rep may take off a line without approval, for any product that has no
                max discount of its own below.
              </p>
            </div>
          </div>

        </div>

        <div className={styles.header}>
          <h2 className={styles.sectionHead}>Products</h2>
          <p className={styles.headerSubtitle}>
            <strong>Offered on</strong>: the plans whose quote builder lists the product. Hiding it
            doesn&apos;t touch quotes that already carry it; a dash means that plan can never carry
            it, and a greyed tick means it&apos;s part of that plan&apos;s kit. <strong>Unit cap</strong>: the most one quote may carry; blank for no cap.
            {" "}<strong>Discountable</strong>: untick to stop reps discounting it at all.
            {" "}<strong>Max discount</strong>: the most a rep may take off without approval;
            blank uses the default {maxDiscount}%. <strong>Approval</strong>: ticked, a bigger
            discount waits for an admin to approve it; unticked, any discount is allowed. The plan
            line can never be discounted, and anything a package covers is exempt.
            {" "}{capped} of {rows.length} have a unit cap and {discountCapped} have their own discount
            limit today.
          </p>
        </div>

        {loadError && <div className={styles.notice}>{loadError}</div>}

        <div className={styles.panel}>
          <table className={styles.limitsTable}>
            <thead>
              <tr>
                <th scope="col">Product</th>
                <th scope="col" className={styles.plansHead}>
                  Offered on
                  <span className={styles.planLabels}>
                    {QUOTE_TYPES.map(t => <span key={t.id} title={t.label}>{PLAN_SHORT[t.id]}</span>)}
                  </span>
                </th>
                <th scope="col">Unit cap</th>
                <th scope="col">Discountable</th>
                <th scope="col">Max discount %</th>
                <th scope="col">Approval</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(row => (
                <tr key={row.id}>
                  <td>{row.name}</td>
                  <td>
                    <span className={styles.planChecks}>
                      {QUOTE_TYPES.map(t => {
                        const possible = !!row.product && isPickable(row.product) && isAllowedForQuoteType(row.product, t.id);
                        if (possible && KIT_IDS[t.id].includes(row.id)) {
                          return (
                            <input key={t.id} type="checkbox" checked disabled
                              title={`Part of the ${t.label} kit, so always offered`}
                              aria-label={`${row.name} is part of the ${t.label} kit`} />
                          );
                        }
                        return possible ? (
                          <input
                            key={t.id}
                            type="checkbox"
                            checked={!(hidden[row.id] ?? []).includes(t.id)}
                            onChange={e => setOffered(row.id, t.id, e.target.checked)}
                            aria-label={`Offer ${row.name} on ${t.label}`}
                          />
                        ) : (
                          <span key={t.id} className={styles.planNa} title={`${t.label} can't carry this product`}>—</span>
                        );
                      })}
                    </span>
                  </td>
                  <td>
                    <input
                      type="number" step="1" min="1"
                      className={styles.capInput}
                      value={limits.unitCaps[row.id] ?? ""}
                      placeholder="∞"
                      onChange={e => setCap(row.id, e.target.value)}
                      aria-label={`Maximum quantity of ${row.name} on one quote`}
                    />
                  </td>
                  <td>
                    <input
                      type="checkbox"
                      checked={!nonDiscountable.includes(row.id)}
                      onChange={e => setDiscountable(row.id, e.target.checked)}
                      aria-label={`${row.name} can be discounted`}
                    />
                  </td>
                  <td>
                    <span className={styles.affix}>
                      <input
                        type="number" step="1" min="0" max="100"
                        className={styles.capInput}
                        value={limits.discountCaps[row.id] ?? ""}
                        placeholder={`${effectiveCap(row.id)}`}
                        disabled={nonDiscountable.includes(row.id)}
                        onChange={e => setDiscountCap(row.id, e.target.value)}
                        aria-label={`Maximum discount percent for ${row.name}`}
                      />
                      <span className={styles.unit}>%</span>
                    </span>
                  </td>
                  <td>
                    <input
                      type="checkbox"
                      checked={effectiveCap(row.id) < 100}
                      disabled={nonDiscountable.includes(row.id)}
                      onChange={e => setNeedsApproval(row.id, e.target.checked)}
                      aria-label={`A discount over the max on ${row.name} needs an admin's approval`}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length === 0 && (
            <p className={styles.headerSubtitle}>
              The catalog didn&apos;t load, so there are no products to list. Any limits already
              saved are still in force.
            </p>
          )}
        </div>

        {saveError && <div className={styles.notice}>{saveError}</div>}

        <div className={styles.actions}>
          <button onClick={save} disabled={saving} data-saved={saved} className={styles.saveButton}>
            {saved ? "✓ Saved" : saving ? "Saving…" : "Save Limits"}
          </button>
          <button
            type="button"
            className={styles.resetButton}
            onClick={() => setLimits(prev => prev && ({ ...prev, unitCaps: { ...DEFAULT_UNIT_CAPS } }))}
          >
            Reset caps to AIO defaults
          </button>
        </div>
      </div>
    </div>
  );
}
