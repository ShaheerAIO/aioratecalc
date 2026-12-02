import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { emptyHandoffSurvey } from "@/lib/handoffSurvey";
import type { HandoffSurvey, MerchantApplication } from "@/types/merchant";

// The handoff survey's server actions, against the REAL HubSpot adapter with
// fetch mocked: ownership, the no-deal refusal, the note create → pin →
// persist order, re-posting as an update rather than a duplicate, and the
// request shapes HubSpot is sent. Nothing here reaches HubSpot.

const getEffectiveRole = vi.fn();
const getApplication = vi.fn();
const saveHandoffSurvey = vi.fn();
vi.mock("@/lib/auth/getEffectiveRole", () => ({ getEffectiveRole }));
vi.mock("@/lib/storage/postgresAdapter", () => ({ postgresStorage: { getApplication, saveHandoffSurvey } }));

const { saveHandoffSurveyAction, uploadHandoffPhotoAction, postHandoffSurveyAction } =
  await import("@/lib/actions/handoffSurvey");

const REP = { role: "rep", userId: "rep-1", name: "Sam Rep", isDebug: false };

const survey = (over: Partial<HandoffSurvey> = {}): HandoffSurvey => ({
  ...emptyHandoffSurvey(),
  why: { reasons: "Fees", excitedAbout: "", focusFirst: "" },
  uploads: [{ fileId: "f1", name: "counter.jpg" }],
  install: {
    description: "",
    areas: [{
      id: "a1", name: "Counter", hardwiresRun: "yes", wiringBy: "", wiringByDate: "",
      photos: [{ fileId: "f1", name: "counter.jpg" }], mediaLinks: [],
    }],
  },
  ...over,
});

const app = (over: Partial<MerchantApplication> = {}): MerchantApplication =>
  ({
    id: "app-1",
    ownerUserId: "rep-1",
    hubspotDealId: "deal-9",
    quoteType: "all_in_one",
    quoteLines: [],
    business: { dba: "Torta Palace", legalName: "Torta Palace LLC" },
    handoffSurvey: survey(),
    ...over,
  }) as MerchantApplication;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const fetchMock = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("HUBSPOT_BILLING_PRIVATE_APP_TOKEN", "billing-token");
  vi.stubEnv("HUBSPOT_PRIVATE_APP_TOKEN", "general-token");
  getEffectiveRole.mockResolvedValue(REP);
  saveHandoffSurvey.mockResolvedValue(true);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("ownership", () => {
  it("scopes every load to the caller's role from the session, and refuses another rep's application", async () => {
    getApplication.mockResolvedValue(null); // what getApplication answers a rep for someone else's row
    expect(await saveHandoffSurveyAction("app-1", {})).toEqual({ ok: false, error: "Application not found" });
    expect(await postHandoffSurveyAction("app-1")).toEqual({ ok: false, error: "Application not found" });
    expect(getApplication).toHaveBeenCalledWith({ userId: "rep-1", role: "rep" }, "app-1");
    expect(saveHandoffSurvey).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses without a session", async () => {
    getEffectiveRole.mockResolvedValue(null);
    expect(await postHandoffSurveyAction("app-1")).toEqual({ ok: false, error: "Not authenticated" });
  });
});

describe("saveHandoffSurveyAction", () => {
  it("saves a partial survey, stamped, keeping the stored server-owned fields", async () => {
    const stored = survey({ hubspot: { noteId: "n1", dealId: "deal-9", postedAt: "x", postedByUserId: "rep-1" } });
    getApplication.mockResolvedValue(app({ handoffSurvey: stored }));
    const r = await saveHandoffSurveyAction("app-1", { why: { reasons: "Speed" }, hubspot: null });
    if (!r.ok) throw new Error(r.error);
    expect(r.survey.why.reasons).toBe("Speed");
    expect(r.survey.hubspot?.noteId).toBe("n1");
    expect(r.survey.updatedByUserId).toBe("rep-1");
    expect(saveHandoffSurvey).toHaveBeenCalledWith({ userId: "rep-1", role: "rep" }, "app-1", r.survey);
  });

  it("hands back a storage failure as a message, not a throw", async () => {
    getApplication.mockResolvedValue(app());
    saveHandoffSurvey.mockRejectedValue(new Error("Couldn't save the handoff survey."));
    expect(await saveHandoffSurveyAction("app-1", {})).toEqual({ ok: false, error: "Couldn't save the handoff survey." });
  });
});

describe("uploadHandoffPhotoAction", () => {
  const jpeg = () => new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])], "IMG_1.jpg", { type: "image/jpeg" });

  it("uploads privately to the handoff folder and records the file on the survey's upload list", async () => {
    getApplication.mockResolvedValue(app());
    fetchMock.mockResolvedValue(json({ id: "f2" }, 201));
    const form = new FormData();
    form.append("file", jpeg());
    expect(await uploadHandoffPhotoAction("app-1", form)).toEqual({ ok: true, photo: { fileId: "f2", name: "IMG_1.jpg" } });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.hubapi.com/files/v3/files");
    const body = init.body as FormData;
    expect(body.get("folderPath")).toBe("/EasyOB/Handoff Surveys");
    expect(JSON.parse(body.get("options") as string).access).toBe("PRIVATE");
    expect((body.get("file") as File).type).toBe("image/jpeg");
    expect(saveHandoffSurvey.mock.calls[0][2].uploads).toEqual([
      { fileId: "f1", name: "counter.jpg" }, { fileId: "f2", name: "IMG_1.jpg" },
    ]);
  });

  it("refuses a non-image before calling HubSpot", async () => {
    getApplication.mockResolvedValue(app());
    const form = new FormData();
    form.append("file", new File(["%PDF-1.7"], "x.jpg", { type: "image/jpeg" }));
    const r = await uploadHandoffPhotoAction("app-1", form);
    expect(r.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("names the missing files scope on a 403 and records nothing", async () => {
    getApplication.mockResolvedValue(app());
    fetchMock.mockResolvedValue(new Response("{}", { status: 403 }));
    const form = new FormData();
    form.append("file", jpeg());
    const r = await uploadHandoffPhotoAction("app-1", form);
    expect(r).toEqual({ ok: false, error: expect.stringContaining("missing the files scope") });
    expect(saveHandoffSurvey).not.toHaveBeenCalled();
  });
});

describe("postHandoffSurveyAction", () => {
  it("refuses, with nothing sent, when the application has no deal", async () => {
    getApplication.mockResolvedValue(app({ hubspotDealId: null }));
    const r = await postHandoffSurveyAction("app-1");
    expect(r).toEqual({ ok: false, error: expect.stringContaining("no HubSpot deal yet") });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("first post: creates a note on the deal (214) with the photos attached, pins it, then records the note id", async () => {
    getApplication.mockResolvedValue(app());
    fetchMock
      .mockResolvedValueOnce(json({ id: "note-1" }, 201))
      .mockResolvedValueOnce(json({ id: "deal-9" }));
    const r = await postHandoffSurveyAction("app-1");
    if (!r.ok) throw new Error(r.error);
    expect(r.warning).toBeUndefined();

    const [createUrl, create] = fetchMock.mock.calls[0];
    expect(createUrl).toBe("https://api.hubapi.com/crm/v3/objects/notes");
    expect(create.method).toBe("POST");
    expect(create.headers.Authorization).toBe("Bearer billing-token");
    const body = JSON.parse(create.body);
    expect(body.properties.hs_attachment_ids).toBe("f1");
    expect(body.properties.hs_note_body).toContain("Sales handoff survey: Torta Palace");
    expect(body.properties.hs_note_body).toContain("Posted from EasyOB by Sam Rep");
    expect(body.associations).toEqual([{
      to: { id: "deal-9" },
      types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 214 }],
    }]);

    const [pinUrl, pin] = fetchMock.mock.calls[1];
    expect(pinUrl).toBe("https://api.hubapi.com/crm/v3/objects/deals/deal-9");
    expect(pin.method).toBe("PATCH");
    expect(JSON.parse(pin.body)).toEqual({ properties: { hs_pinned_engagement_id: "note-1" } });

    expect(r.survey.hubspot).toMatchObject({ noteId: "note-1", dealId: "deal-9", postedByUserId: "rep-1" });
    expect(saveHandoffSurvey).toHaveBeenCalledWith({ userId: "rep-1", role: "rep" }, "app-1", r.survey);
  });

  it("re-post: updates the same note and re-pins it, creating nothing", async () => {
    getApplication.mockResolvedValue(app({
      handoffSurvey: survey({ hubspot: { noteId: "note-1", dealId: "deal-9", postedAt: "x", postedByUserId: "rep-1" } }),
    }));
    fetchMock.mockResolvedValueOnce(json({ id: "note-1" })).mockResolvedValueOnce(json({ id: "deal-9" }));
    const r = await postHandoffSurveyAction("app-1");
    if (!r.ok) throw new Error(r.error);

    const [url, update] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.hubapi.com/crm/v3/objects/notes/note-1");
    expect(update.method).toBe("PATCH");
    const props = JSON.parse(update.body).properties;
    expect(Object.keys(props).sort()).toEqual(["hs_attachment_ids", "hs_note_body"]);
    expect(fetchMock.mock.calls.filter(([, i]) => i.method === "POST")).toHaveLength(0);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).properties.hs_pinned_engagement_id).toBe("note-1");
    expect(r.survey.hubspot?.noteId).toBe("note-1");
  });

  it("makes a new note when the old one was deleted in HubSpot", async () => {
    getApplication.mockResolvedValue(app({
      handoffSurvey: survey({ hubspot: { noteId: "gone", dealId: "deal-9", postedAt: "x", postedByUserId: "rep-1" } }),
    }));
    fetchMock
      .mockResolvedValueOnce(new Response("", { status: 404 }))
      .mockResolvedValueOnce(json({ id: "note-2" }, 201))
      .mockResolvedValueOnce(json({ id: "deal-9" }));
    const r = await postHandoffSurveyAction("app-1");
    if (!r.ok) throw new Error(r.error);
    expect(fetchMock.mock.calls[1][1].method).toBe("POST");
    expect(r.survey.hubspot?.noteId).toBe("note-2");
  });

  it("makes a new note on the new deal when the application's deal changed", async () => {
    getApplication.mockResolvedValue(app({
      hubspotDealId: "deal-10",
      handoffSurvey: survey({ hubspot: { noteId: "note-1", dealId: "deal-9", postedAt: "x", postedByUserId: "rep-1" } }),
    }));
    fetchMock.mockResolvedValueOnce(json({ id: "note-3" }, 201)).mockResolvedValueOnce(json({ id: "deal-10" }));
    const r = await postHandoffSurveyAction("app-1");
    if (!r.ok) throw new Error(r.error);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).associations[0].to.id).toBe("deal-10");
    expect(r.survey.hubspot).toMatchObject({ noteId: "note-3", dealId: "deal-10" });
  });

  it("keeps the note id when the pin fails, so the next post updates rather than duplicates", async () => {
    getApplication.mockResolvedValue(app());
    fetchMock.mockResolvedValueOnce(json({ id: "note-1" }, 201)).mockResolvedValueOnce(new Response("{}", { status: 400 }));
    const r = await postHandoffSurveyAction("app-1");
    if (!r.ok) throw new Error(r.error);
    expect(r.warning).toMatch(/wouldn't pin/);
    expect(saveHandoffSurvey.mock.calls[0][2].hubspot.noteId).toBe("note-1");
  });

  it("reports a HubSpot refusal and records nothing", async () => {
    getApplication.mockResolvedValue(app());
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 403 }));
    const r = await postHandoffSurveyAction("app-1");
    expect(r).toEqual({ ok: false, error: expect.stringContaining("missing a scope") });
    expect(saveHandoffSurvey).not.toHaveBeenCalled();
  });

  it("an admin may post any application", async () => {
    getEffectiveRole.mockResolvedValue({ ...REP, role: "admin", userId: "admin-1" });
    getApplication.mockResolvedValue(app());
    fetchMock.mockResolvedValueOnce(json({ id: "note-1" }, 201)).mockResolvedValueOnce(json({}));
    const r = await postHandoffSurveyAction("app-1");
    expect(r.ok).toBe(true);
    expect(getApplication).toHaveBeenCalledWith({ userId: "admin-1", role: "admin" }, "app-1");
  });
});
