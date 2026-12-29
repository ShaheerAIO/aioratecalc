import { describe, it, expect, vi, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { users, customerLoginTokens, merchantApplications } from "@/lib/db/schema";
import { db, resetTables, rowsOf, type Row } from "./fakeAuthDb";

// GET /lead/[token]/continue: the merchant's lead link signs them in, every
// time (2026-12-29). signIn() here runs the REAL authorize() against the fake
// tables, so "signed in as" is the account the session would actually name.

type Authorize = (credentials: Record<string, unknown>) => Promise<{ id: string } | null>;

const h = vi.hoisted(() => ({
  authorize: null as unknown,
  signedInAs: [] as string[],
  emails: [] as Array<{ to: string; url: string }>,
  emailSent: true,
  onSignIn: null as (() => void) | null,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/client", () => ({ db }));
vi.mock("next/server", () => ({ NextResponse: { redirect: (url: URL) => ({ redirectedTo: url.pathname + url.search }) } }));
vi.mock("next-auth", () => {
  class AuthError extends Error {}
  return {
    AuthError,
    default: (config: { providers: Array<{ authorize?: unknown }> }) => {
      h.authorize = config.providers.find(p => p.authorize)!.authorize;
      return {
        signIn: async (_provider: string, { redirectTo, ...credentials }: Record<string, unknown>) => {
          h.onSignIn?.();
          const user = await (h.authorize as Authorize)(credentials);
          if (!user) throw new AuthError("CredentialsSignin");
          h.signedInAs.push(user.id);
          throw Object.assign(new Error("NEXT_REDIRECT"), { redirectTo });
        },
      };
    },
  };
});
vi.mock("next-auth/providers/credentials", () => ({ default: (config: object) => config }));
vi.mock("next-auth/providers/microsoft-entra-id", () => ({ default: () => ({}) }));
vi.mock("@/lib/adapters/email", () => ({
  sendMagicLinkEmail: async (to: string, url: string) => {
    h.emails.push({ to, url });
    return h.emailSent ? { sent: true, devUrl: null } : { sent: false, devUrl: url };
  },
}));

const { GET } = await import("@/app/lead/[token]/continue/route");
const { GET: verifyLink } = await import("@/app/api/customer/verify/route");

const TOKEN = "tok-1";
const LEAD = `/lead/${TOKEN}`;
const APP = "/customer/applications/app-1";
const PAST = new Date(Date.now() - 86_400_000);
const FUTURE = new Date(Date.now() + 86_400_000);

/** Where the merchant ends up: the app they were signed in to, or the page they were sent back to. */
async function landing(request: () => Promise<unknown>): Promise<string> {
  try {
    const res = await request();
    return (res as unknown as { redirectedTo: string }).redirectedTo;
  } catch (error) {
    const { redirectTo } = error as { redirectTo?: string };
    if (!redirectTo) throw error;
    return redirectTo;
  }
}

const go = (token = TOKEN) => landing(() =>
  GET({ url: `http://localhost:5001/lead/${token}/continue` } as never, { params: Promise.resolve({ token }) }));

const openEmailed = (token: string) => {
  const url = new URL(`http://localhost:5001/api/customer/verify?token=${token}`);
  return landing(() => verifyLink({ nextUrl: url, url: String(url) } as never));
};

function application(over: Partial<Row> = {}): Row {
  const row = {
    id: "app-1", customerUserId: null, customerLinkToken: TOKEN, customerLinkPurpose: "lead_upload",
    customerLinkExpiresAt: FUTURE, quoteAcceptedAt: PAST, ownerContact: { email: "Ana@TortaPalace.com" }, ...over,
  };
  rowsOf(merchantApplications).push(row);
  return row;
}

function account(over: Partial<Row> = {}): Row {
  const row = { id: randomUUID(), email: "ana@tortapalace.com", name: "ana", role: "customer", passwordHash: null, disabledAt: null, ...over };
  rowsOf(users).push(row);
  return row;
}

beforeEach(() => {
  resetTables();
  h.signedInAs.length = 0;
  h.emails.length = 0;
  h.emailSent = true;
  h.onSignIn = null;
});

const expectNoSession = () => expect(h.signedInAs).toEqual([]);

describe("signing in from the lead link", () => {
  it("creates the account on the first visit and signs in to the same one on every later visit", async () => {
    const app = application();
    expect(await go()).toBe(APP);
    expect(await go()).toBe(APP);
    expect(await go()).toBe(APP);

    expect(rowsOf(users)).toHaveLength(1);
    const [created] = rowsOf(users);
    expect(created).toMatchObject({ email: "ana@tortapalace.com", role: "customer" });
    expect(app.customerUserId).toBe(created.id);
    expect(h.signedInAs).toEqual([created.id, created.id, created.id]);
    expect(h.emails).toEqual([]);
  });

  it("signs in to the linked account by its own email, not the owner contact's", async () => {
    const linked = account({ email: "Billing@TortaPalace.com" });
    const other = account({ email: "ana@tortapalace.com" });
    application({ customerUserId: linked.id });
    expect(await go()).toBe(APP);
    expect(h.signedInAs).toEqual([linked.id]);
    expect(h.signedInAs).not.toContain(other.id);
  });

  it("mints a token that is spent by the sign-in and lives a minute at most", async () => {
    application();
    await go();
    const [token] = rowsOf(customerLoginTokens);
    expect(token).toMatchObject({ applicationId: "app-1", usedAt: expect.any(Date) });
    expect((token.expiresAt as Date).getTime()).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it("still works after the link's expiry once the quote is accepted", async () => {
    application({ customerLinkExpiresAt: PAST });
    expect(await go()).toBe(APP);
  });
});

describe("sent back to the lead page", () => {
  it("when the quote isn't accepted", async () => {
    application({ quoteAcceptedAt: null });
    expect(await go()).toBe(LEAD);
    expectNoSession();
    expect(rowsOf(users)).toEqual([]);
  });

  it("when the link expired without an acceptance, or doesn't exist", async () => {
    application({ quoteAcceptedAt: null, customerLinkExpiresAt: PAST });
    expect(await go()).toBe(LEAD);
    expect(await go("nope")).toBe("/lead/nope");
    expectNoSession();
  });

  it("when there is no email to make an account for", async () => {
    application({ ownerContact: null });
    expect(await go()).toBe(`${LEAD}?signin=no_email`);
    expectNoSession();
  });

  it("when the account is staff or disabled, linked or merely matched by email", async () => {
    for (const bad of [{ role: "rep" }, { role: "admin" }, { disabledAt: new Date() }]) {
      for (const linked of [true, false]) {
        resetTables();
        const user = account(bad);
        application({ customerUserId: linked ? user.id : null });
        expect(await go()).toBe(`${LEAD}?signin=unavailable`);
      }
    }
    expectNoSession();
    expect(h.emails).toEqual([]);
  });

  it("when authorize() refuses the sign-in", async () => {
    const linked = account();
    application({ customerUserId: linked.id });
    h.onSignIn = () => { linked.disabledAt = new Date(); };
    expect(await go()).toBe(`${LEAD}?signin=failed`);
    expectNoSession();
  });
});

describe("emailing a one-time link instead", () => {
  const expectEmailed = async (to: string, accountId: string) => {
    expectNoSession();
    expect(h.emails).toHaveLength(1);
    expect(h.emails[0].to).toBe(to);
    const token = new URL(h.emails[0].url).searchParams.get("token");
    expect(new URL(h.emails[0].url).pathname).toBe("/api/customer/verify");
    expect(rowsOf(customerLoginTokens)).toMatchObject([{ token, email: to, applicationId: "app-1", usedAt: null }]);
    // …and the link in that inbox opens the account it was sent to.
    expect(await (h.authorize as Authorize)({ magicToken: token })).toMatchObject({ id: accountId });
  };

  it("when the account has other applications", async () => {
    const owner = account();
    application({ customerUserId: owner.id });
    application({ id: "app-2", customerUserId: owner.id, customerLinkToken: "tok-2" });
    expect(await go()).toBe(`${LEAD}?signin=sent`);
    await expectEmailed("ana@tortapalace.com", owner.id);
  });

  it("when an account already exists on the owner email, which it then links", async () => {
    const existing = account();
    const app = application();
    expect(await go()).toBe(`${LEAD}?signin=sent`);
    expect(app.customerUserId).toBeNull();
    await expectEmailed("ana@tortapalace.com", existing.id);
    expect(app.customerUserId).toBe(existing.id);
  });

  it("says so when the email could not be sent, and never exposes the link", async () => {
    account();
    application();
    h.emailSent = false;
    expect(await go()).toBe(`${LEAD}?signin=failed`);
    expectNoSession();
  });
});

describe("races while creating the account", () => {
  const raceOnInsert = (during: () => void) => {
    const insert = vi.spyOn(db, "insert");
    insert.mockImplementationOnce(table => { insert.mockRestore(); during(); return db.insert(table); });
  };

  it("emails instead when someone else takes the address first", async () => {
    application();
    let theirs: Row;
    raceOnInsert(() => { theirs = account(); });
    expect(await go()).toBe(`${LEAD}?signin=sent`);
    expectNoSession();
    expect(rowsOf(users)).toEqual([theirs!]);
    expect(h.emails.map(e => e.to)).toEqual(["ana@tortapalace.com"]);
  });

  it("emails instead when they take it in another case, which the unique index allows", async () => {
    application();
    raceOnInsert(() => { account({ email: "Ana@TortaPalace.com" }); });
    expect(await go()).toBe(`${LEAD}?signin=sent`);
    expectNoSession();
  });

  it("signs in to whoever claimed the application, and leaves no orphan account", async () => {
    const app = application();
    let theirs: Row;
    raceOnInsert(() => { theirs = account({ email: "billing@tortapalace.com" }); app.customerUserId = theirs.id; });
    expect(await go()).toBe(APP);
    expect(h.signedInAs).toEqual([theirs!.id]);
    expect(rowsOf(users)).toEqual([theirs!]);
  });
});

// Merchants go back to old emails. A used or expired one-time link leads to the
// lead page of an accepted application, and never signs in by itself.
describe("an emailed one-time link that no longer signs in", () => {
  const emailed = (over: Partial<Row> = {}): Row => {
    const row = {
      id: randomUUID(), token: randomUUID(), email: "ana@tortapalace.com", applicationId: "app-1",
      usedAt: null, expiresAt: FUTURE, ...over,
    };
    rowsOf(customerLoginTokens).push(row);
    return row;
  };
  const DEAD = { used: { usedAt: PAST }, expired: { expiresAt: PAST } };

  for (const [name, dead] of Object.entries(DEAD)) {
    it(`goes to the lead page when ${name}, without signing in`, async () => {
      application({ customerUserId: account().id });
      expect(await openEmailed(String(emailed(dead).token))).toBe(LEAD);
      expectNoSession();
    });

    it(`goes to the login page when ${name} and there is no accepted application with a lead link`, async () => {
      const elsewhere = [
        { quoteAcceptedAt: null },
        { customerLinkToken: null },
        { customerLinkPurpose: "kyc_handoff" },
      ];
      for (const over of elsewhere) {
        resetTables();
        application(over);
        expect(await openEmailed(String(emailed(dead).token))).toBe("/customer/login");
      }
      expect(await openEmailed(String(emailed({ ...dead, applicationId: null }).token))).toBe("/customer/login");
      expectNoSession();
    });
  }

  it("signs in the first time, then goes to the lead page", async () => {
    const user = account();
    application({ customerUserId: user.id });
    const token = String(emailed().token);
    expect(await openEmailed(token)).toBe(APP);
    expect(await openEmailed(token)).toBe(LEAD);
    expect(h.signedInAs).toEqual([user.id]);
  });

  it("goes to the lead page when another click spends it first", async () => {
    application({ customerUserId: account().id });
    const row = emailed();
    h.onSignIn = () => { row.usedAt = new Date(); };
    expect(await openEmailed(String(row.token))).toBe(LEAD);
    expectNoSession();
  });

  it("goes to the login page when the token is unknown", async () => {
    application();
    expect(await openEmailed("nope")).toBe("/customer/login");
    expectNoSession();
  });
});
