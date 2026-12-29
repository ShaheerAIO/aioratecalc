import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { AuthError } from "next-auth";
import { signIn } from "@/lib/auth";
import { db } from "@/lib/db/client";
import { customerLoginTokens, merchantApplications, users } from "@/lib/db/schema";
import { sendMagicLinkEmail } from "@/lib/adapters/email";
import { decideLeadSignIn, type LeadSignIn } from "@/lib/leadAccount";
import { getLeadApplicationByToken } from "@/lib/leadToken";
import type { ApplicationRow } from "@/lib/storage/applicationRow";

const EMAILED_TOKEN_TTL_MINUTES = 30;
// Consumed by the signIn() call right after it is minted; never leaves here.
const INLINE_TOKEN_TTL_MINUTES = 1;

// Public, token-gated like the rest of /lead/[token]. The merchant's lead link
// signs them in, every time (2026-12-29, product owner: no customer
// passwords). Who it may sign in, and when it emails a link instead, is
// decided by lib/leadAccount.ts.
//
// ⚠️ This GET signs in, creates accounts and sends email. Never link to it with
// a prefetching next/link: use a plain <a>.
export async function GET(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const backToLead = (signin?: string) =>
    NextResponse.redirect(new URL(`/lead/${encodeURIComponent(token)}${signin ? `?signin=${signin}` : ""}`, req.url));

  // Creating an account only links it; the loop then decides again from what
  // the database says. So a create that lost a race (someone else took the
  // address, or the application) can never sign in on a stale decision.
  for (let attempt = 0; attempt < 3; attempt++) {
    const lookup = await getLeadApplicationByToken(token);
    if (!lookup.ok) return backToLead();
    const app = lookup.row;
    const decision = await decide(app);

    switch (decision.kind) {
      case "not_accepted":
        return backToLead();
      case "no_email":
      case "unavailable":
        return backToLead(decision.kind);
      case "create":
        await createLinkedAccount(app.id, decision.email);
        continue;
      case "email_link": {
        const loginToken = await mintLoginToken(decision.email, app.id, EMAILED_TOKEN_TTL_MINUTES);
        const base = process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000";
        // `devUrl` is deliberately dropped: whoever is here has not proven they
        // own this account, so the link may only ever reach its inbox.
        const { sent } = await sendMagicLinkEmail(decision.email, `${base}/api/customer/verify?token=${loginToken}`);
        return backToLead(sent ? "sent" : "failed");
      }
      case "sign_in": {
        const magicToken = await mintLoginToken(decision.email, app.id, INLINE_TOKEN_TTL_MINUTES);
        try {
          await signIn("credentials", { magicToken, redirectTo: `/customer/applications/${app.id}` });
        } catch (error) {
          if (error instanceof AuthError) return backToLead("failed");
          throw error; // the internal NEXT_REDIRECT "error" — rethrow so navigation happens
        }
        return;
      }
    }
  }
  return backToLead("failed");
}

async function decide(app: ApplicationRow): Promise<LeadSignIn> {
  const [linkedUser] = app.customerUserId
    ? await db.select().from(users).where(eq(users.id, app.customerUserId)).limit(1)
    : [];
  const [otherApplication] = linkedUser
    ? await db.select({ id: merchantApplications.id }).from(merchantApplications)
        .where(and(eq(merchantApplications.customerUserId, linkedUser.id), ne(merchantApplications.id, app.id)))
        .limit(1)
    : [];
  const ownerEmail = app.ownerContact?.email ?? null;
  const email = (linkedUser?.email ?? ownerEmail ?? "").trim().toLowerCase();
  const emailMatches = email
    ? await db.select().from(users).where(sql`lower(${users.email}) = ${email}`)
    : [];

  return decideLeadSignIn({
    accepted: Boolean(app.quoteAcceptedAt),
    linkedUser: linkedUser ?? null,
    hasOtherApplications: Boolean(otherApplication),
    ownerEmail,
    emailMatches,
  });
}

async function createLinkedAccount(applicationId: string, email: string): Promise<void> {
  const [created] = await db.insert(users)
    .values({ email, name: email.split("@")[0], role: "customer" })
    .onConflictDoNothing({ target: users.email })
    .returning({ id: users.id });
  if (!created) return; // someone created this address in between

  const linked = await db.update(merchantApplications)
    .set({ customerUserId: created.id })
    .where(and(eq(merchantApplications.id, applicationId), isNull(merchantApplications.customerUserId)))
    .returning({ id: merchantApplications.id });
  // Another account claimed this application in between. No transactions on
  // neon-http, so undo the row we just made rather than orphan it.
  if (linked.length === 0) await db.delete(users).where(eq(users.id, created.id));
}

async function mintLoginToken(email: string, applicationId: string, ttlMinutes: number): Promise<string> {
  const token = randomUUID();
  await db.insert(customerLoginTokens).values({
    email, token, applicationId, expiresAt: new Date(Date.now() + ttlMinutes * 60 * 1000),
  });
  return token;
}
