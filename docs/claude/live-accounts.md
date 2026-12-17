# Live accounts — `/admin/live-accounts` (hidden)

Admin-only dashboard (read-only against HubSpot, Adyen and AIO; it writes only its own manual links) of which merchants are actually live. Linked from the admin
account dropdown ("Live Accounts", next to Payroll Billing; added 2026-12-11). `admin/layout.tsx` redirects non-admins and `loadLiveAccounts()` re-checks
the role (`getEffectiveRole`). Rendered on every request (`dynamic = "force-dynamic"`) so the role
check always runs. Built 2026-11-19.

**Cached since 2026-12-11** (product owner's choice): a full load took 8–11 s, nearly all of it
HubSpot. `liveAccountsData.ts` wraps the data load (everything after the role check) in
`unstable_cache`, 5 minutes, tag `live-accounts`, shared by every admin. When it expires, the next
visit still gets the old data immediately and a new load runs in the background. The "Refresh now"
button (`refreshLiveAccountsAction`, admin-checked) calls `revalidateTag` so the next render does
a full blocking load. "Data as of" is when the cached load ran. A load with warnings (e.g. HubSpot
rate limits) is cached too, so the page adds a "use Refresh now" notice under the warnings. The
cached function must not read cookies, headers or the session.

## Definition (product owner, 2026-11-19)
- **Ordering is live** when the AIO tenant ran Adyen card transactions in the last 30 days.
  **Billing doesn't decide it** (product owner, 2026-11-19: "if someone is transacting but not paying
  that still counts as live"; originally it also required an active platform subscription). With an
  active (`hs_status` active | past_due) platform subscription it's "Live – ordering, billed";
  without one it's "Live – not billed" (bucket `transacting_not_paying`), still listed under "Needs
  attention" as a billing follow-up. The headline counts both. Paying without transactions is not live.
- **Split of the not-billed (2026-12-11, product owner).** Billing said companies listed "no active
  subscription" had one. They did, in a non-active status: 76 of 298 subscriptions were `scheduled`
  (signed, `hs_recurring_billing_start_date` in the future, 71 with a payment method on file), plus
  `unpaid` and `paused` ones. A transacting tenant whose **confirmed** (override/tenant id) company has
  no active platform subscription now goes to: any `scheduled` platform sub → "Live – signed, billing
  starts later" (`signed_billing_pending`, its own line in the headline and its own collapsed list, not
  in Needs attention); else any `unpaid`/`paused` → "Live – payment issue" (`payment_issue`, in Needs
  attention); else "Live – not billed". All still count as live ordering. A name-matched company never
  decides the bucket (same rule as "never makes an account billed"), but its subscriptions show in the
  Detail column. Fixing the Tenant Id moves the row.
- **Churned (2026-12-11, product owner: "churned restaurants showing up").** A company whose
  `company_status` is **Lost Merchant** or **Lost Opportunity** goes to "Churned in HubSpot" (`churned`)
  from every other bucket: never live, not in Needs attention, its own collapsed list, notes saying if it
  still transacted in the window or still has an active subscription. Applies to the company rows and
  to transacting tenants whose company is **confirmed** (override/tenant id); a name-matched churned
  company doesn't decide (Citybachi). Not used: `churn_date_*` (set on many active and re-signed
  companies) and `lifecyclestage` Churned (on Martha's Catering, which is Active Merchant, paying and
  transacting). First run: 9 churned, 6 of them still transacting (Con Azucar $23k: change of ownership),
  3 still paying an active subscription (Mersea, Serotonin scoops, Franko & Friends payroll).
- **ACH delay:** an ACH payment in flight shows as `hs_last_payment_status = processing`; HubSpot usually
  keeps the subscription `active` (15 on 2026-12-11), so it already counts as billed. HubSpot can also
  move it to `unpaid` while processing (Ca Phe Viet), which lands in "payment issue". The Detail column
  shows ACH/card and any non-succeeded last payment status.
- **Marketing is live** when the company has an active `AIO Marketing Platform…` subscription **and**
  a COMPLETED post-sale marketing session on the company (`marketingDiscovery`): activity type
  "Marketing Discovery" or "Marketing Catchup", or an untyped meeting titled Marketing Onboarding /
  Marketing Meeting / Marketing Catchup / Brandbook. **Broadened 2026-11-19** (product owner) from
  "Marketing Discovery only": a review of all 26 marketing subscribers found the team rarely uses that
  type, and logs the post-sale work under those titles, with catchups only after discovery (5 → 13
  live). Never counted: the pre-sale `"Discovery Meeting"` (even titled "marketing"), a generic
  "Onboarding Call", a "Marketing Suite" pitch, or a "Declined: …" calendar copy.
- **Classified by line items, not `hs_name` (2026-12-11).** HubSpot names a subscription after one
  line item ("Billing Migration Placeholder + 1 more", "AIO Pre Auth + 2 more"), so four marketing-only
  customers (Centonove, Laughing Monk, Talk of Broadway, Vons Chicken; product owner: "MO") showed under
  ordering. `listAllSubscriptions` now reads every subscription's line item names (`lineItemNames`,
  subscriptions → line_items association + line item batch read, billing token, ~4 s for 299), and
  `subscriptionKinds` classifies each line with the rules below, ignoring the $0.50 placeholder lines
  (`Billing Migration Placeholder`, `Pre Auth`); no lines or only placeholders → the `hs_name` rule. A
  subscription can be ordering AND marketing (7 combined platform+marketing subscriptions found). The
  Detail column shows the real products. Talk of Broadway / Vons also hold a *scheduled* All-in-One
  Platform ("preparing for the future"); not transacting, so not live ordering.
- Subscription `hs_name` classification (`classifySubscription`): "Marketing Partial Ordering" →
  ordering; "AIO Marketing Platform" → marketing; names starting "Payroll" → other;
  /Platform|All.in.One|Order & Pay|Pre Auth|Food Truck|Billing Migration/i → ordering; else other.

## Customer count (2026-12-11, product owner)
Why: HubSpot showed 133 "Active Merchant" companies vs the page's 113, and some live restaurants get a
free first month (billing delayed, subscription `scheduled`), so billing can't decide "customer".
"Customer", "live" and "billing" are separate questions (`result.customers`, `buildLiveAccounts`):
- **Customer**: one per HubSpot company, not churned (Company Status not Lost Merchant/Lost
  Opportunity), that is **live**: a confirmed tenant transacted in the window (ordering), or it has a
  marketing subscription `active`/`past_due`/`scheduled`/`unpaid` (`CUSTOMER_SUB_STATUSES`) and a
  completed marketing session. Billing doesn't decide it (free months count). A transacting tenant
  with no confirmed company is its own row (a name match gets a "link it so it isn't counted twice"
  note). **Signed but not live is not counted** (product owner, same day: the "onboarding" split
  "adds confusion"; it had been 187 = 122 live + 65 onboarding). **Paused-only is not counted**,
  listed as `result.paused`. Canceled/expired and payroll/investor/hardware-only subscriptions don't count.
- **Billing**: billed (active/past_due) → billing starts <earliest scheduled start> → payment issue
  (unpaid) → not billed.
- **Marketing sessions widened (2026-12-11, product owner: "they have had the marketing calls done").**
  Of 10 "Paid, no marketing session yet" restaurants, 6 had their call logged where the rule didn't
  look. Now: (1) `listCompanyMeetings` reads meetings on the company **and its deals and contacts**
  (Vons/Talk of Broadway's onboarding and Laughing Monk's were on deal/contact only); caveat: a contact
  who owns several restaurants carries all their meetings. (2) `marketingDiscovery` counts the
  "Marketing OB Call" type and any completed meeting with "marketing"/"brandbook" in the title, except
  "Marketing Suite" (the pre-sale pitch) and "Declined: …"; a "Discovery Meeting"-typed one only with a
  post-sale title (`marketing ob|onboarding|meeting|catchup|expert`), so the sales "… Marketing
  Discovery Meeting" still doesn't count. (3) A past "Marketing Catchup" with no outcome counts:
  recurring calendar catchups never get one (Centonove's weekly LGCRC catchups). Result: Marketing
  35 → 43 (the 6 + Boba Tea Time and The Flaming Forktail, both with a Dec 9 "Discovery Call X
  Marketing Expert" and billing starting in January), Customers 122 → 130. Still no session: Gurung
  Kitchen (catchup only Scheduled), Smoke 54 BBQ (only the Marketing Suite pitch), Nutrition 360,
  Pacific Catch Palo Alto.
- **Marketing means marketing-only (2026-12-11, product owner: "these shouldnt count as marketing if
  they run volume").** Reading line items exposed 7 subscriptions bundling the ordering platform with a
  paid marketing add-on; 4 of those restaurants (Creative Ideas Cafe, Oceanna's Deli - Hayward, Shiro's
  Bakery - Woodland, Falafelland) also had a marketing session, so they counted on both sides
  (Marketing 35 → 39). Now a restaurant with card transactions in the window is an **ordering**
  customer only: no `marketingSession`, not in `live_marketing`/`marketing_no_discovery`, and flagged
  `marketingAddOn` (signed marketing subscription + transacting), shown in the Ordering drawer under
  "Of these → Also pays for marketing" (6 on the first run). Customers = Ordering + Marketing exactly
  (122 = 87 + 35). A restaurant that runs a few test transactions flips to ordering; no minimum yet.
- **"Live – marketing" card and list** use the same rule (product owner, same day: "if they count as
  marketing then the marketing number should be updated"): customers with `marketingSession` set, i.e.
  a marketing subscription active/past_due/scheduled/unpaid + a completed session, billed or not. 26 →
  35 (the 9 were 8 scheduled + 1 unpaid). The `live_marketing` bucket (active subscriptions only) is
  still computed but no longer drives the page.
The loader now batch-reads every company with a customer-status or paused product subscription
(for Company Status) and reads meetings for every such marketing company, not only active ones.
First run (after dropping onboarding): 122 customers, 16 paused. Of the earlier 187, 132 were HubSpot "Active Merchant", the rest signed but
still "Active Opportunity". Known noise: Willow counted twice until tenant 2224 is linked; four
restaurants "live" on $2–3 of test transactions.

## Buckets and layout
Buckets: Live – ordering, billed · Live – marketing · Live – signed, billing starts later · Live –
payment issue · Live – not billed (tenant-level; incl. ambiguous,
name-only and unmatched tenants) · Paying, no transactions in 30 days · Paying, no tenant ID in
HubSpot · Marketing paid, discovery not done · Other subscription only. A company paying for both
ordering and marketing appears once on each side.

**Layout (2026-12-11, product owner: "all the drawers being out like this just confuse the viewer").**
One headline card, **Customers** (ordering · marketing split). Then two drawers, closed by default,
each with its count and a totals line in the title, and sub-drawers inside (closed, largest volume
first, each row with the Link picker):
- **Ordering**: Billed (`live_ordering`) · Billing starts later (`signed_billing_pending`) · Payment
  issue (`payment_issue`) · Not billed (`transacting_not_paying`); then **Not counted**: Paying, no
  transactions · Paying, no tenant ID · Paused (ordering) · Churned in HubSpot (any product).
- **Marketing**: customers with `marketingSession`, grouped by `marketingBilling` (Billed · Billing
  starts later · Payment issue); then **Not counted**: Paid, no marketing session yet
  (`marketing_no_discovery`) · Paused (marketing).
- Suggested HubSpot fixes: a third drawer, only when there are any.
**Rep name (2026-12-17).** Each company row shows the HubSpot company owner (`hubspot_owner_id`, read
with the company properties; names from `listAllOwners`, archived owners included) after the company
name. It's the company owner, not the deal owner, and is blank when the company has none or it's a
tenant row with no company. An owner-list failure is a warning and the names are just missing.
**Billing notes column and no volume on Marketing (2026-12-17, product owner).** The Marketing drawer
has no 30d volume column (marketing customers don't transact, by the rules above). The "Billing starts
later" and "Payment issue" sub-drawers (both drawers) have a **Billing notes** column showing the rep's
**deal `billing_notes`** ("Billing Notes" card, where reps write why billing is delayed; the same
property EasyOB writes the quote note to). Read with `readDealsBillingNotes` (billing token, 100 per
batch) only for deals of subscriptions in `BILLING_NOTE_STATUSES` (scheduled, unpaid, past_due,
paused), via the subscription → deal associations `listAllSubscriptions` already reads. A row shows the
notes of its delayed/troubled subscriptions' deals, de-duplicated, one per line; "No billing note on
the deal" when blank. Marketing rows use only the marketing subscriptions (`marketingBillingNote`);
ordering tenant rows use the confirmed company's platform subscriptions. First version (same day)
summarised subscription status/start date instead; the product owner wanted the rep's note.
The old Needs attention drawer, Customers list and separate live/signed/churned/paused lists are gone;
their rows live in the sub-drawers. A marketing customer needs its *marketing* subscription signed
(active/past_due/scheduled/unpaid), not just any product subscription.

## Data sources (all READ-ONLY)
- **Adyen activity:** `merchant_daily_actuals`, summed per `tenant_number` for `sale_date` in the
  window (same "sum across report files" convention as `actualsIngest.recomputeMonths`).
- **HubSpot** (reads at the end of `adapters/hubspot.ts`): `listAllSubscriptions` (billing token;
  reads `hs_payment_method` and `hs_recurring_billing_start_date` too). A subscription belongs to its
  own companies **plus its deals' companies**: reps sometimes leave it on the deal only (8 on
  2026-12-11, all scheduled) or on a different company than the deal's (2: Oceanna's Deli Hayward's
  sub sat on Oceanna's Cafe Palo Alto, so Hayward showed "no subscription"; Filo Dessert Orange/Anaheim).
  The deal's company is the real one; the sub's own link is kept too, so Palo Alto also shows under
  "Paying, no tenant ID" until the association is fixed in HubSpot,
  `searchCompaniesWithProperty` / `batchReadCompanies` / `searchCompaniesByText` /
  `listCompanyMeetings` (general token — it reads 403 on deals, the billing token is needed for
  subscriptions). Meetings are read only for companies with a marketing subscription.
- **AIO dashboard:** `listAioBusinesses()` → `GET /api/business/list`, for tenant **names only**
  (display and name matching). That list is filtered and omits very new tenants, so it must never
  decide whether a tenant exists.
- One source failing renders as a warning banner; the rest of the page still loads.

## Matching tenant → company (`lib/liveAccounts.ts`, pure, unit-tested)
1. `TENANT_COMPANY_OVERRIDES` (tenant → company id), applied first. Seeded 2026-11-19 with 11 pairs
   verified by restaurant address. 2026-12-11: 1929 → Pista House (322875524827); its duplicate company
   BRUNDAVAN (322874951359, same address) holds the tenant_id but not the deal or subscription. **Exists only until the HubSpot Tenant Id fixes are made** —
   delete an entry once its company carries the right tenant id.
2. Tenant id: the company's `tenant_id`, **falling back to** `migrated_00nfi00000bnezluan` only when
   `tenant_id` is blank or a `(Stage)` value. Formats `prod-1024`, `1024`; `4 (Stage)` is ignored.
   Two companies with the same number → "ambiguous", candidates listed.
3. Name match, only when 1–2 found nothing: Dice token overlap ≥ 0.6 between the AIO business /
   restaurant names and HubSpot company names (lowercased, accents and punctuation stripped, filler
   words like the/inc/llc/co/restaurant/cafe/and/of/kitchen/grill dropped), same city ranked first.
   Always shown as **"name match — suggested"** and never makes an account live.

**Why `tenant_id` beats the migrated property (found 2026-11-19).** 43 companies had both set; 20
disagreed, and in those the `tenant_id` value was the one AIO's business list names after the
company, while the migrated value mostly matched no AIO business (an old Salesforce-era number,
often the Adyen store number). Matching on both produced backwards fixes such as Lajevard
"prod-1297 → should be 1252".

**Store ≠ tenant.** An Adyen store number is a different number space from the AIO tenant id and is
never compared. On 2026-11-19, 23 of the 81 `tenant_number` values in the 30-day window were not in
AIO's business list — several (46, 397, 1167, 1223, 1249, 1252, 1253, 1260) are the same numbers
held in the migrated property, i.e. store-style numbers, not tenants (the rest may be tenants too
new for the filtered list). A parallel ingest fix makes `tenant_number` the true tenant id; until
it lands those merchants show as "Transacting, not paying" plus "Paying, no transactions".

## Manual links (2026-12-11)
Each row has a **Link ▾** picker. A tenant row (`rowKind: "tenant"`) picks its HubSpot company from
the row's candidates or a HubSpot search; a company row picks its tenant from a `<datalist>` of every
AIO business plus every transacting tenant. Saved in `live_account_links` (migration
`0035_live_account_links.sql`), **EasyOB only, nothing written to HubSpot** (product owner's choice).
The loader merges them over `TENANT_COMPANY_OVERRIDES` (a manual link wins) and passes the result as
`overrides` everywhere the shipped list was used. "Remove manual link" deletes the row and the tenant
goes back to automatic matching. Saving clears the 5-minute cache, so the page reloads (~10 s).
Actions: `lib/actions/liveAccounts.ts` (admin-checked; the company is re-read by id). If the table is
missing, the page shows a warning and works without manual links; saving fails.

## Tenant id on the wrong company (2026-12-11)
HubSpot's Falafelland (265 Golden Gate Ave, SF) held `tenant_id` 1944, which AIO names **House of
Bagels** (5297 Prospect Rd, San Jose): $45k/30 days of bagel sales showed as Falafelland. Overrides
1944 → House of Bagels - San Jose (376516828884) and 1908 → Falafelland (317539689207), both by address
(removed later that day once HubSpot was fixed).
Since then, a **tenant-id match** (not an override or manual link) for a transacting tenant whose AIO
names (business and restaurants) all score below `ID_MISMATCH_THRESHOLD` (0.3) against the HubSpot
company name, and don't contain each other with spaces removed (`namesDisagree`), gets a row note and
a "mismatch" suggested fix: `AIO calls tenant N "…" (address): check this company's Tenant Id`. The
match itself is kept. Not flagged when an AIO restaurant address starts with the company's street
address (`addressesAgree`; Brundavan = Pista House, same 2798 El Camino Real). First run: Benicia Grill holds 2084, AIO's La Dona Taqueria - Stockton. Not
checked: tenants that didn't transact in the window (seen then: 859 Redwood Grill on "Todos", QA tenant
1 on "Flights Las Vegas").

## Suggested fixes
**Applied 2026-12-11** (product owner reviewed the list): `tenant_id` set on 15 companies that had it
blank (8 from admin manual links, 7 name matches), via one HubSpot batch update; the list is now empty.
Already fixed in HubSpot by someone else that day: Falafelland 1908, House of Bagels - San Jose 1944,
Pista House 1929, Tacos El Valecito 2027. Left as duplicates (not on the list): BRUNDAVAN and Pista
House both 1929, "MomsBiriyani" (357197325026) and Mom's Biryani both 2034, Benicia Grill and La Dona
Taqueria - Stockton both 2084. Then (product owner, same day): Benicia Grill corrected to 2085 by
hand; `tenant_id` cleared on BRUNDAVAN and "MomsBiriyani". The code overrides 1929/1944/1908 were
removed again (HubSpot now right; counts unchanged). The admin manual links still in
`live_account_links` duplicate what HubSpot now says and can be removed from the page.

For each company confirmed by override or tenant id whose stored tenant number isn't the matched one:
"Tenant Id is X → should be T", or "Set Tenant Id = T" when blank. Name-matched companies get the
same line suffixed "(name match — verify first)". Nothing is written; fixes are made by hand.

## First run (2026-11-19, real data, ~16s)
Live ordering 21 · live marketing 5 · transacting not paying 60 (25 name-suggested, 25 unmatched,
9 company not paying for the platform, 1 override) · paying no tx 41 · paying no tenant 11 ·
marketing sales-type discovery 5 · marketing no discovery 16 · other only 2 · fixes 29. (Before the
ingest fix and re-ingest; after them, the HubSpot Tenant Id fixes and the broadened marketing rule
the same day: ordering 62 billed + 19 not billed = 81 (every transacting tenant), marketing 13.)

## Files
`lib/liveAccounts.ts` (pure) · `lib/liveAccountsData.ts` (server-only loader) ·
`app/admin/live-accounts/` · `lib/__tests__/liveAccounts.test.ts` · reads appended to
`adapters/hubspot.ts` and `listAioBusinesses` in `adapters/aioDashboard.ts`.
