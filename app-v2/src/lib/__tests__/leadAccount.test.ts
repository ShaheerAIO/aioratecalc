import { describe, expect, it } from "vitest";
import { decideLeadSignIn, maskEmail } from "@/lib/leadAccount";

type Input = Parameters<typeof decideLeadSignIn>[0];
const user = (over: Partial<NonNullable<Input["linkedUser"]>> = {}) => ({
  id: "u1", email: "ana@tortapalace.com", role: "customer", disabledAt: null, ...over,
});
const decide = (over: Partial<Input> = {}) => decideLeadSignIn({
  accepted: true, linkedUser: null, hasOtherApplications: false,
  ownerEmail: "ana@tortapalace.com", emailMatches: [], ...over,
});

describe("decideLeadSignIn", () => {
  it("refuses before the quote is accepted, whoever is linked", () => {
    expect(decide({ accepted: false })).toEqual({ kind: "not_accepted" });
    expect(decide({ accepted: false, linkedUser: user(), emailMatches: [user()] })).toEqual({ kind: "not_accepted" });
  });

  describe("with a linked account", () => {
    it("signs in to it, by its own email rather than the owner's", () => {
      const linked = user({ email: "Billing@TortaPalace.com" });
      expect(decide({ linkedUser: linked, emailMatches: [linked] }))
        .toEqual({ kind: "sign_in", email: "Billing@TortaPalace.com" });
    });

    it("signs in even with no owner email on file", () => {
      expect(decide({ linkedUser: user(), emailMatches: [user()], ownerEmail: null }).kind).toBe("sign_in");
    });

    it("emails a link instead when the account has other applications", () => {
      expect(decide({ linkedUser: user(), emailMatches: [user()], hasOtherApplications: true }))
        .toEqual({ kind: "email_link", email: "ana@tortapalace.com" });
    });

    it("emails a link instead when a second account shares the address in another case", () => {
      const twin = user({ id: "u2", email: "Ana@TortaPalace.com" });
      expect(decide({ linkedUser: user(), emailMatches: [twin, user()] }).kind).toBe("email_link");
    });

    it("refuses a disabled or staff account, or one sharing its address with either", () => {
      for (const bad of [{ disabledAt: new Date() }, { role: "rep" }, { role: "admin" }]) {
        expect(decide({ linkedUser: user(bad), emailMatches: [user(bad)] })).toEqual({ kind: "unavailable" });
        expect(decide({ linkedUser: user(), emailMatches: [user(), user({ id: "u2", ...bad })] })).toEqual({ kind: "unavailable" });
      }
    });
  });

  describe("with no linked account", () => {
    it("creates one when nobody has the owner email", () => {
      expect(decide({ ownerEmail: " Ana@TortaPalace.com " })).toEqual({ kind: "create", email: "ana@tortapalace.com" });
    });

    it("never signs in to an existing account on that email, only emails it", () => {
      expect(decide({ emailMatches: [user({ email: "Ana@TortaPalace.com" })] }))
        .toEqual({ kind: "email_link", email: "Ana@TortaPalace.com" });
    });

    it("refuses when that email is a staff or disabled account", () => {
      expect(decide({ emailMatches: [user({ role: "rep" })] })).toEqual({ kind: "unavailable" });
      expect(decide({ emailMatches: [user({ role: "admin" })] })).toEqual({ kind: "unavailable" });
      expect(decide({ emailMatches: [user({ disabledAt: new Date() })] })).toEqual({ kind: "unavailable" });
    });

    it("refuses with no email on file", () => {
      expect(decide({ ownerEmail: null })).toEqual({ kind: "no_email" });
      expect(decide({ ownerEmail: "  " })).toEqual({ kind: "no_email" });
    });
  });
});

describe("maskEmail", () => {
  it("keeps the first letter and the domain", () => {
    expect(maskEmail("ana@tortapalace.com")).toBe("a•••@tortapalace.com");
    expect(maskEmail("not-an-email")).toBe("•••");
    expect(maskEmail("")).toBe("•••");
  });
});
