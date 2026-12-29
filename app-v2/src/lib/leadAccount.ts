// Pure rules for signing a merchant in from their public lead link
// (/lead/[token]/continue, 2026-12-29). The DB work lives in that route; this
// is split out so the rules are testable without a database.
//
// The link is the merchant's credential, but only for ITS application. Two
// things keep it from becoming more than that:
//   - an account that also holds other applications is never opened by one of
//     their links: a forwarded link for one location must not open the rest,
//   - an account that merely shares the owner email is never opened either. The
//     email is editable from the public link, so matching it proves nothing.
// Both cases email a one-time link to the account's own address instead.

type AccountRow = {
  id: string;
  email: string;
  role: string;
  disabledAt: Date | null;
};

export type LeadSignIn =
  | { kind: "not_accepted" }
  | { kind: "sign_in"; email: string }
  | { kind: "create"; email: string }
  | { kind: "email_link"; email: string }
  | { kind: "no_email" }
  | { kind: "unavailable" };

const usable = (u: AccountRow) => u.role === "customer" && !u.disabledAt;

/**
 * `linkedUser` is the account on the application (`customer_user_id`), if any.
 * `emailMatches` is every users row whose email matches, case-insensitively:
 * the linked account's email when there is one, the owner's otherwise.
 *
 * The matches matter for a linked account too. authorize() resolves a magic
 * token by email, and `users.email` is only unique case-sensitively, so a
 * second row on the same address could be the one that gets signed in.
 */
export function decideLeadSignIn(input: {
  accepted: boolean;
  linkedUser: AccountRow | null;
  hasOtherApplications: boolean;
  ownerEmail: string | null;
  emailMatches: AccountRow[];
}): LeadSignIn {
  const { accepted, linkedUser, hasOtherApplications, emailMatches } = input;
  if (!accepted) return { kind: "not_accepted" };

  if (linkedUser) {
    if (![linkedUser, ...emailMatches].every(usable)) return { kind: "unavailable" };
    const ambiguous = emailMatches.some(u => u.id !== linkedUser.id);
    return { kind: hasOtherApplications || ambiguous ? "email_link" : "sign_in", email: linkedUser.email };
  }

  const ownerEmail = input.ownerEmail?.trim().toLowerCase();
  if (!ownerEmail) return { kind: "no_email" };
  if (emailMatches.length === 0) return { kind: "create", email: ownerEmail };
  if (!emailMatches.every(usable)) return { kind: "unavailable" };
  return { kind: "email_link", email: emailMatches[0].email };
}

/** "ana@tortapalace.com" → "a•••@tortapalace.com" */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  return at < 1 ? "•••" : `${email[0]}•••${email.slice(at)}`;
}
