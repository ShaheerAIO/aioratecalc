# Onboarding (OB) call booker

Product owner, 2026-12-14: book the OB call from EasyOB, picked by the rep or the customer, instead of
HubSpot booking it on one person's calendar. That way meant giving each person a paid HubSpot seat
and adding them to workflows by hand. Cole's requirement: the invite goes to **growth@aioapp.com, the
sales rep, the AIO buddy and the customer**, and a **linked meeting is logged in HubSpot**.

## Why Graph and not HubSpot's Outlook integration
HubSpot only sends an Outlook invite when someone books a **scheduling page**:
- A scheduling page needs an owner with a Core, Sales or Service seat and a connected calendar.
- Team and round-robin pages need Sales or Service seats.
- The page's availability is its owner's calendar only.

The CRM Meetings API (`/crm/v3/objects/meetings`) **logs** a meeting and sends no invite. So the
native route brings back the per-buddy seat cost. Decided 2026-12-14:
- Graph sends the invite.
- The HubSpot API logs the meeting.

The trade-off: **a reschedule made in Outlook does not update HubSpot.** Reschedule and cancel go
through EasyOB.

## Who is who on the invite
- **Organizer: the deal's AiO Buddy.**
  - The event is created on the buddy's own calendar, with a Teams link.
  - `aio_buddy` is a deal enumeration that **references OWNER** (verified), so its value is a HubSpot
    owner id. The email comes from `/crm/v3/owners/{id}`.
  - The deal's `aio_buddy` is a **calculated (read-only) property**: a PATCH is refused with
    `READ_ONLY_VALUE`. It mirrors the associated **company's `aio_buddy_cs`** ("AiO Buddy"); 12 of
    12 sampled deals matched. To set or change a buddy, set `aio_buddy_cs` on the company, and the
    deal follows within seconds. It is unrelated to the deal's `aio_buddy_assigned`.
  - The buddy must exist as a HubSpot user (owner), but needs no paid seat for that.
- **Attendees:**
  - growth@ (`OB_CALL_GROWTH_EMAIL`, default `growth@aioapp.com`). It is only a recipient, never
    the organizer.
  - The rep's **verified** address. This is `resolveSender`, the same check that gates
    `hs_sender_email`, so a seeded dev row never lands on a merchant's invite. An unverified rep is
    left off the invite, not refused.
  - The customer: `ownerContact.email`.

## Graph access
- It uses the **application** permission `Calendars.ReadWrite`, **on the `AIO Document Send`
  registration** (the transactional-email app, see `email.md`), through the same `MAIL_GRAPH_*`
  tenant, client id and secret email uses. No new env vars.
- **Moved 2026-12-16** (product owner) from `EasyOB Staff Sign-In`, where it was first granted
  2026-12-14. The staff sign-in secret no longer needs calendar rights.
- Verified 2026-12-16: the Document Send token's `roles` are `["Calendars.ReadWrite", "Mail.Send"]`.
- **The Exchange fence was REMOVED 2026-12-21** (product owner: "just remove the policy"). The app's
  `ApplicationAccessPolicy` ("AIO document send: documents mailbox only", `RestrictAccess` scoped to
  the `AIO App Senders` group, whose only member was `aiodocuments@`) covered Calendar as well as
  Mail, so every staff calendar returned `403 ErrorAccessDenied ... Blocked by tenant configured
  AppOnly AccessPolicy settings`. It was removed with `Remove-ApplicationAccessPolicy`. **Trade-off,
  accepted:** the app can now read and write every mailbox's calendar AND send mail as any mailbox in
  the tenant; EasyOB's code still only sends as `aiodocuments@`. No per-buddy setup is needed any more.
  Exchange caches these policies, so a change takes up to about an hour to reach Graph (`Test-
  ApplicationAccessPolicy` reports the new state at once). Health check: a client-credentials token
  for the app, then `GET /users/{email}/calendar` for a staff mailbox should return 200. To restore the
  fence: `New-ApplicationAccessPolicy -AppId 747446ca-b3c9-4537-b2b5-066de0264e70 -PolicyScopeGroupId
  "AIO App Senders" -AccessRight RestrictAccess -Description "AIO document send: documents mailbox only"`.
  Other apps in the tenant keep their own policies; this removal touched only this app.

## Flow (`lib/actions/obCall.ts`)
1. `getObCallSlotsAction`:
   - Reads the buddy's free/busy (`getSchedule`; busy, OOF and tentative all block).
   - Builds the slots with `generateSlots` (`lib/obCall.ts`).
   - Only slot times and the buddy's first name reach the browser.
2. `bookObCallAction`, in this order:
   1. Check the slot against the policy (`isOfferableStart`).
   2. **Re-check** that hour on the buddy's calendar.
   3. Graph `POST /users/{buddy}/events`, with `transactionId` = sha256(app id | start), so a retry
      returns the same event.
   4. HubSpot meeting.
   5. One column-only DB write.
   - **A HubSpot failure does not undo the booking**, because the invites are already out. It is
     stored as `hubspotError`, and staff see a "Log in HubSpot" retry (`retryObCallHubspotAction`).
3. `rescheduleObCallAction`:
   - PATCHes the event; Graph sends updates.
   - Updates the HubSpot meeting's times.
   - Refuses if the deal's buddy has changed since booking. Cancel and rebook instead.
4. `cancelObCallAction` (staff only):
   - Calls Graph `/cancel`, which sends the cancellation.
   - Sets the HubSpot meeting's `hs_meeting_outcome` to `CANCELED`.
   - Stores `status: "cancelled"`. A new booking is then allowed.

**Callers:**
- Staff go through `getEffectiveRole` + `getApplication`, so a rep reaches only their own rows.
- A customer goes through `getCustomerSession` + `getApplicationForCustomer`, and **only once
  `quoteAcceptedAt` is set**.
- Customers can book and reschedule, but not cancel.

**Refusals (nothing is sent):**
- No deal.
- No `aio_buddy`.
- The owner has no email.
- No customer email.
- The slot is outside the policy or already taken.
- A booking already exists.

A customer sees one plain sentence; staff see the fix.

## HubSpot meeting
- `POST /crm/v3/objects/meetings` with the **billing** token.
- Properties:
  - `hs_activity_type: "Onboarding Call"`, an existing option (verified). `liveAccounts.ts` already
    ignores this type for marketing sessions.
  - `hs_meeting_outcome: SCHEDULED`.
  - `hubspot_owner_id` = the buddy.
  - The Teams URL as `hs_meeting_location` / `hs_meeting_external_url`.
- Associations, all `HUBSPOT_DEFINED`:
  - deal **212**
  - contact **200**: `hubspotIds.contactId`, else found by the customer's email
  - company **188**: `tenantLink.hubspotCompanyId`
- Meeting WRITE with the billing token was live-verified 2026-12-15 (see Status).

## Slot policy (`OB_CALL_POLICY`, code constants)
- 60-minute calls, starting on the hour.
- Monday to Friday, 9:00–17:00 `America/New_York`. DST is handled through `Intl`.
- Never today or tomorrow (ET): the first slot is two calendar days out, so every slot is more than
  24 hours away. From a Thursday or Friday, the first slot is Monday.
- The horizon is 21 days.
- No holidays calendar: the buddy's own OOF blocks those days.

## Storage
`merchant_applications.ob_call` jsonb (migration `0036_ob_call.sql`, additive, nullable), typed
`ObCall`.
- Mapped by `rowToApp`, and **absent from `appToRow`**.
- Written only by `PostgresAdapter.saveObCall`, a column-only UPDATE scoped to the rep's own row or
  the customer's linked row (the same rule as `handoff_survey`).

**Drizzle selects every schema column, so the migration must be applied BEFORE a deploy that
includes this code, or every application read fails.**

## UI
- `components/dashboard/ObCallPanel.tsx`: the "Onboarding call" section on the account detail panel
  (owner rep or admin), below Sales handoff.
- `components/obCall/SlotPicker.tsx` (shared): days, then times, shown in the viewer's time zone.
- Customer side:
  - The `ob_call` row in `onboardingModules.ts`. It is locked by `applyLock` until acceptance.
  - Page: `/customer/applications/[id]/onboarding-call` (`components/customer/ObCallStep.tsx`).

## Status
- **Admin-only (product owner, 2026-12-16)** while the Exchange fence is open. `OB_CALL_ADMIN_ONLY`
  (`lib/obCall.ts`) refuses reps and customers in every action before anything is read, hides the
  dashboard panel from reps, and 404s the customer page. The customer's module row has its own switch,
  `SHOW_OB_CALL_MODULE` (`onboardingModules.ts`, kept import-free), set false. To open it up: set the
  first false and the second true. `obCallActions.test.ts` runs with the switch off (the paths kept for
  later); `obCallAdminOnly.test.ts` checks it on.
- Unit-tested: `lib/__tests__/obCall.test.ts` and `obCallActions.test.ts`.
- **Live-verified, read-only (2026-12-15):** `npx tsx scripts/probe-ob-call.ts 382679689921`
  resolved buddy Muhammad Ibrahim and returned his real free slots, with his busy blocks removed.
- **Migrations 0035 and 0036 applied to production Neon (2026-12-15)**; the ledger is at id 37.
- **Live booking verified (2026-12-15)** on test deal 348605802217 (Shaheer's Test). Its company's
  `aio_buddy_cs` was set to Shaheer for this.
  - `probe-ob-call.ts --book` created a Teams event on the buddy's calendar.
  - It logged HubSpot meeting 438104804079: `hs_activity_type` "Onboarding Call", owner = buddy,
    associated with the deal. This proves the billing token can write meetings.
  - It then marked the meeting CANCELED and cancelled the event.
- **Not yet verified:** a browser walkthrough of the panel and the customer page, which would be the
  full action path with all four attendees and the contact and company associations.
