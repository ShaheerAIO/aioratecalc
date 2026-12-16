// Probes the onboarding-call booker against LIVE Graph and HubSpot, through the
// shipping adapters.
//
//   npx tsx scripts/probe-ob-call.ts <dealId>
//       READ-ONLY: the deal's aio_buddy → owner → mailbox → free slots.
//
//   npx tsx scripts/probe-ob-call.ts <dealId> --book <startIso> --to <email>
//       Creates a REAL Outlook event on the buddy's calendar inviting <email>
//       (sends a real invite), logs a HubSpot meeting on the deal, then cancels
//       the event (sends a cancellation) and marks the meeting CANCELED. Use a
//       test deal and your own address.
import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());

async function main() {
  const [dealId, ...rest] = process.argv.slice(2);
  if (!dealId) throw new Error("usage: probe-ob-call.ts <dealId> [--book <startIso> --to <email>]");
  const flag = (name: string) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };

  const hs = await import("../src/lib/adapters/hubspot");
  const cal = await import("../src/lib/adapters/graphCalendar");
  const ob = await import("../src/lib/obCall");

  const ownerId = await hs.getDealAioBuddyOwnerId(dealId);
  console.log("aio_buddy owner id:", ownerId);
  if (!ownerId) return;
  const owner = await hs.getOwnerById(ownerId);
  console.log("buddy:", owner);
  if (!owner) return;

  const now = new Date();
  const until = new Date(now.getTime() + (ob.OB_CALL_POLICY.horizonDays + 1) * 86_400_000);
  const busy = await cal.getBusyIntervals(owner.email, now.toISOString(), until.toISOString());
  const slots = ob.generateSlots(busy, now);
  console.log(`busy blocks: ${busy.length}, open slots: ${slots.length}`);
  console.log("first 8:", slots.slice(0, 8).map(s => new Date(s.startIso).toLocaleString("en-US", { timeZone: "America/New_York" }) + " ET"));

  const start = flag("--book");
  const to = flag("--to");
  if (!start) return;
  if (!to) throw new Error("--book needs --to <email>");
  const slot = slots.find(s => s.startIso === new Date(start).toISOString());
  if (!slot) throw new Error(`${start} is not an open slot`);

  const event = await cal.createCalendarEvent(owner.email, {
    subject: "[TEST] AIO Onboarding Call probe",
    bodyHtml: "<p>EasyOB probe. This invite is cancelled right after it is created.</p>",
    startIso: slot.startIso,
    endIso: slot.endIso,
    attendees: [to],
    transactionId: `probe-${dealId}-${slot.startIso}`.slice(0, 64),
  });
  console.log("event:", event);
  try {
    const meetingId = await hs.createDealMeeting({
      dealId, ownerId, title: "[TEST] AIO Onboarding Call probe", bodyHtml: "<p>EasyOB probe</p>",
      startIso: slot.startIso, endIso: slot.endIso, location: event.joinUrl,
    });
    console.log("HubSpot meeting:", meetingId);
    await hs.updateMeeting(meetingId, { hs_meeting_outcome: "CANCELED" });
    console.log("HubSpot meeting marked CANCELED");
  } finally {
    await cal.cancelCalendarEvent(owner.email, event.eventId, "EasyOB probe, cancelled automatically.");
    console.log("event cancelled");
  }
}

main().catch(err => { console.error(err); process.exit(1); });
