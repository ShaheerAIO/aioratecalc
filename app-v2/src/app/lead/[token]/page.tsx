import Link from "next/link";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { users } from "@/lib/db/schema";
import { maskEmail } from "@/lib/leadAccount";
import { rowToApp, type ApplicationRow } from "@/lib/storage/applicationRow";
import { getLeadApplicationByToken, isQuoteLocked } from "@/lib/leadToken";
import { checklistNotice, getOnboardingModules } from "@/lib/onboardingModules";
import { canRepairFromLead, missingTenantFields } from "@/lib/leadDetails";
import { hasQuoteBasis } from "@/lib/leadQuote";
import { refreshLeadBilling, refreshLeadInvoice } from "@/lib/billing/leadRefresh";
import OnboardingChecklistPanel from "@/components/customer/OnboardingChecklistPanel";
import MissingDetailsDialog from "@/components/customer/MissingDetailsDialog";
import styles from "./lead.module.css";
import shellStyles from "../../customer/customer.module.css";

// The outcomes of /lead/[token]/continue that aren't a sign-in.
async function signInNotice(outcome: string | undefined, row: ApplicationRow): Promise<{ title: string; body: string } | null> {
  switch (outcome) {
    case "sent": {
      const [linked] = row.customerUserId
        ? await db.select({ email: users.email }).from(users).where(eq(users.id, row.customerUserId)).limit(1)
        : [];
      // Masked: whoever holds the link hasn't proven the address is theirs.
      const email = maskEmail(linked?.email ?? row.ownerContact?.email ?? "");
      return { title: "Check Your Email", body: `We've emailed you a sign-in link at ${email}. It's good for 30 minutes.` };
    }
    case "no_email":
      return {
        title: "We Need Your Email",
        body: "We don't have an email on file for you. Ask your AIO representative to add one, then use this link again.",
      };
    case "unavailable":
      return { title: "We Can't Sign You In", body: "This account isn't available. Contact your AIO representative." };
    case "failed":
      return {
        title: "We Couldn't Sign You In",
        body: "Try again in a minute. If it keeps happening, contact your AIO representative.",
      };
    default:
      return null;
  }
}

// Public route — not matched by middleware.ts, no auth. The token itself
// (validated here, server-side) is the only gate. This is the checklist host:
// the quote it used to open on lives at /lead/[token]/quote.
export default async function LeadPage({ params, searchParams }: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ fix?: string; signin?: string }>;
}) {
  const { token } = await params;
  const { fix, signin } = await searchParams;
  const lookup = await getLeadApplicationByToken(token);

  if (!lookup.ok) {
    return (
      <div className={styles.centered}>
        <div className={styles.centeredInner}>
          <h1 className={styles.title}>{lookup.reason === "expired" ? "Link Expired" : "Invalid Link"}</h1>
          <p className={styles.subtitle}>Ask your AIO representative for a new link.</p>
        </div>
      </div>
    );
  }

  // A draft, or a live quote a rep has since edited past a limit and sent back
  // for an admin's approval (2026-11-02). Nothing on it is final, so no
  // figures and nothing to act on — just the reason, in the link-error style.
  if (isQuoteLocked(lookup.row)) {
    return (
      <div className={styles.centered}>
        <div className={styles.centeredInner}>
          <h1 className={styles.title}>Your Quote Is Being Updated</h1>
          <p className={styles.subtitle}>Your AIO rep will let you know when it&apos;s ready.</p>
        </div>
      </div>
    );
  }

  // Where /lead/[token]/continue sends a merchant it didn't sign in.
  const notice = lookup.row.quoteAcceptedAt ? await signInNotice(signin, lookup.row) : null;
  if (notice) {
    return (
      <div className={styles.centered}>
        <div className={styles.centeredInner}>
          <h1 className={styles.title}>{notice.title}</h1>
          <p className={styles.subtitle}>
            {notice.body} <Link href={`/lead/${token}`}>Back to your checklist</Link>
          </p>
        </div>
      </div>
    );
  }

  // The merchant signs and pays on HubSpot, which never sends them back here
  // — so viewing this page is one of only two moments we can notice they did.
  // Records the acceptance and emails their account link when it fires; a
  // no-op otherwise. See lib/billing/leadRefresh.ts.
  const app = await refreshLeadInvoice(await refreshLeadBilling(rowToApp(lookup.row)));
  const businessName = app.business?.dba || app.business?.legalName || null;

  // basePath is THIS checklist route — every other module's href
  // (billing/adyen/payroll/foodbuy/edit) is irrelevant regardless of what it
  // resolves to under it: OnboardingChecklistPanel's signInHref override
  // replaces it whenever the module is unlocked, and the lock note replaces
  // it otherwise. quoteHref is separate (see OnboardingModulesOpts in
  // onboardingModules.ts) because this host, unlike the authenticated one,
  // has no tabs — the quote lives one level below, on its own route — so
  // "Review & Sign"/"View Quote" must point there directly rather than back
  // at this page.
  const basePath = `/lead/${token}`;

  // The repair dialog is offered ONLY when it can finish the job — a row also
  // missing something it can't touch (a legal address) would otherwise get a
  // CTA that leaves it just as stuck. Those fall through to the default
  // `${basePath}/edit`, which this host's sign-in override then turns into the
  // signed-in path, which is the honest answer for a repair this can't make.
  const repairable = canRepairFromLead(app);
  const missing = repairable ? missingTenantFields(app) : [];

  const modules = getOnboardingModules(app, {
    basePath,
    quoteHref: `${basePath}/quote`,
    // Opens the dialog below. A query param rather than a route because the
    // module model carries an href, not a callback, and because the merchant
    // should land back on their checklist with it open rather than on a page
    // of their own that they then have to navigate out of.
    detailsHref: repairable ? `${basePath}?fix=details` : undefined,
    // The authenticated host's `${basePath}/billing` redirect needs a session,
    // so this host sends a signed-but-unpaid merchant to its own quote route
    // instead — it serves the same hosted-quote link, publicly.
    billingHref: `${basePath}/quote`,
    hasQuote: hasQuoteBasis(app),
  });

  return (
    <div className={shellStyles.shell}>
      <div className={shellStyles.container}>
        <h1 className={shellStyles.title}>{businessName || "Your Application"}</h1>
        <p className={shellStyles.subtitle}>Here&apos;s what&apos;s left to finish setting up your account.</p>
        <OnboardingChecklistPanel
          modules={modules}
          notice={checklistNotice(app, { billingHref: `${basePath}/quote`, foodbuyLocked: true })}
          // /continue only signs in after acceptance; null locks the rows until then.
          signInHref={app.quoteAcceptedAt ? `${basePath}/continue` : null}
        />
        {missing.length > 0 && (
          <MissingDetailsDialog token={token} fields={missing} open={fix === "details"} />
        )}
      </div>
    </div>
  );
}
