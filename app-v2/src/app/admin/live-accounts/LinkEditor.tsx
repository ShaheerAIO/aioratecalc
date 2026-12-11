"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import {
  linkTenantToCompanyAction,
  removeTenantLinkAction,
  searchLiveAccountCompaniesAction,
  type CompanyOption,
} from "@/lib/actions/liveAccounts";
import styles from "./live-accounts.module.css";

// Manual tenant ↔ company link (2026-12-11). Saved in EasyOB only; nothing in
// HubSpot changes. A tenant row picks its HubSpot company (suggestions, then
// search); a company row picks its tenant from the page's tenant list.

export const TENANT_DATALIST_ID = "live-accounts-tenants";

type Props =
  | { kind: "tenant"; tenantId: string; candidates: CompanyOption[]; manual: boolean }
  | { kind: "company"; companyId: string; manualTenants: string[] };

export function LinkEditor(props: Props) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<CompanyOption[] | null>(null);
  const [tenantInput, setTenantInput] = useState("");

  async function run(label: string, fn: () => Promise<{ error?: string }>) {
    setBusy(label);
    setError("");
    try {
      const r = await fn();
      if (r.error) setError(r.error);
      else {
        setOpen(false);
        router.refresh();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy("");
    }
  }

  async function search() {
    if (query.trim().length < 2) return;
    setBusy("Searching…");
    setError("");
    try {
      setResults(await searchLiveAccountCompaniesAction(query));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy("");
    }
  }

  const manual = props.kind === "tenant" ? props.manual : props.manualTenants.length > 0;
  const saving = "Saving, then reloading (about 10 s)…";

  return (
    <div className={styles.linkEditor}>
      <button type="button" className={styles.linkToggle} onClick={() => setOpen(o => !o)} aria-expanded={open}>
        {manual ? "Manual link ▾" : "Link ▾"}
      </button>
      {open && (
        <div className={styles.linkPanel}>
          {props.kind === "tenant" ? (
            <>
              <div className={styles.sub}>HubSpot company for tenant {props.tenantId}:</div>
              {(results ?? props.candidates).length > 0 ? (
                <div className={styles.options}>
                  {(results ?? props.candidates).map(o => (
                    <button
                      key={o.id}
                      type="button"
                      className={styles.option}
                      disabled={!!busy}
                      onClick={() => run(saving, () => linkTenantToCompanyAction(props.tenantId, o.id))}
                    >
                      {o.name}
                    </button>
                  ))}
                </div>
              ) : results !== null && <div className={styles.sub}>No matches.</div>}
              <form className={styles.searchRow} onSubmit={e => { e.preventDefault(); search(); }}>
                <input
                  className={styles.searchInput}
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  placeholder="Search HubSpot companies"
                  disabled={!!busy}
                />
                <button type="submit" className={styles.textButton} disabled={!!busy}>Search</button>
              </form>
              {props.manual && (
                <button
                  type="button"
                  className={styles.textButton}
                  disabled={!!busy}
                  onClick={() => run(saving, () => removeTenantLinkAction(props.tenantId))}
                >
                  Remove manual link (back to automatic)
                </button>
              )}
            </>
          ) : (
            <>
              <div className={styles.sub}>AIO tenant for this company:</div>
              <form
                className={styles.searchRow}
                onSubmit={e => {
                  e.preventDefault();
                  // Datalist values read "Business name · 1234"; a bare number works too.
                  const id = tenantInput.trim().match(/(\d+)\s*$/)?.[1];
                  if (!id) return setError("Pick a tenant from the list, or type its number.");
                  run(saving, () => linkTenantToCompanyAction(id, props.companyId));
                }}
              >
                <input
                  className={styles.searchInput}
                  list={TENANT_DATALIST_ID}
                  value={tenantInput}
                  onChange={e => setTenantInput(e.target.value)}
                  placeholder="Type a business name or tenant number"
                  disabled={!!busy}
                />
                <button type="submit" className={styles.textButton} disabled={!!busy}>Link</button>
              </form>
              {props.manualTenants.map(t => (
                <button
                  key={t}
                  type="button"
                  className={styles.textButton}
                  disabled={!!busy}
                  onClick={() => run(saving, () => removeTenantLinkAction(t))}
                >
                  Remove manual link to tenant {t}
                </button>
              ))}
            </>
          )}
          {busy && <div className={styles.sub}>{busy}</div>}
          {error && <div className={styles.warn}>{error}</div>}
        </div>
      )}
    </div>
  );
}
