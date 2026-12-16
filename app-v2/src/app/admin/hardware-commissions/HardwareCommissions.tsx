"use client";

import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import {
  addCommissionAdjustment, getCommissionReportInputs, listCommissionAdjustments, removeCommissionAdjustment,
  type CommissionReportInputs,
} from "@/lib/actions/commissionReport";
import { COMMISSION_DATE_FIELDS, type CommissionDateField, type CommissionReportFilters } from "@/lib/commissionReportData";
import { buildHardwareCommissionReport, DEFAULT_COMMISSION_RATES, filterHardwareCommissionReport } from "@/lib/commissionReport";
import {
  PLAN_LABELS, PRODUCT_CATEGORIES, type CommissionAdjustment, type CommissionRates, type PlanKey, type ReportFilters,
  type ReportLine,
} from "@/lib/commissionReportTypes";
import { AdjustChip, AdjustMenu } from "./AdjustChip";
import { stripCompany, type StoredAdj } from "./adjustmentText";
import { Dropdown } from "./Dropdown";
import { exportReportXlsx } from "./exportXlsx";
import { LinesTable } from "./LinesTable";
import { MultiSelect } from "./MultiSelect";
import { groupWarnings, needsLookCount, warningGroupsText } from "./warningGroups";
import { WarningsPanel } from "./WarningsPanel";
import { money, neg, sortRows, Th, type Sort } from "./tableBits";
import styles from "./hardware-commissions.module.css";

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

const PRESETS: Array<{ id: string; label: string; range: () => [string, string] }> = [
  { id: "this-month", label: "This month", range: () => { const n = new Date(); return [ymd(new Date(n.getFullYear(), n.getMonth(), 1)), ymd(new Date(n.getFullYear(), n.getMonth() + 1, 0))]; } },
  { id: "last-month", label: "Last month", range: () => { const n = new Date(); return [ymd(new Date(n.getFullYear(), n.getMonth() - 1, 1)), ymd(new Date(n.getFullYear(), n.getMonth(), 0))]; } },
  { id: "this-quarter", label: "This quarter", range: () => { const n = new Date(); const q = Math.floor(n.getMonth() / 3) * 3; return [ymd(new Date(n.getFullYear(), q, 1)), ymd(new Date(n.getFullYear(), q + 3, 0))]; } },
  { id: "last-quarter", label: "Last quarter", range: () => { const n = new Date(); const q = Math.floor(n.getMonth() / 3) * 3 - 3; return [ymd(new Date(n.getFullYear(), q, 1)), ymd(new Date(n.getFullYear(), q + 3, 0))]; } },
  { id: "ytd", label: "YTD", range: () => { const n = new Date(); return [ymd(new Date(n.getFullYear(), 0, 1)), ymd(n)]; } },
  { id: "12m", label: "Last 12 months", range: () => { const n = new Date(); return [ymd(new Date(n.getFullYear() - 1, n.getMonth(), n.getDate() + 1)), ymd(n)]; } },
];

type Source = { from: string; to: string; dateField: CommissionDateField; includeOpenDeals: boolean; dealIds: string[] };

const DEFAULT_REMOVE_REASON = "No longer earns commission";

type Dialog =
  | { kind: "waive_company" | "plan_override" | "exclude_company" | "flag"; companyId: string; title: string }
  | { kind: "waive_line"; lineItemId: string; title: string };

const COMPANY_ACTIONS = [
  { kind: "waive_company", label: "Waive company" }, { kind: "plan_override", label: "Override plan" },
  { kind: "exclude_company", label: "Exclude" }, { kind: "flag", label: "Flag" },
] as const;

function group<T>(items: T[], key: (t: T) => string | null): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const i of items) { const k = key(i); if (k === null) continue; const a = m.get(k) ?? []; a.push(i); m.set(k, a); }
  return m;
}

export function HardwareCommissions() {
  const [initial] = useState(() => PRESETS[1].range());
  const [draft, setDraft] = useState<Source>({ from: initial[0], to: initial[1], dateField: "activation_date", includeOpenDeals: false, dealIds: [] });
  const [dealText, setDealText] = useState("");
  const [dealMode, setDealMode] = useState(false);
  const [source, setSource] = useState<Source>(draft);
  const [data, setData] = useState<CommissionReportInputs | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [filters, setFilters] = useState<ReportFilters>({});
  const [minUnits, setMinUnits] = useState("");
  const [maxUnits, setMaxUnits] = useState("");
  const [pctRates, setPctRates] = useState({
    ae: DEFAULT_COMMISSION_RATES.defaultAeBps / 100, rsm: DEFAULT_COMMISSION_RATES.defaultRsmBps / 100,
    kAe: DEFAULT_COMMISSION_RATES.firstKioskAeBps / 100, kRsm: DEFAULT_COMMISSION_RATES.firstKioskRsmBps / 100,
  });
  const [applyRated, setApplyRated] = useState(DEFAULT_COMMISSION_RATES.applyToRatedProducts);

  const [view, setView] = useState<"company" | "rep" | "lines">("company");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [sort, setSort] = useState<Sort>({ key: "", dir: 1 });
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [adjError, setAdjError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<{ ownerId: string; text: string; busy: boolean } | null>(null);

  const load = useCallback(async (s: Source) => {
    setLoading(true); setError(null); setSource(s);
    try {
      const f: CommissionReportFilters = { from: s.from, to: s.to, dateField: s.dateField, includeOpenDeals: s.includeOpenDeals };
      if (s.dealIds.length) f.dealIds = s.dealIds;
      setData(await getCommissionReportInputs(f));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the report.");
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { void load(draft); /* first load only */ // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const rates: CommissionRates = useMemo(() => ({
    defaultAeBps: Math.round(pctRates.ae * 100), defaultRsmBps: Math.round(pctRates.rsm * 100),
    firstKioskAeBps: Math.round(pctRates.kAe * 100), firstKioskRsmBps: Math.round(pctRates.kRsm * 100),
    applyToRatedProducts: applyRated,
  }), [pctRates, applyRated]);

  const fullReport = useMemo(() => data ? buildHardwareCommissionReport({
    lines: data.lines, catalog: data.catalog, adjustments: data.adjustments, rates,
  }) : null, [data, rates]);

  const effFilters: ReportFilters = useMemo(() => ({
    ...filters,
    minHardwareUnits: minUnits === "" ? undefined : Number(minUnits),
    maxHardwareUnits: maxUnits === "" ? undefined : Number(maxUnits),
  }), [filters, minUnits, maxUnits]);

  const report = useMemo(() => fullReport ? filterHardwareCommissionReport(fullReport, effFilters) : null, [fullReport, effFilters]);

  const stages = useMemo(() => [...new Set((data?.lines ?? []).map(l => l.dealStage).filter((s): s is string => !!s))].sort(), [data]);
  const skus = useMemo(() => {
    const m = new Map<string, string>();
    for (const l of data?.lines ?? []) if (l.productId) m.set(l.productId, l.name);
    return [...m].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
  }, [data]);

  const adjustments = useMemo<StoredAdj[]>(() => data?.adjustments ?? [], [data]);
  const adjByCompany = useMemo(() => group(adjustments, a => "companyId" in a ? a.companyId : null), [adjustments]);
  const adjByLine = useMemo(() => group(adjustments, a => a.kind === "waive_line" ? a.lineItemId : null), [adjustments]);
  const removedRepAdjs = useMemo(() => adjustments.filter((a): a is StoredAdj & { kind: "exclude_rep" } => a.kind === "exclude_rep"), [adjustments]);
  const removedRepIds = useMemo(() => new Set(removedRepAdjs.map(a => a.ownerId)), [removedRepAdjs]);
  const repOptions = useMemo(() => (data?.owners ?? []).filter(o => !removedRepIds.has(o.id)).map(o => ({ value: o.id, label: o.name })), [data, removedRepIds]);

  const set = <K extends keyof ReportFilters>(k: K, v: ReportFilters[K]) => setFilters(f => ({ ...f, [k]: v }));
  const clearFilters = () => { setFilters({}); setMinUnits(""); setMaxUnits(""); };
  const resetRates = () => {
    setPctRates({ ae: DEFAULT_COMMISSION_RATES.defaultAeBps / 100, rsm: DEFAULT_COMMISSION_RATES.defaultRsmBps / 100, kAe: DEFAULT_COMMISSION_RATES.firstKioskAeBps / 100, kRsm: DEFAULT_COMMISSION_RATES.firstKioskRsmBps / 100 });
    setApplyRated(DEFAULT_COMMISSION_RATES.applyToRatedProducts);
  };

  // Active filters, as removable chips. Each filter group is one chip.
  const activeFilters = useMemo(() => {
    const out: Array<{ id: string; label: string; clear: () => void }> = [];
    const owners = new Map((data?.owners ?? []).map(o => [o.id, o.name]));
    const list = (a: string[], f: (v: string) => string) => a.map(f).join(", ");
    const multi = (id: keyof ReportFilters, label: string, f: (v: string) => string) => {
      const v = filters[id] as string[] | undefined;
      if (v?.length) out.push({ id, label: `${label}: ${list(v, f)}`, clear: () => setFilters(x => ({ ...x, [id]: undefined })) });
    };
    multi("ownerIds", "Rep", v => owners.get(v) ?? v);
    multi("stages", "Stage", v => v);
    multi("plans", "Plan", v => PLAN_LABELS[v as PlanKey] ?? v);
    multi("categories", "Category", v => v);
    multi("productIds", "SKU", v => skus.find(s => s.value === v)?.label ?? v);
    if (minUnits !== "" || maxUnits !== "") out.push({ id: "units", label: `Hardware units / deal: ${minUnits || "any"} to ${maxUnits || "any"}`, clear: () => { setMinUnits(""); setMaxUnits(""); } });
    if (filters.kioskCount) out.push({ id: "kiosks", label: `Kiosks / deal: ${filters.kioskCount}`, clear: () => setFilters(x => ({ ...x, kioskCount: undefined })) });
    return out;
  }, [filters, minUnits, maxUnits, data, skus]);

  const applyDraft = () => {
    const ids = dealMode ? dealText.split(/[\n,]+/).map(s => s.trim()).filter(Boolean) : [];
    if (dealMode && ids.length === 0) { setError("Paste at least one deal id or URL."); return; }
    void load({ ...draft, dealIds: ids });
  };
  const usePreset = (range: [string, string]) => {
    setDealMode(false);
    const next = { ...draft, from: range[0], to: range[1], dealIds: [] };
    setDraft(next); void load(next);
  };

  const refreshAdjustments = async () => {
    const adjustments = await listCommissionAdjustments();
    setData(d => d ? { ...d, adjustments } : d);
  };
  const addAdj = async (adj: CommissionAdjustment) => {
    setAdjError(null);
    const r = await addCommissionAdjustment(adj);
    if (r.error) { setAdjError(r.error); return false; }
    await refreshAdjustments(); return true;
  };
  const removeAdj = async (id: string) => {
    setAdjError(null);
    const r = await removeCommissionAdjustment(id);
    if (r.error) setAdjError(r.error);
    await refreshAdjustments();
  };
  const submitRemoveRep = async (ownerId: string, ownerName: string) => {
    if (!removing) return;
    setRemoving({ ...removing, busy: true });
    const ok = await addAdj({ kind: "exclude_rep", ownerId, ownerName, reason: removing.text.trim() || DEFAULT_REMOVE_REASON });
    if (ok) {
      setFilters(f => f.ownerIds?.includes(ownerId) ? { ...f, ownerIds: f.ownerIds.filter(i => i !== ownerId) } : f);
      setRemoving(null);
    } else setRemoving(r => r && { ...r, busy: false });
  };

  const toggle = (id: string) => setOpen(s => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const onSort = (k: string) => setSort(s => ({ key: k, dir: s.key === k && s.dir === 1 ? -1 : 1 }));
  const th = (k: string, children: React.ReactNode, num?: boolean) => <Th k={k} num={num} sort={sort} onSort={onSort}>{children}</Th>;
  const waiveLine = (l: ReportLine) => { setAdjError(null); setDialog({ kind: "waive_line", lineItemId: l.lineItemId, title: `Waive line: ${l.name}` }); };

  const warningGroups = useMemo(() => report ? groupWarnings(report.warnings, data?.lines ?? [], adjustments) : [], [report, data, adjustments]);
  const needsLook = needsLookCount(warningGroups);
  const showCompany = (id: string) => {
    setView("company"); setSort({ key: "", dir: 1 }); setOpen(s => new Set(s).add(id));
    setTimeout(() => document.getElementById(`co-${id}`)?.scrollIntoView({ block: "center", behavior: "smooth" }), 50);
  };
  const linesByCompany = useMemo(() => group(report?.lines ?? [], l => l.companyId), [report]);

  const sourceText = source.dealIds.length
    ? `Deal list (${source.dealIds.length} deals)`
    : `New Business deals, ${COMMISSION_DATE_FIELDS[source.dateField].label} ${source.from} to ${source.to}${source.includeOpenDeals ? ", incl. open deals" : ""}`;

  const doExport = async () => {
    if (!report) return;
    await exportReportXlsx(report, {
      source: sourceText, filtersText: activeFilters.map(f => f.label), adjustments, warningsText: warningGroupsText(warningGroups),
      ratesText: [
        `AE default ${pctRates.ae}%, RSM default ${pctRates.rsm}%`, `First kiosk AE ${pctRates.kAe}%, RSM ${pctRates.kRsm}%`,
        `Apply to products with their own rate: ${applyRated ? "yes" : "no"}`, `What-if: ${report.isWhatIf ? "YES" : "no"}`,
      ],
      filename: `hardware-commissions-${source.dealIds.length ? "deals" : `${source.from}-${source.to}`}.xlsx`,
    });
  };

  const rateInput = (label: string, key: keyof typeof pctRates) => (
    <label className={styles.field}>{label}
      <input type="number" step="0.5" min="0" max="100" className={styles.small} value={pctRates[key]}
        onChange={e => {
          setPctRates(r => ({ ...r, [key]: e.target.value === "" ? 0 : Number(e.target.value) }));
          // Nearly every product carries its own 60/10 in HubSpot, so a default
          // rate alone would reach almost no line: apply it to all hardware.
          if (key === "ae" || key === "rsm") setApplyRated(true);
        }} />
    </label>
  );

  const presetActive = (p: (typeof PRESETS)[number]) => {
    if (dealMode) return false;
    const [a, b] = p.range();
    return draft.from === a && draft.to === b;
  };

  return (
    <>
      {/* 1. Source */}
      <div className={styles.panel}>
        <div className={styles.row}>
          {PRESETS.map(p => {
            const on = presetActive(p);
            return <button key={p.id} type="button" aria-pressed={on} className={`${styles.pill} ${on ? styles.pillActive : ""}`} onClick={() => usePreset(p.range())}>{p.label}</button>;
          })}
        </div>
        <div className={styles.row}>
          <label className={styles.field}>From<input type="date" className={styles.input} value={draft.from} disabled={dealMode} onChange={e => setDraft(d => ({ ...d, from: e.target.value }))} /></label>
          <label className={styles.field}>To<input type="date" className={styles.input} value={draft.to} disabled={dealMode} onChange={e => setDraft(d => ({ ...d, to: e.target.value }))} /></label>
          <label className={styles.field}>Date field
            <select className={styles.input} value={draft.dateField} onChange={e => setDraft(d => ({ ...d, dateField: e.target.value as CommissionDateField }))}>
              {(Object.keys(COMMISSION_DATE_FIELDS) as CommissionDateField[]).map(k => <option key={k} value={k}>{COMMISSION_DATE_FIELDS[k].label}</option>)}
            </select>
          </label>
          <label className={styles.check}><input type="checkbox" checked={draft.includeOpenDeals} disabled={dealMode} onChange={e => setDraft(d => ({ ...d, includeOpenDeals: e.target.checked }))} />Include open deals</label>
          <label className={styles.check}><input type="checkbox" checked={dealMode} onChange={e => setDealMode(e.target.checked)} />Deal IDs instead</label>
          <button type="button" className={styles.primary} onClick={applyDraft} disabled={loading}>{loading ? "Loading…" : "Load"}</button>
          <button type="button" className={styles.refresh} disabled={loading} onClick={() => void load(source)}>{loading ? "Refreshing…" : "Refresh"}</button>
        </div>
        {dealMode && (
          <textarea className={styles.textarea} rows={4} placeholder="Paste HubSpot deal ids or URLs, one per line" value={dealText} onChange={e => setDealText(e.target.value)} />
        )}
        <span className={styles.meta}>
          {data ? <>Source: {sourceText} · refreshed {new Date(data.refreshedAt).toLocaleString("en-US", { timeZone: "America/Chicago" })} CT</> : "Not loaded yet."}
        </span>
        {error && <div className={styles.notice}>{error}</div>}
      </div>

      {data && report && fullReport && (
        <>
          {/* 2. Filters and rates */}
          <div className={styles.toolbar}>
            <Dropdown label="Filters" count={activeFilters.length} wide>
              <div className={styles.filterGrid}>
              <MultiSelect label="Rep" options={repOptions} value={filters.ownerIds ?? []} onChange={v => set("ownerIds", v)}
                rowExtra={id => (
                  <button type="button" className={styles.removeX} title="Remove from commission" aria-label={`Remove ${repOptions.find(o => o.value === id)?.label ?? "rep"} from commission`}
                    onClick={() => { setAdjError(null); setRemoving({ ownerId: id, text: DEFAULT_REMOVE_REASON, busy: false }); }}>×</button>
                )}
                rowBelow={id => removing?.ownerId === id && (
                  <div className={styles.inlinePrompt}>
                    <input className={styles.input} aria-label="Reason" value={removing.text} autoFocus
                      onChange={e => setRemoving({ ...removing, text: e.target.value })}
                      onKeyDown={e => { if (e.key === "Enter") void submitRemoveRep(id, repOptions.find(o => o.value === id)?.label ?? id); if (e.key === "Escape") setRemoving(null); }} />
                    <button type="button" className={styles.primary} disabled={removing.busy} onClick={() => void submitRemoveRep(id, repOptions.find(o => o.value === id)?.label ?? id)}>Remove</button>
                    <button type="button" className={styles.refresh} onClick={() => setRemoving(null)}>Cancel</button>
                    {adjError && <span className={styles.warn}>{adjError}</span>}
                  </div>
                )} />
              <MultiSelect label="Stage" options={stages.map(s => ({ value: s, label: s }))} value={filters.stages ?? []} onChange={v => set("stages", v)} />
              <MultiSelect label="Plan" options={(Object.keys(PLAN_LABELS) as PlanKey[]).map(p => ({ value: p, label: PLAN_LABELS[p] }))} value={filters.plans ?? []} onChange={v => set("plans", v as PlanKey[])} />
              <MultiSelect label="Category" options={PRODUCT_CATEGORIES.map(c => ({ value: c, label: c }))} value={filters.categories ?? []} onChange={v => set("categories", v as ReportFilters["categories"])} />
              <MultiSelect label="SKU" options={skus} value={filters.productIds ?? []} onChange={v => set("productIds", v)} />
              </div>
              <div className={styles.filterFooter}>
              <section className={styles.filterSection} aria-label="Per-deal size">
                <h3 className={styles.filterTitle}>Hardware units per deal</h3>
                <div className={styles.row}>
                  <label className={styles.field}>Min<input type="number" min="0" className={styles.small} value={minUnits} onChange={e => setMinUnits(e.target.value)} /></label>
                  <label className={styles.field}>Max<input type="number" min="0" className={styles.small} value={maxUnits} onChange={e => setMaxUnits(e.target.value)} /></label>
                  <label className={styles.field}>Kiosks per deal
                    <select className={styles.input} value={filters.kioskCount ?? ""} onChange={e => set("kioskCount", (e.target.value || undefined) as ReportFilters["kioskCount"])}>
                      <option value="">Any</option><option value="0">0</option><option value="1">1</option><option value="2+">2+</option>
                    </select>
                  </label>
                </div>
              </section>
              <button type="button" className={styles.refresh} onClick={clearFilters} disabled={activeFilters.length === 0}>Clear filters</button>
              </div>
            </Dropdown>
            <Dropdown label="Rates" active={report.isWhatIf}>
              <div className={styles.row}>{rateInput("AE default %", "ae")}{rateInput("RSM default %", "rsm")}</div>
              <div className={styles.row}>{rateInput("First kiosk AE %", "kAe")}{rateInput("First kiosk RSM %", "kRsm")}</div>
              <label className={styles.check}><input type="checkbox" checked={applyRated} onChange={e => setApplyRated(e.target.checked)} />Apply to products with their own rate</label>
              <button type="button" className={styles.refresh} onClick={resetRates} disabled={!report.isWhatIf}>Reset to defaults</button>
            </Dropdown>
            {activeFilters.map(f => (
              <span key={f.id} className={styles.activeChip}>
                <span title={f.label}>{f.label}</span>
                <button type="button" aria-label={`Clear filter ${f.label}`} onClick={f.clear}>×</button>
              </span>
            ))}
            {activeFilters.length > 1 && <button type="button" className={styles.textButton} onClick={clearFilters}>Clear all</button>}
          </div>
          {report.isWhatIf && (
            <div className={styles.whatIf}>
              <strong>What-if — not the payable figures.</strong>
              <button type="button" className={styles.refresh} onClick={resetRates}>Reset</button>
            </div>
          )}

          {/* 3. Totals */}
          <div className={styles.stats}>
            <Stat label="AE total" value={money(report.totals.ae)} negative={report.totals.ae < 0} />
            <Stat label="RSM total" value={money(report.totals.rsm)} negative={report.totals.rsm < 0} />
            <Stat label="Companies" value={String(report.totals.companyCount)} />
            <Stat label="Deals" value={String(report.totals.dealCount)} />
            <Stat label="Needs a look" value={String(needsLook)} />
          </div>
          <WarningsPanel groups={warningGroups} actionCount={needsLook} onCompany={showCompany} />
          {report.excluded.length > 0 && (
            <details className={styles.details}>
              <summary>Excluded companies ({report.excluded.length})</summary>
              <ul className={styles.list}>{report.excluded.map(e => {
                const adj = (adjByCompany.get(e.companyId) ?? []).find(a => a.kind === "exclude_company");
                return (
                  <li key={e.companyId}>{e.companyName}: {stripCompany(e.reason, e.companyName)}{" "}
                    {adj && <button type="button" className={styles.textButton} onClick={() => void removeAdj(adj.id)}>Restore</button>}
                  </li>
                );
              })}</ul>
            </details>
          )}
          {removedRepAdjs.length > 0 && (
            <details className={styles.details}>
              <summary>Removed reps ({removedRepAdjs.length})</summary>
              <ul className={styles.list}>{removedRepAdjs.map(a => {
                const ex = fullReport.excludedReps?.find(r => r.ownerId === a.ownerId);
                return (
                  <li key={a.id}><strong>{a.ownerName}</strong>: {a.reason} ·{" "}
                    {ex ? `would have earned ${money(ex.ae)} AE / ${money(ex.rsm)} RSM (${ex.lineCount} lines)` : "no lines in this range"}{" "}
                    <button type="button" className={styles.textButton} onClick={() => void removeAdj(a.id)}>Restore</button>
                  </li>
                );
              })}</ul>
            </details>
          )}

          {/* 4. Views */}
          <div className={styles.row}>
            <div className={styles.tabs}>
              {([["company", "By company"], ["rep", "By rep"], ["lines", "Lines"]] as const).map(([id, label]) => (
                <button key={id} type="button" className={`${styles.tab} ${view === id ? styles.tabActive : ""}`} onClick={() => { setView(id); setSort({ key: "", dir: 1 }); }}>{label}</button>
              ))}
            </div>
            <button type="button" className={styles.primary} onClick={() => void doExport()}>Export xlsx</button>
          </div>
          {adjError && <div className={styles.notice}>{adjError}</div>}

          <div className={styles.panel}>
            <div className={styles.tableWrap}>
              {view === "company" && (
                <table className={styles.table}>
                  <thead><tr><th />{th("name", "Company")}{th("plan", "Plan")}{th("deals", "Deals", true)}{th("ae", "AE", true)}{th("rsm", "RSM", true)}<th>Notes</th><th /></tr></thead>
                  <tbody>
                    {sortRows(report.byCompany, { name: c => c.companyName.toLowerCase(), plan: c => PLAN_LABELS[c.plan], deals: c => c.dealCount, ae: c => c.ae, rsm: c => c.rsm }, sort).map(c => {
                      const cAdjs = adjByCompany.get(c.companyId) ?? [];
                      return (
                        <Fragment key={c.companyId}>
                          <tr id={`co-${c.companyId}`}>
                            <td><button type="button" className={styles.textButton} onClick={() => toggle(c.companyId)}>{open.has(c.companyId) ? "▾" : "▸"}</button></td>
                            <td className={styles.name}>{c.companyName}</td>
                            <td>{PLAN_LABELS[c.plan]}{c.planSource === "override" && <span className={styles.chip}>override</span>}</td>
                            <td className={styles.num}>{c.dealCount}</td>
                            <td className={`${styles.num} ${neg(c.ae)}`}>{money(c.ae)}</td>
                            <td className={`${styles.num} ${neg(c.rsm)}`}>{money(c.rsm)}</td>
                            <td>
                              {c.waiver && <span className={styles.chip}>waived ({c.waiver.scope === "hardware" ? "hardware" : "hw + platform"})</span>}
                              {c.flags.map(f => <span key={f} className={`${styles.chip} ${styles.chipWarn}`}>{f}</span>)}
                              {c.noCostLines > 0 && <span className={`${styles.chip} ${styles.chipWarn}`}>{c.noCostLines} no cost</span>}
                            </td>
                            <td className={styles.menuCell}>
                              {/* Here, not after the name: a long name pushed it onto its own line. */}
                              <AdjustChip adjs={cAdjs} companyName={c.companyName} />
                              <AdjustMenu actions={COMPANY_ACTIONS.map(a => ({ ...a }))} adjs={cAdjs} onRemove={id => void removeAdj(id)}
                                onAction={kind => {
                                  const a = COMPANY_ACTIONS.find(x => x.kind === kind)!;
                                  setAdjError(null); setDialog({ kind: a.kind, companyId: c.companyId, title: `${a.label}: ${c.companyName}` });
                                }} />
                            </td>
                          </tr>
                          {open.has(c.companyId) && (
                            <tr><td /><td colSpan={7}>
                              <LinesTable lines={linesByCompany.get(c.companyId) ?? []} sort={sort} onSort={onSort} onWaive={waiveLine} onRemoveWaiver={id => void removeAdj(id)} adjByLine={adjByLine} adjByCompany={adjByCompany} />
                            </td></tr>
                          )}
                        </Fragment>
                      );
                    })}
                    {report.byCompany.length === 0 && <tr><td colSpan={8} className={styles.empty}>No companies.</td></tr>}
                  </tbody>
                </table>
              )}
              {view === "rep" && (
                <table className={styles.table}>
                  <thead><tr>{th("rep", "Rep")}{th("co", "Companies", true)}{th("deals", "Deals", true)}{th("lines", "Lines", true)}{th("ae", "AE", true)}{th("rsm", "RSM", true)}{th("nc", "No cost", true)}</tr></thead>
                  <tbody>
                    {sortRows(report.byRep, { rep: r => (r.ownerName ?? "~").toLowerCase(), co: r => r.companyCount, deals: r => r.dealCount, lines: r => r.lineCount, ae: r => r.ae, rsm: r => r.rsm, nc: r => r.noCostLines }, sort).map(r => (
                      <tr key={r.ownerId ?? "none"}>
                        <td className={styles.name}>{r.ownerName ?? "No owner"}</td>
                        <td className={styles.num}>{r.companyCount}</td><td className={styles.num}>{r.dealCount}</td><td className={styles.num}>{r.lineCount}</td>
                        <td className={`${styles.num} ${neg(r.ae)}`}>{money(r.ae)}</td><td className={`${styles.num} ${neg(r.rsm)}`}>{money(r.rsm)}</td>
                        <td className={styles.num}>{r.noCostLines || ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {view === "lines" && <LinesTable lines={report.lines} showCompany sortable sort={sort} onSort={onSort} onWaive={waiveLine} onRemoveWaiver={id => void removeAdj(id)} adjByLine={adjByLine} adjByCompany={adjByCompany} />}
            </div>
          </div>
        </>
      )}

      {dialog && <AdjustDialog dialog={dialog} onClose={() => setDialog(null)} onSubmit={addAdj} error={adjError} />}
    </>
  );
}

function Stat({ label, value, negative }: { label: string; value: string; negative?: boolean }) {
  return (
    <div className={styles.stat}>
      <div className={`${styles.statNum} ${negative ? styles.negative : ""}`}>{value}</div>
      <div className={styles.statLabel}>{label}</div>
    </div>
  );
}

function AdjustDialog({ dialog, onClose, onSubmit, error }: {
  dialog: Dialog; onClose: () => void; onSubmit: (a: CommissionAdjustment) => Promise<boolean>; error: string | null;
}) {
  const [text, setText] = useState("");
  const [scope, setScope] = useState<"hardware" | "hardware_and_platform">("hardware");
  const [plan, setPlan] = useState<PlanKey>("all_in_one");
  const [busy, setBusy] = useState(false);
  const needsText = dialog.kind !== "plan_override";
  const submit = async () => {
    let adj: CommissionAdjustment;
    switch (dialog.kind) {
      case "waive_company": adj = { kind: "waive_company", companyId: dialog.companyId, reason: text.trim(), scope }; break;
      case "waive_line": adj = { kind: "waive_line", lineItemId: dialog.lineItemId, reason: text.trim() }; break;
      case "plan_override": adj = { kind: "plan_override", companyId: dialog.companyId, plan }; break;
      case "exclude_company": adj = { kind: "exclude_company", companyId: dialog.companyId, reason: text.trim() }; break;
      case "flag": adj = { kind: "flag", companyId: dialog.companyId, note: text.trim() }; break;
    }
    setBusy(true);
    const ok = await onSubmit(adj);
    setBusy(false);
    if (ok) onClose();
  };
  return (
    <div className={styles.backdrop} onClick={onClose}>
      <div className={styles.dialog} role="dialog" aria-label={dialog.title} onClick={e => e.stopPropagation()}>
        <h2 className={styles.sectionTitle}>{dialog.title}</h2>
        {dialog.kind === "waive_company" && (
          <label className={styles.field}>Scope
            <select className={styles.input} value={scope} onChange={e => setScope(e.target.value as typeof scope)}>
              <option value="hardware">Hardware</option><option value="hardware_and_platform">Hardware + platform</option>
            </select>
          </label>
        )}
        {dialog.kind === "plan_override" && (
          <label className={styles.field}>Plan
            <select className={styles.input} value={plan} onChange={e => setPlan(e.target.value as PlanKey)}>
              {(Object.keys(PLAN_LABELS) as PlanKey[]).map(p => <option key={p} value={p}>{PLAN_LABELS[p]}</option>)}
            </select>
          </label>
        )}
        {needsText && (
          <label className={styles.field}>{dialog.kind === "flag" ? "Note (required)" : "Reason (required)"}
            <textarea className={styles.textarea} rows={3} value={text} onChange={e => setText(e.target.value)} />
          </label>
        )}
        {error && <div className={styles.notice}>{error}</div>}
        <div className={styles.row}>
          <button type="button" className={styles.primary} disabled={busy || (needsText && !text.trim())} onClick={() => void submit()}>{busy ? "Saving…" : "Save"}</button>
          <button type="button" className={styles.refresh} onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  );
}
