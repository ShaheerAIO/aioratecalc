import { describe, it, expect, vi, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { hashSync } from "bcryptjs";
import { Auth, raw, skipCSRFCheck, type AuthConfig } from "@auth/core";
import { users, customerLoginTokens } from "@/lib/db/schema";
import { db, resetTables, rowsOf, type Row } from "./fakeAuthDb";

// Every customer lookup by email, against the case a merchant actually types.
//
// The magic-link branch of authorize() creates a customer row under the token's
// address exactly as the rep typed it, while the lead link stores it lowercased.
// Postgres `=` on text is case-sensitive, so each exact lookup failed on a
// capital letter (2026-10-29). The real code runs here; only Postgres is faked,
// with its own case semantics (fakeAuthDb.ts).
//
// Also covers what authorize() accepts at all: customers have had no password
// since 2026-12-29, and the admin breakglass is the only one left.

const h = vi.hoisted(() => ({
  signInCalls: [] as Array<[string, Record<string, unknown>]>,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/client", () => ({ db }));
// next-auth's own entry imports next/server, which doesn't resolve under
// Vitest; its providers are thin re-exports of @auth/core's. Capturing the
// config handed to NextAuth() is all that's needed to drive Auth() directly.
vi.mock("next-auth", () => ({
  default: (config: AuthConfig) => {
    (globalThis as { __authConfig?: AuthConfig }).__authConfig = config;
    return { signIn: async (provider: string, opts: Record<string, unknown>) => { h.signInCalls.push([provider, opts]); } };
  },
  AuthError: class AuthError extends Error {},
}));
vi.mock("next-auth/providers/credentials", async () => await import("@auth/core/providers/credentials"));
vi.mock("next-auth/providers/microsoft-entra-id", async () => await import("@auth/core/providers/microsoft-entra-id"));
vi.mock("next/server", () => ({ NextResponse: { redirect: (url: URL) => ({ redirectedTo: String(url) }) } }));

await import("@/lib/auth");
const authConfig = (globalThis as { __authConfig?: AuthConfig }).__authConfig!;
const { GET: verifyLink } = await import("@/app/api/customer/verify/route");

/** What signIn("credentials", …) posts to @auth/core. */
async function credentialsSignIn(fields: Record<string, string>) {
  const req = new Request("http://localhost:5001/api/auth/callback/credentials", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...fields, callbackUrl: "/customer" }),
  });
  const res = (await Auth(req, {
    ...authConfig,
    secret: "test-secret-test-secret-test-secret",
    trustHost: true,
    basePath: "/api/auth",
    raw,
    skipCSRFCheck,
  })) as { redirect?: string; cookies?: Array<{ name: string }> };
  return { redirect: res.redirect, sessionCookie: res.cookies?.some(c => c.name.endsWith("session-token")) ?? false };
}

const PASSWORD = "correct horse battery";

function customer(email: string, over: Partial<Row> = {}): Row {
  return { id: randomUUID(), email, name: "ana", role: "customer", passwordHash: hashSync(PASSWORD, 4), disabledAt: null, ...over };
}

function loginToken(email: string): Row {
  return { id: randomUUID(), email, token: randomUUID(), applicationId: null, usedAt: null, expiresAt: new Date(Date.now() + 60_000) };
}

beforeEach(() => {
  resetTables();
  h.signInCalls.length = 0;
});

const admin = (email: string, over: Partial<Row> = {}) => customer(email, { role: "admin", ...over });
const REFUSED = { type: "CredentialsSignin" };

describe("password sign-in", () => {
  it("refuses a customer scope even with the correct password", async () => {
    rowsOf(users).push(customer("ana@tortapalace.com"));
    await expect(credentialsSignIn({ email: "ana@tortapalace.com", password: PASSWORD, scope: "customer" }))
      .rejects.toMatchObject(REFUSED);
  });

  it("refuses a missing or unknown scope, for an admin too", async () => {
    rowsOf(users).push(customer("ana@tortapalace.com"), admin("admin@aioapp.com"));
    await expect(credentialsSignIn({ email: "ana@tortapalace.com", password: PASSWORD })).rejects.toMatchObject(REFUSED);
    await expect(credentialsSignIn({ email: "admin@aioapp.com", password: PASSWORD })).rejects.toMatchObject(REFUSED);
    await expect(credentialsSignIn({ email: "admin@aioapp.com", password: PASSWORD, scope: "customer" }))
      .rejects.toMatchObject(REFUSED);
  });

  it("refuses customer and rep rows on the breakglass scope", async () => {
    rowsOf(users).push(customer("ana@tortapalace.com"), customer("rep@aioapp.com", { role: "rep" }));
    await expect(credentialsSignIn({ email: "ana@tortapalace.com", password: PASSWORD, scope: "breakglass" }))
      .rejects.toMatchObject(REFUSED);
    await expect(credentialsSignIn({ email: "rep@aioapp.com", password: PASSWORD, scope: "breakglass" }))
      .rejects.toMatchObject(REFUSED);
  });

  it("signs an admin in through breakglass, whatever case or spacing the email is typed in", async () => {
    rowsOf(users).push(admin("admin@aioapp.com"));
    for (const email of ["admin@aioapp.com", " Admin@AIOapp.com "]) {
      const res = await credentialsSignIn({ email, password: PASSWORD, scope: "breakglass" });
      expect(res.sessionCookie).toBe(true);
    }
  });

  it("still refuses a wrong password or a disabled admin", async () => {
    rowsOf(users).push(admin("admin@aioapp.com"), admin("old@aioapp.com", { disabledAt: new Date() }));
    await expect(credentialsSignIn({ email: "admin@aioapp.com", password: "wrong password", scope: "breakglass" }))
      .rejects.toMatchObject(REFUSED);
    await expect(credentialsSignIn({ email: "old@aioapp.com", password: PASSWORD, scope: "breakglass" }))
      .rejects.toMatchObject(REFUSED);
  });
});

describe("customer magic link", () => {
  // Acceptance and the rep's "send link" mint tokens from ownerContact.email as
  // the rep typed it. An exact lookup missed the merchant's existing account
  // and created a second one under the other casing.
  it("resolves a rep-cased acceptance token to the existing account instead of creating another", async () => {
    const account = customer("ana@tortapalace.com");
    rowsOf(users).push(account);
    const token = loginToken("Ana@TortaPalace.com");
    rowsOf(customerLoginTokens).push(token);

    const res = await credentialsSignIn({ magicToken: String(token.token) });
    expect(res.sessionCookie).toBe(true);
    expect(token.usedAt).toBeInstanceOf(Date);
    expect(rowsOf(users)).toEqual([account]);
  });

  it("goes straight to the destination from a verify link, password or not", async () => {
    const account = customer("ana@tortapalace.com", { passwordHash: null });
    rowsOf(users).push(account);
    const plain = loginToken("Ana@TortaPalace.com");
    const forApp: Row = { ...loginToken("Ana@TortaPalace.com"), applicationId: "app-1" };
    rowsOf(customerLoginTokens).push(plain, forApp);

    for (const { token } of [plain, forApp]) {
      const url = new URL(`http://localhost:5001/api/customer/verify?token=${token}`);
      await verifyLink({ nextUrl: url, url: String(url) } as never);
    }
    expect(h.signInCalls).toEqual([
      ["credentials", { magicToken: plain.token, redirectTo: "/customer" }],
      ["credentials", { magicToken: forApp.token, redirectTo: "/customer/applications/app-1" }],
    ]);
  });
});
