import Link from "next/link";
import { hubspotCompanyUrl } from "@/lib/billingView";
import type { AccountRow, CustomerRow } from "@/lib/liveAccounts";
import { loadLiveAccounts } from "@/lib/liveAccountsData";
import { LinkEditor, TENANT_DATALIST_ID } from "./LinkEditor";
import { RefreshButton } from "./RefreshButton";
import styles from "./live-accounts.module.css";

// Admin page (2026-11-19), linked from the admin account dropdown since
// 2026-12-11. admin/layout.tsx keeps non-admins out; the loader re-checks.
// Rendered on every request (the admin check must run each time); the data
// itself is cached for 5 minutes in liveAccountsData.ts. See
// docs/claude/live-accounts.md.
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const HUBSPOT_PORTAL_ID = process.env.NEXT_PUBLIC_HUBSPOT_PORTAL_ID || "244508708";

const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

export default async function LiveAccountsPage() {
  const data = await loadLiveAccounts();
  const { buckets, fixes, customers, paused } = data.result;
  const links = data.manualLinks;
  const reps = data.repByCompany ?? {};

  // Ordering: live on card transactions alone (last 30 days), billed or not.
  const orderingGroups = [
    { title: "Billed", desc: "Active platform subscription.", rows: buckets.live_ordering },
    { title: "Billing starts later", desc: "Free month or delayed start: the platform subscription is scheduled and billing hasn't started yet.", rows: buckets.signed_billing_pending },
    { title: "Payment issue", desc: "Platform subscription unpaid or paused: a failed card or ACH payment, or ACH still processing.", rows: buckets.payment_issue },
    { title: "Not billed", desc: "Transacting, but no platform subscription on a confirmed HubSpot company. Includes restaurants with no or only a name-matched company.", rows: buckets.transacting_not_paying },
  ];
  const ordering = orderingGroups.flatMap(g => g.rows);
  const orderingNotCounted = [
    { title: "Paying, no transactions in 30 days", desc: "Active platform subscription and a known tenant, but no card transactions.", rows: buckets.paying_no_transactions },
    { title: "Paying, no tenant ID in HubSpot", desc: "Active platform subscription, but no AIO tenant on the company. Use Link to set one.", rows: buckets.paying_no_tenant },
    { title: "Paused", desc: "Only a paused platform subscription and no card transactions.", rows: paused.filter(r => r.products.includes("ordering")).map(asAccountRow) },
    { title: "Churned in HubSpot", desc: "Company Status is Lost Merchant or Lost Opportunity (any product). Check any that still transact or still have an active subscription.", rows: buckets.churned },
  ];

  const marketingAddOn = customers.filter(r => r.marketingAddOn);
  // Marketing: marketing-only customers. A marketing subscription (active,
  // scheduled or unpaid), a completed marketing session, no card transactions.
  const marketing = customers.filter(r => r.marketingSession);
  const marketingGroups = (["billed", "billing_starts", "payment_issue"] as const).map(b => ({
    title: BILLING_LABEL[b] === "Billing starts" ? "Billing starts later" : BILLING_LABEL[b],
    desc: {
      billed: "Active marketing subscription.",
      billing_starts: "Free month or delayed start: the marketing subscription is scheduled and billing hasn't started yet.",
      payment_issue: "Marketing subscription unpaid: a failed payment.",
    }[b],
    billing: b,
    rows: marketing.filter(r => r.marketingBilling === b),
  }));
  const marketingNotCounted = [
    { title: "Paid, no marketing session yet", desc: "Active marketing subscription, but no completed marketing session (discovery, onboarding, brandbook, marketing meeting or catchup).", rows: buckets.marketing_no_discovery },
    { title: "Paused", desc: "Only a paused marketing subscription.", rows: paused.filter(r => r.products.includes("marketing")).map(asAccountRow) },
  ];

  const orderingVolume = ordering.reduce((n, r) => n + r.volume, 0);

  return (
    <div className={styles.page}>
      <div className={styles.wrap}>
        <Link href="/admin" className={styles.back}>← Back to Admin</Link>

        <div className={styles.header}>
          <h1 className={styles.headerTitle}>Live Accounts</h1>
          <p className={styles.meta}>
            Data as of {new Date(data.asOf).toLocaleString("en-US", { timeZone: "America/Chicago" })} CT ·
            transactions {data.since} → {data.until}
            {data.adyenDataThrough && <> · Adyen reports through {data.adyenDataThrough}</>}
          </p>
          <RefreshButton />
        </div>

        {/* One shared list for every company row's tenant picker. */}
        <datalist id={TENANT_DATALIST_ID}>
          {data.tenantOptions.map(t => <option key={t.id} value={t.label} />)}
        </datalist>

        {data.warnings.map(w => (
          <div key={w} className={styles.notice}>{w}</div>
        ))}
        {data.warnings.length > 0 && (
          <div className={styles.notice}>This load had errors and is cached for up to 5 minutes. Use Refresh now to try again.</div>
        )}

        <div className={styles.stats}>
          <div className={styles.stat}>
            <div className={styles.statNum}>{customers.length}</div>
            <div className={styles.statLabel}>Customers</div>
            <div className={styles.statSub}>{ordering.length} ordering · {marketing.length} marketing</div>
            <div className={styles.statSub}>
              Live and not churned: card transactions in the last 30 days (ordering), or a marketing subscription
              with a completed marketing session and no card transactions (marketing). Billing doesn&apos;t decide it,
              so free months count.
            </div>
          </div>
        </div>

        <Drawer title="Ordering" count={ordering.length} line={`${money(orderingVolume)} card volume, last 30 days · ${orderingGroups.map(g => `${g.rows.length} ${g.title.toLowerCase()}`).join(" · ")}`}>
          {orderingGroups.map(g => (
            <SubDrawer
              key={g.title}
              title={g.title}
              desc={g.desc}
              rows={g.rows}
              links={links} reps={reps}
              billingNotes={g.rows === buckets.signed_billing_pending || g.rows === buckets.payment_issue}
              detail={r => r.subscriptions}
            />
          ))}
          <div className={styles.notCounted}>Of these</div>
          <SubDrawer
            title="Also pays for marketing"
            desc="Ordering customers whose subscription includes the AIO Marketing Platform. Counted under Ordering only."
            rows={marketingAddOn.map(asAccountRow)}
            links={links} reps={reps}
            detail={r => r.subscriptions}
          />
          <div className={styles.notCounted}>Not counted</div>
          {orderingNotCounted.map(g => (
            <SubDrawer key={g.title} title={g.title} desc={g.desc} rows={g.rows} links={links} reps={reps} detail={r => r.subscriptions} />
          ))}
        </Drawer>

        <Drawer title="Marketing" count={marketing.length} line={marketingGroups.map(g => `${g.rows.length} ${g.title.toLowerCase()}`).join(" · ")}>
          {marketingGroups.map(g => (
            <SubDrawer
              key={g.title}
              title={g.title}
              desc={g.desc}
              rows={g.rows.map(r => ({ ...asAccountRow(r), billingNote: r.marketingBillingNote }))}
              links={links} reps={reps}
              showVolume={false}
              billingNotes={g.billing !== "billed"}
              detail={r => marketing.find(m => m.key === r.key)!.marketingSession}
            />
          ))}
          <div className={styles.notCounted}>Not counted</div>
          {marketingNotCounted.map(g => (
            <SubDrawer key={g.title} title={g.title} desc={g.desc} rows={g.rows} links={links} reps={reps} showVolume={false} detail={r => r.discovery ?? r.subscriptions} />
          ))}
        </Drawer>

        {fixes.length > 0 && (
          <Drawer title="Suggested HubSpot Tenant Id fixes" count={fixes.length} line="Name matches are guesses: check the restaurant address before changing anything.">
            <div className={styles.panel}>
              <ul className={styles.fixes}>
                {fixes.map(f => (
                  <li key={`${f.companyId}:${f.tenantId}`}>
                    <CompanyLink id={f.companyId} name={f.companyName} />: {f.text}
                  </li>
                ))}
              </ul>
            </div>
          </Drawer>
        )}
      </div>
    </div>
  );
}

const BILLING_LABEL: Record<CustomerRow["billing"], string> = {
  billed: "Billed",
  billing_starts: "Billing starts",
  payment_issue: "Payment issue",
  not_billed: "Not billed",
};

/** A customer row in the shape the Company cell (name + link picker) takes. */
function asAccountRow(r: CustomerRow): AccountRow {
  return { ...r, rowKind: r.companyId ? "company" : "tenant", match: "unmatched", candidates: [], discovery: null };
}

/** A top-level drawer (Ordering, Marketing): closed by default, its count and one line of totals in the title. */
function Drawer({ title, count, line, children }: { title: string; count: number; line: string; children: React.ReactNode }) {
  return (
    <details className={`${styles.section} ${styles.drawer}`}>
      <summary className={styles.drawerSummary}>
        <h2 className={styles.sectionTitle}>
          {title} <span className={styles.sectionCount}>{count}</span>
        </h2>
        <span className={styles.drawerLine}>{line}</span>
      </summary>
      <div className={styles.drawerBody}>{children}</div>
    </details>
  );
}

/**
 * One group inside a drawer, closed by default, largest card volume first.
 * `billingNotes` adds the deal's Billing Notes column (delayed billing, payment issues).
 */
function SubDrawer({ title, desc, rows, links, reps, detail, showVolume = true, billingNotes: showBilling = false }: {
  title: string;
  desc: string;
  rows: AccountRow[];
  links: Record<string, string>;
  reps: Record<string, string>;
  detail: (r: AccountRow) => React.ReactNode;
  showVolume?: boolean;
  billingNotes?: boolean;
}) {
  const sorted = [...rows].sort((a, b) => b.volume - a.volume || (a.companyName ?? "").localeCompare(b.companyName ?? ""));
  return (
    <details className={styles.details}>
      <summary>{title} ({rows.length})</summary>
      <p className={styles.sectionDesc}>{desc}</p>
      {sorted.length === 0 ? (
        <div className={styles.empty}>None.</div>
      ) : (
        <div className={styles.panel}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Company</th>
                <th>Tenant</th>
                {showVolume && <th className={styles.num}>30d volume</th>}
                {showBilling && <th>Billing notes</th>}
                <th>Detail</th>
              </tr>
            </thead>
            <tbody>
              {sorted.map(r => (
                <tr key={r.key}>
                  <td><Company row={r} links={links} reps={reps} /></td>
                  <td>{r.tenantIds.join(", ") || "—"}</td>
                  {showVolume && <td className={styles.num}>{r.volume ? money(r.volume) : "—"}</td>}
                  {showBilling && (
                    <td className={`${styles.sub} ${styles.billingNote}`}>{r.billingNote ?? "No billing note on the deal"}</td>
                  )}
                  <td className={styles.sub}>
                    {detail(r)}
                    {r.notes.map(n => <div key={n} className={styles.warn}>{n}</div>)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </details>
  );
}

function CompanyLink({ id, name }: { id: string; name: string }) {
  const url = hubspotCompanyUrl(id, HUBSPOT_PORTAL_ID);
  return url
    ? <a href={url} target="_blank" rel="noreferrer" className={styles.link}>{name}</a>
    : <span className={styles.name}>{name}</span>;
}

function Company({ row, links, reps }: { row: AccountRow; links: Record<string, string>; reps: Record<string, string> }) {
  const rep = row.companyId ? reps[row.companyId] : undefined;
  const name = row.companyId && row.companyName
    ? <><CompanyLink id={row.companyId} name={row.companyName} />{rep && <span className={styles.rep}> · {rep}</span>}</>
    : <span className={styles.sub}>{row.aioBusinessName ? `${row.aioBusinessName} (no HubSpot company)` : "No company"}</span>;
  const editor = row.rowKind === "tenant"
    ? <LinkEditor kind="tenant" tenantId={row.tenantIds[0]} candidates={row.candidates} manual={row.tenantIds[0] in links} />
    : row.companyId && (
      <LinkEditor
        kind="company"
        companyId={row.companyId}
        manualTenants={Object.keys(links).filter(t => links[t] === row.companyId)}
      />
    );
  return <>{name}{editor}</>;
}
