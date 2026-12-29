import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { AuthError } from "next-auth";
import { signIn } from "@/lib/auth";
import { db } from "@/lib/db/client";
import { customerLoginTokens, merchantApplications } from "@/lib/db/schema";

// Public — clicked as a plain GET navigation from an email client. Naturally
// outside middleware.ts's matcher (lives under /api/customer, not /customer).
// This does a read-only precheck to compute a clean error/redirect target;
// authorize() in auth.ts still does the atomic mark-used+find-or-create as
// the real source of truth.
export async function GET(req: NextRequest) {
  const token = req.nextUrl.searchParams.get("token");
  const [row] = token
    ? await db.select().from(customerLoginTokens).where(eq(customerLoginTokens.token, token)).limit(1)
    : [];

  if (!row || row.usedAt || row.expiresAt.getTime() < Date.now()) {
    return NextResponse.redirect(new URL(await deadLinkPath(row?.applicationId), req.url));
  }

  const dest = row.applicationId ? `/customer/applications/${row.applicationId}` : "/customer";
  try {
    await signIn("credentials", { magicToken: token, redirectTo: dest });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.redirect(new URL(await deadLinkPath(row.applicationId), req.url));
    }
    throw error; // the internal NEXT_REDIRECT "error" — rethrow so navigation happens
  }
}

// Merchants go back to old emails, so a used or expired link for an accepted
// application leads to its lead page (2026-12-29). It never signs in from here:
// /lead/[token]/continue decides that by its own rules.
async function deadLinkPath(applicationId: string | null | undefined): Promise<string> {
  const [app] = applicationId
    ? await db.select().from(merchantApplications).where(eq(merchantApplications.id, applicationId)).limit(1)
    : [];
  return app?.quoteAcceptedAt && app.customerLinkPurpose === "lead_upload" && app.customerLinkToken
    ? `/lead/${app.customerLinkToken}`
    : "/customer/login";
}
