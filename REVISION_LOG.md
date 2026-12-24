# NextHome — Revision Log (Client Review, 22 Aug 2026)

**Implemented:** 24 August 2026
**Sources:** `WEBSITE_REVISION_SPEC.pdf` (Implementation Spec & Brand Compliance, 24 Aug 2026) · `CLIENT_REVISION_REQUEST.md` (reconciliation against approved decisions) · Client review meeting, Saturday 22 August 2026 · Next Home Brand Guidelines PDF

This file exists because several of these changes **reverse or supersede decisions that were previously approved and reasoned**. CLAUDE.md's rule is not to change approved product requirements without explicit instruction — the spec is that instruction, but a decision that was reasoned once deserves a written record of what replaced it and why. Nothing below was changed silently.

Three kinds of entry:

- **AMENDMENT** — reverses or supersedes something explicitly approved. Needs formal sign-off to be considered settled.
- **NEW** — no prior decision covered it.
- **COMPLIANCE** — the approved decision was already correct; the code did not match it.

---

## 1. AMENDMENT — Property detail pages are now gated

**Was** (PRODUCT_DECISIONS.md §2, "Public Browsing Rules"): *"No authentication is required to: view a listing's full detail page, photos, and view count."* INFORMATION_ARCHITECTURE.md listed Listing Detail as `Public (listing must be live/approved)`, with only the *actions* on that page (Message, Save) gated.

**Now** (Spec §3B): anonymous visitors can browse the Listings page and see which properties are listed, but cannot open a full property detail page. Registration is required for full property info and every interactive feature.

**How it is implemented**

| Concern | Resolution |
|---|---|
| What an anonymous visitor sees | Exactly the fields the public listing **card** already shows — photo, headline, price, state, bedrooms, view count, verified badge. Never more than they saw on the card they clicked. |
| What is withheld | Gallery beyond the lead photo, description, specification, amenities, Message, Save. |
| Where it is enforced | `ListingDetailGate` — one branch, one place. The route still resolves, so shared links land on a real property instead of a 404. |
| Whether it actually leaks | No. The server reduces the record to a `ListingTeaser` **before** it crosses the client boundary, so gated fields are not in the HTML, the RSC payload, or the DOM. Verified by inspecting the response for an anonymous request. |

**The cost, stated plainly:** public detail pages were load-bearing for SEO and for conversion — a visitor could see enough to decide whether registering was worth it. That is now gone; detail pages are no longer indexable content. The registration wall mitigates the conversion half by naming exactly what registration unlocks, but the SEO loss is real and not recoverable by design work.

**⚠ Needs formal sign-off** as an amendment to PRODUCT_DECISIONS.md §2. This is the single highest-impact item in this revision.

---

## 2. AMENDMENT — "List Your Property" is role-gated, not always visible

**Was** (PRODUCT_DECISIONS.md §9 + IA Global Navigation): *"'Post Property' CTA — always visible (PRD §4), triggers gated-action flow if unauthenticated."*

**Now** (Spec §3A): shown only to a user who is registered **and currently acting as** Landlord. Both halves are required — holding the role is not enough, which is what gives the persistent role switcher its purpose.

Because no anonymous visitor can reach it, its auth-intercept (`ProtectedLink`) is gone; it is a plain link now.

**Related judgement call, flagged:** the homepage's closing CTA offered anonymous visitors "Post a property" via the same intercept. The spec names the *nav* specifically, so extending the rule there is an inference — made because leaving it would have put a landlord CTA one section below a nav that had just stopped showing one. See `src/components/home/ClosingCta.tsx`; it is a one-line revert if the client disagrees.

---

## 3. AMENDMENT — The role switcher is in the global nav

**Was** (INFORMATION_ARCHITECTURE.md, "Role Switching Access"): *"Reachable only from the Account/Profile area … never from the primary global nav."*

**Now** (Spec §3B): a persistent "Acting as: Renter — tap to switch" control in the header. A switcher inside a dropdown is not persistent in any sense the client would recognise.

It renders nothing for single-role users, and it is now the **only** role switcher in the product — the account dropdown's old "Active role" list was removed rather than left as a second control driving the same state. The account menu still *states* the active role, read-only.

---

## 4. NEW — Once-per-session role prompt

Spec §3B, and genuinely new: PRODUCT_DECISIONS.md §8 had role switching as manual and user-initiated only.

| Rule (spec, verbatim) | Where it lives |
|---|---|
| One role → placed into it automatically, no prompt | `resolveSession()` in `lib/auth-context.tsx` |
| Multiple roles → prompted **once**, at the start of a fresh session, never on every page load | `needsSessionRoleChoice`, latched through `sessionStorage` |
| The chosen role persists for the rest of that session | `nexthome:session-active-role` |
| Switchable mid-session without logging out | `setActiveRole()` rewrites the same key |
| Active role determines the default landing view | `roleLandingHref()` — Renter → `/listings`, others → `/dashboard` |

**One deliberate narrowing:** the landing redirect fires only from an entry point (`/`, `/login`). If someone opens a shared listing link and signs in there, they stay on that listing. Sweeping them to a dashboard would destroy the context the product works hard to preserve (PRODUCT_DECISIONS.md §10).

Dismissing the prompt (Escape / backdrop) keeps the pre-selected role and settles the session, so it never nags again.

---

## 5. NEW — Buy and Rent merged into one Listings page

Spec §3C. `/rent` and `/buy` are gone as destinations; `/listings` is the single route, with a pill toggle — the same interaction already approved and shipped for the Renter/Buyer context switch (PRODUCT_DECISIONS.md, 2026-08-21), so this reuses a proven pattern rather than introducing a second switching idiom.

- **Shareability kept:** mode is mirrored into `?mode=`, so a filtered Buy view is as linkable as it was when it had its own route.
- **Memory:** the toggle is remembered for the visit via `sessionStorage` (Spec §3C).
- **Price is cleared on switch**, everything else is kept — rent and sale are different scales, so a carried-over rent bucket would silently return nothing and read as an empty catalog.
- **Nothing 404s:** `/rent`, `/buy` and `/search` are redirect shims that forward the full filter vocabulary. Verified: `/rent?state=Lagos&bedrooms=2` → `/listings?state=Lagos&bedrooms=2&mode=rent`.

---

## 6. NEW — Navigation reduced to three items

Spec §3A. Top nav is now exactly **Listings · Log in · Register**.

| Removed | Went where |
|---|---|
| Home | The logo is the home link (Spec §3A). It carries an explicit accessible name and `aria-current`, which a labelled item gets for free and an unlabelled logo does not. |
| Rent, Buy | Merged into Listings (item 5). |
| Services, Help | Footer. Still routed, still reachable. |
| List Your Property | Role-gated (item 2). |

This supersedes IA's "Global/Public Navigation" subsection wholesale.

---

## 7. NEW — Multi-select roles at registration

Spec §3B. The account model already supported holding several roles (PRODUCT_DECISIONS.md §1/§8) and the account page could add them one at a time — but the registration screen forced a single choice, so the model's central promise was unreachable at the one moment most people would use it. That form is what changed, not the data model.

Roles are granted as one atomic set. A mixed registration is handled honestly: registering as Renter **and** Landlord activates Renter immediately while Landlord documents go to review — the final screen says both, rather than reporting one outcome for a mixed result.

**Scope note:** Service Provider and Advertiser are still offered, visually secondary to the two roles the client named. Removing approved product surface because it went unmentioned in one meeting would be a bigger decision than this revision authorises. See Open Item 5.

---

## 8. COMPLIANCE — Typography: one typeface again

DESIGN_SYSTEM.md §3 was already correct: *"Two-weight system per Brand Guidelines p.9 — no third typeface is introduced."* The code did not match it. A previous pass had added **Inter** as a "UI workhorse" face for dense/numeric content across 18 files. That is what the client saw as *"headings/body do not use the brand typeface."*

Inter is removed. Quicksand Bold/Medium now owns every heading, nav label, button, form field and card text sitewide.

The semantic classes that pointed at Inter (`.u-ui`, `.u-numeric`, `.u-label`) are **kept and repointed** at Quicksand, so the roles they encode survive as typographic treatments of the brand face — tracking opened slightly at small sizes, which is the in-family fix for the legibility problem Inter had been brought in to solve.

Only weights 500 and 700 are loaded. CSS font matching maps every Tailwind weight utility onto those two (`font-medium` → Medium; `font-semibold`/`font-bold` → Bold; unweighted body → Medium), so the two-weight system holds sitewide without auditing every utility class by hand.

---

## 9. COMPLIANCE — Colour: hex-by-hex audit

Spec §3D: *"Every color used sitewide must match one of the values below exactly. No approximated or invented shades."*

| Token | Was | Now |
|---|---|---|
| `--color-brand-primary-text` | `#037399` — brand Blue darkened for contrast | **Deep Blue `#1B537B`** (approved primary; 7.75:1 on white, 6.85:1 on Off-white) |
| `--color-surface-dense` | `#e7f0f0` | `color-mix(dark-blue 5%, off-white)` |
| `--color-border-default` | `#d7e6e6` | `color-mix(dark-blue 10%, off-white)` — which is what DESIGN_SYSTEM.md §2 literally specified all along |

Every value now resolves to one of the seven approved brand hexes or a documented mix of two of them.

**One consequence, handled on purpose:** brand text colour now equals `--color-text-secondary`, so hue can no longer carry the "active/link" state. Every such state is carried by **weight plus a Blue rule** instead — two cues that survive greyscale and colour-blindness, where a hue shift did not.

**The one remaining non-brand value, deliberately not resolved:** `--color-status-rejected` (`#b3452c`). The Brand Guidelines define no error colour, and rendering "rejected" in a blue from the same palette as "verified" would make two opposite states indistinguishable. It stays the flagged proposal it already was (IMPLEMENTATION_NOTES.md #1) — see Open Item 6.

---

## 10. Defects found and fixed while verifying this work

Not requested; found by testing the above in a browser, and each one a correctness bug rather than a polish item. All four are the same mistake — **an animation was gating something that had to be true regardless**.

| # | Defect | Fix |
|---|---|---|
| 1 | Listing grid rendered at `opacity: 0` until an entrance animation ran. If frames never arrived, the page's actual content was permanently invisible. | First paint renders outright; the entrance animation runs only for a user-initiated mode switch. |
| 2 | The header role switcher displayed the **previous** role after switching — `AnimatePresence mode="wait"` withheld the new label until the old one finished animating out. Its own screen-reader text already said the new role. | Keyed element, no exit animation. The name is correct immediately. |
| 3 | Body scroll lock was released on modal *unmount*, i.e. when an exit animation finished. A stalled frame loop left the page permanently unscrollable with no dialog on screen. | `useBodyScrollLock(active)`, driven by the owner's logical open state. |
| 4 | A dismissed dialog lingered as a `fixed inset-0` `aria-modal` element at `opacity: 0` — invisible, but still spanning the viewport and still swallowing every click. | `Overlay` has no exit animation. Enter is animated; dismissal is instant. |

**Also fixed:** the shared `Overlay` declared `aria-modal="true"` but had no Escape key, no focus movement, no focus trap and no focus restore — a modal in appearance only, against DESIGN_SYSTEM.md §13's existing requirement. Now implemented once, for every dialog in the product. Header touch targets on mobile were 32–36px against a 44px floor, which mattered more once Log in and Register became the whole mobile nav. And `(demo login)` was visible in the phone header, because `hidden lg:inline-flex` was fighting the Button base's own `inline-flex` and losing — this repo's `cn` is a plain join with no tailwind-merge.

---

## 11. NEW — Every Nigerian state and LGA, with LGA as a filter

**Source:** client-supplied workbook `States and LGAs.xlsx` (26 Aug 2026) — all 36 states plus the FCT, and all 774 Local Government Areas.

**Was:** the location dropdown offered six states (`Lagos, Abuja (FCT), Rivers, Oyo, Kano, Enugu`), hard-coded in three separate places — `SearchBar`, `listing-draft.ts`, and `PropertyBrowser`, which derived its list from whatever states the mock listings happened to use. A seeker outside those six could not describe where they were looking, and "state" was the finest grain available: "Lagos" covers twenty LGAs and roughly twenty million people, which is not a search result.

**Now:** one table — `lib/nigeria-locations.ts` — holds all 37 states and their 774 LGAs, and every location control in the product reads from it. A second filter, **Local Government Area**, sits directly under State and is scoped by it.

| Concern | Resolution |
|---|---|
| Where the list lives | `LGAS_BY_STATE` in `lib/nigeria-locations.ts`, generated from the client workbook. `NIGERIAN_STATES` is derived from its keys, so a state can never exist in one control and not another. |
| Search + filter | `SearchBar` (LGA appears inside the Location column once a state is chosen) and `FilterPanel` (a primary control, under State). Both read the same table. |
| Publishing | The listing wizard's Basics step now requires an LGA. A listing recorded only as "Lagos" is invisible to every LGA search, so making it optional would quietly punish the landlord who left it blank. |
| Cascade | Changing or clearing the state always clears the LGA — in the search bar, the filter panel, the chips, and the wizard. An LGA belongs to exactly one state; carrying a stale one would apply a filter the control cannot display. |
| URL | `?lga=` alongside `?state=`, so a filtered view stays shareable. An `lga` that does not belong to its `state` (hand-edited or stale link) is **dropped, not applied** — `filtersFromParams` validates the pair. |
| Display | `formatLocation(state, lga)` renders "Eti-Osa, Lagos" on cards, detail pages, the registration wall, and the landlord's listing view — one function, so the surfaces cannot drift. |
| Existing listings | `lga` is optional on `PropertyListing`; a listing without one still renders (state only) and simply never matches an LGA filter. The 16 mock listings were given their real LGAs. |
| Services | The directory filters by State and LGA too, on a coverage-area model rather than a single LGA — see the sub-entry below. |

**Data note.** Two names in the workbook carried stray spacing (`Ibeju- Lekki`, `Ila- Orangun`) and one an en dash (`Oshodi–Isolo`); these are normalised in the table. `KEEBI STATE` is recorded as **Kebbi**. FCT is spelled **Abuja (FCT)** — the label the listing data already used; renaming it would orphan every existing Abuja listing. Totals check out at 37 states / 774 LGAs.

### 11a. Services: coverage areas, and the LGA filter that needed them

The Services directory had **no location data at all** — `ServiceListing` carried a category, a provider name, a description and a verification flag, and nothing else. The homepage search bar acknowledged this with a disabled Location field reading *"Location filtering for services is coming soon"*. So "add the LGA filter to the services page" could not be a UI change alone; the record had to gain a location first.

**A trade is not a building.** A property sits in one LGA and that is the whole truth about it. An electrician based in Lagos Mainland works across Shomolu, Surulere and Ikeja, and recording only where they sleep would hide them from every customer in the other three. So services do **not** reuse the property model: they carry a coverage area.

| Concern | Resolution |
|---|---|
| Model | `ServiceListing` gains `state` and `lgas: string[]` — every LGA in that state the provider will travel to. An **empty list means the whole state**: a real answer (a mobile mechanic taking calls anywhere in Rivers), not missing data. |
| Matching | The LGA filter asks *"do you cover here?"*, not *"are you here?"* — `coversLga()` in `lib/nigeria-locations.ts`, one function, used by the directory. A statewide provider matches every LGA in their state. |
| Directory | State and LGA selects under the category chips, seeded and validated from `?state=` / `?lga=`. Category, state and LGA combine with AND. |
| Homepage search bar | The Location field is **live in Services mode now**, LGA included, and both are carried into `/services?…`. Leaving it disabled would have the homepage denying a filter the page it links to actually has. |
| Provider form | `/dashboard/service-listing` asks for a state, then a checklist of that state's LGAs with a running count, plus one "I cover the whole state" control so nobody has to tick forty-four boxes. Submitting with a state and no areas is blocked — it would publish a listing that matches no search at all. |
| Display | Cards abbreviate ("Lagos Mainland, Shomolu +2 more, Lagos", or "Rivers — statewide"); the provider's detail page names **every** area served, since that is the page where a customer checks for their own LGA. |
| Empty results | A location filter can genuinely empty this directory — five providers against 774 LGAs. The empty case says so and offers Clear filters, rather than showing a bare grid. |

**Scope note on the model.** Coverage is expressed within **one** state. A provider working across a state line (Ogun and Lagos, say) is not representable today; that would be `coverage: { state, lgas }[]`, and it is a bigger change than the client asked for. Flagged rather than guessed at.

---

**Scope note.** PRODUCT_DECISIONS.md §40 enumerates the approved filter set as state, price, bedrooms, and Short-Term/Long-Term. LGA is a fifth dimension, added on the client's instruction and their own data. It is a *narrowing* of the existing location filter rather than a new kind of filter, and it keeps the PRD's rule that location is a fixed dropdown and never free text. The Services directory previously had no location filter of any kind; §11a records what giving it one required.

---

## 12. AMENDMENT — Role selection: `user.roles` vs. `activeRole`

**Instruction:** client, 31 August 2026 (a later instruction than the 22 Aug review this log records; kept here because this is where amendments to approved decisions live).
**Recorded as a decision in:** [PRODUCT_DECISIONS.md](PRODUCT_DECISIONS.md) "Decision: Role Selection & Active-Role Model" · [ROLE_EXPERIENCE_AUDIT.md](ROLE_EXPERIENCE_AUDIT.md) §7

**Reported problem:** the "how do you want to act today?" screen appeared on every sign-in, including for accounts holding a single role.

**Actual cause:** two of them, and only the second is interesting.

1. The demo `login()` hard-coded a grant of Renter **and** Landlord, so every sign-in was multi-role by construction. The single-role path existed and was correct — it was simply unreachable.
2. Underneath that, `activeRole` was doing two incompatible jobs: naming what the user is currently doing, **and** deciding what they may open. That is why no route guard existed anywhere — the sidebar's per-role link table was standing in for one.

### What changed

| Concern | Before | Now |
|---|---|---|
| Permission source | `activeRole`, implicitly, via which links the sidebar rendered | `user.roles` — the permanent list — checked by `RoleScoped` in the dashboard layout against a route→role table in `lib/roles.ts` |
| Prompt | Every sign-in with >1 role, once per browser session | Only when there is no valid saved preference to restore |
| Preference store | `sessionStorage`, one key for everyone, wiped on logout | `localStorage["activeRole:" + user.id]`, per account, survives logout |
| Landing | Everyone to `/dashboard` | Per role: `/dashboard/landlord`, `/listings`, `/dashboard/services`, `/dashboard/ads` |
| Switching | Re-rendered in place | Navigates to the role's landing page |
| Switcher copy | "Acting as" | "Viewing as" |
| Deep link to another held role's route | Nothing stopped it, and nothing acknowledged it | Switches automatically, announces it, continues |
| Deep link to a role **not** held | Rendered the page anyway | Blocked, naming the missing role, with Add a Role as the way out |

### ⚠ What this amends

- **PRODUCT_DECISIONS.md §8** — "Role switching is accessible from the account/profile area", and switching described as changing dashboard context only. It is now a persistent header control that navigates.
- **§4 of this log** — the once-per-session prompt, held in `sessionStorage` and cleared on logout. Superseded by the conditional prompt with a persistent per-account preference. The client's own framing is the reason: a prompt that reappears every session is not "only when there is a genuine choice to make".
- **INFORMATION_ARCHITECTURE.md** — dashboards were listed as role-reachable with no enforcement defined. They are now genuinely guarded.

### Two things fixed that were only visible once switching navigated

Both were found in browser testing, not review, and both are recorded because they are the kind of defect that reappears if the reasoning is not written down.

1. **The guard fought the switcher.** On `/dashboard/landlord`, switching to Renter set the active role — and the still-mounted route guard, seeing a mismatch, immediately set it back. The page did change to `/listings`, but the header still read Landlord and the saved preference had been rewritten: the user pressed a control and the product undid it a frame later. `RoleScoped` now aligns **once per arrival** and never re-asserts, so deliberately switching away is not contested.
2. **The account menu survived its own navigation.** Every item in it closes the menu *and* navigates; the route change interrupted the exit animation before it completed, leaving the panel mounted and visible over the destination page — and, being detached from React's tree, showing a frozen "Viewing as" that contradicted the switcher beside it. Exit animations are dropped from the account menu, the role switcher and the mobile drawer, exactly as `Overlay.tsx` already documents for the same failure mode.

### Judgement calls, flagged

- **`/dashboard` is a resolver, not a fifth landing page.** The client named landing pages for all four roles but a dashboard *route* for only two. Rather than invent `/dashboard/tenant` and `/dashboard/advertiser`, `/dashboard` hands over to the named home where one exists and renders the overview in place where it does not. One table (`ROLE_DASHBOARD_HOME`) drives both the redirect and the sidebar, so they cannot disagree.
- **A transient notice is a new pattern here.** The automatic-switch acknowledgement is the product's first non-persistent message. DESIGN_SYSTEM.md §13 bars toasts for destructive confirmations and §14 bars them for pending state; this is neither — it reports a completed, reversible change whose result stays permanently visible in the header switcher. Scoped to that one job so it cannot become a general toast service.
- **The demo picker is scaffolding.** Three accounts on `/login` (Renter only, Landlord only, Landlord + Renter) exist because the behaviour this revision changes cannot be demonstrated from a single hard-coded user. It goes when a backend arrives.

---

## 13. COMPLIANCE — hero CTAs removed; the search panel is the only entry point

**Instruction:** client, 31 August 2026.

The hero carried two buttons, "Browse rentals" and "Homes for sale", directly above the search panel. Both are gone.

**This is compliance, not an amendment.** SCREEN_BLUEPRINTS.md §Homepage lists the main sections in priority order as *"1) Rent/Sale mode + search bar 2) Post Property CTA 3) Featured/browsable listings preview 4) Services/Help entry points"*, and WIREFRAME_PLAN.md gives the same order. Neither approves a pair of mode-selection buttons above the search bar — they arrived with the editorial redesign pass, not from the docs. Removing them restores the approved order: the search entry is the first and only thing the hero asks the visitor to do.

They were also strictly weaker than the control below them. Each chose a mode and nothing else, so anyone who used one landed on an unfiltered list and started filtering from scratch; the search panel sets mode **and** state, LGA, price, bedrooms and duration in the same action.

**No destination was lost.** `/listings?mode=rent` and `?mode=sale` are still reached from the search panel's Rent/Buy tabs, the header's Listings link, and the footer's two listing links.

## 14. COPY — "Homes for sale" replaces "Homes to buy"

**Instruction:** client, 31 August 2026.

`MODE_COPY.sale.heading` in `lib/listings-mode.ts`. The intro beneath it moved with the heading — "available to buy" → "available for sale" — since leaving the rejected phrasing in the sentence directly under the new heading would just reintroduce it one line down.

`MODE_COPY.sale.label` stays **"Buy"**: that is the Rent/Buy mode toggle, a verb pair, not a title.

**Three related surfaces still use the old phrasing** and were left alone rather than changed on inference — flag them if they should follow:

| Surface | Currently reads | Where |
|---|---|---|
| Rent-mode heading | "Homes to rent" | `MODE_COPY.rent.heading` |
| Footer listing links | "Homes to rent" / "Homes to buy" | `Footer.tsx` |
| Browser tab title | "Listings — Homes to Rent and Buy" | `/listings` route metadata |

Note also that the heading now sits directly beneath a "FOR SALE" eyebrow, so the page states "for sale" twice in two lines. Left as instructed; the eyebrow is the easy thing to drop if it reads as repetition.

---

## 15. NEW — Shared Property (room-by-room rentals)

**Instruction:** client, 31 August 2026. Rentals only.

A listing can now be let **room by room** instead of as one whole unit. Rooms are individual records with their own ids and status; the available count is always derived from them.

### What was NOT built, and why

The instruction asked to *extend the existing booking model* and *mirror the existing booking lifecycle*. **There is no booking model in this project** — no model, no endpoints, no state machine, no cancellation — and its absence is deliberate and documented: PRD §14 / PRODUCT_UNDERSTANDING.md §203 record Short-/Long-Term as *"a filter tag only — not a separate booking system… a booking calendar would be a separately scoped addition"*, and PRODUCT_DECISIONS.md §4.2 **rejected** structured applications in favour of messaging.

Rather than build that subsystem and silently reverse two approved decisions, the client chose the option that stays inside them:

- A renter's enquiry **names a specific room**. It does not claim or reserve one.
- **Availability is landlord-managed** — the landlord marks a room occupied or available from `/dashboard/listings/[id]`, the page that already owns listing status. That is the only thing that moves the count.
- No approval step, no cancellation state, no lifecycle. PRODUCT_DECISIONS.md §4.2 is untouched.

### Naming

The field is `occupancyType`, **not** `propertyType`. `propertyType` already exists and means the physical form of the building (apartment, duplex, bungalow…), and is read by the mock catalog, the wizard, `matchesFilters`, the `?ptype=` URL param, the filter chips and the detail Specification block. Two different questions, two different fields.

### Backward compatibility

`occupancyType` is optional and **absent means "entire"**. All sixteen pre-existing listings are unchanged and still valid; no migration exists because none is needed. Every read goes through `isShared()` so the default lives in one place.

### ⚠ AMENDMENT — the public teaser was widened

`ListingTeaser` carries a standing rule that *"widening this type widens what an anonymous visitor can read — treat any addition as a product decision, not a refactor."* This is that decision, taken deliberately:

| Visible to anyone | Gated behind registration |
|---|---|
| The **"Shared Property" badge**, and the `/room` price suffix | Available room count, the room list, rent per room, bathroom type, kitchen sharing, max occupants per room |

The badge is a **category label** — the same class of fact as type, bedrooms and rentDuration, all of which the teaser already exposes. The public card shows it, so withholding it on the page that card links to would make the two disagree, which reads as a bug rather than as privacy. Verified in-browser: an anonymous request for a shared listing contains no room ids, no `rentPerRoom`, no `bathroomType`, no `maxOccupantsPerRoom` and no availability count anywhere in the HTML or RSC payload. The gated section is shown as a redacted "Rooms and facilities" block, consistent with the three that were already there.

### ⚠ AMENDMENT (25 Dec 2026) — the public teaser carries three ad signals

Phase 2 (Bold Ads, response rate, Renew; Terms 4.3, 4.8, 4.12) added three facts to `ListingTeaser` and to the public listing card: whether the ad is a **Bold Ad**, **the day it was first posted** (shown as "New Today" / "Posted N days ago"), and the advertiser's **response rate** (a percentage and a typical reply time, or "New advertiser").

Why they are not paywalled detail: they describe the *advertisement and the advertiser*, not the property. Terms 3.1 limits "information about your viewed properties"; none of these tells a visitor anything about the property that the description, specification, amenities, full gallery or room detail do. Bold has to be visible to non-members for it to work at all (4.3: highlighted and above ordinary ads on the search page, which is public), the posting date was already in the public search payload (it drives the "New listings only" filter), and 4.8 expressly allows the response rate to be published "on your profile page or ad". The card shows all three, and the standing rule is card parity.

What stays out: the number of enquiries behind the percentage, who enquired, anything from the conversations, and the date a Bold period ends (owner only). The teaser builder copies the response rate field by field. Revisit if the client wants any of the three held back for non-members.

### Concurrency, stated honestly

`setRoomOccupied` in `lib/listings-context.tsx` is a single conditional state update — it tests `available` and writes `occupied` in one pass, and returns false to the loser. It is marked in the file as the swap point for `UPDATE rooms SET status='occupied' WHERE id=$1 AND status='available'`.

**Its scope is one browser tab.** There is no server, so two users cannot see each other's state at all and this does not make concurrent writers safe. It puts the check in the one place that becomes safe once a server exists — nothing more is claimed.

### One bug found in testing

The two new number inputs were first given `min`/`max` attributes. Continue is a **submit** button, so native HTML5 constraint validation ran first: entering 25 rooms made the browser cancel the submit and show its own unstyled bubble, so `validateStep()` never ran and the wizard silently refused to advance with nothing on screen explaining why. The attributes are gone; the bounds are enforced in `validateStep()` like every other rule, which renders a specific, persistent, styled error (DESIGN_SYSTEM.md §9).

**Pre-existing, not fixed:** the price field still carries `min={0}`, which has the same failure mode for a negative value. Out of scope for this change, flagged here.

### Also flagged, not fixed

`/dashboard/listings/[id]` resolves against the static catalog only, so a listing created in the wizard this session 404s on Manage — including its rooms. That is a **pre-existing** gap, unrelated to this feature, and fixing it was outside the "minimum viable change, no unrelated refactoring" instruction. The shared flow is fully exercisable through the two catalog listings (`17`, `18`).

---

## 16. NEW — Header brand presence, and an explicit way back to the homepage

Client request, 9 Sep 2026: *"the next home logo to be a little big and placed at such place that it would make the website look like its next home services"*, and *"when i would go another page after this page there should be a arrow that would be clickable and would take you back to this page."*

### 16a. Logo — investigated, swapped, then reverted at the client's instruction

`public/brand/` holds two approved lockups, and the first attempt at this changed which one the header uses. **That was reverted the same day. What shipped is the primary lockup, in its original position, one size larger.** The investigation is kept because it explains a constraint that is still live.

**What was found.** The header and footer use **`nexthome-logo-primary.png`**, the **portrait** lockup (2267×2958) with "NEXT HOME" set *inside* the house outline. At a 36px header height that renders **28px wide**, which puts the wordmark at roughly **4px tall** — present in the DOM, unreadable by eye.

**What was tried.** Swapping both to **`nexthome-logo-secondary.png`**, the landscape lockup (3310×2279) with the wordmark below the mark. At h-14 that is ~81px wide and the wordmark reads.

**What the client said.** Keep the primary lockup, placed as before. So:

| | Original | Shipped |
|---|---|---|
| Header asset | primary | **primary** (unchanged) |
| Header render | 28 × 36 px | **37 × 48** (phone) → **43 × 56** (`h-9` → `h-12 sm:h-14`) |
| Header bar height | 56px | **69px** (phone) / **77px** (`py-2.5` unchanged) |
| Footer | primary, 30 × 40 | **byte-identical to original** |

The only surviving change is the header height — the "a little bigger" from the first request, which was never withdrawn, then raised once more on a second look. It landed at `h-9` → `h-11` → `h-12 sm:h-14`.

The phone step-down is not taste. This is a *portrait* mark, so height buys width: at 56px it is ~43px wide, and the 375px bar already carries menu + back + logo + Log in + Register. At `h-12` the guest phone header measures 331px of content in 375px — 45px of slack. At `h-14` that slack would be ~36px, which is inside the margin where a longer role label or a wider button could tip it. The bar's own padding is untouched at `py-2.5`.

**Constraint still live, stated rather than buried:** the wordmark inside the header logo is not legible and cannot be at this aspect ratio and scale. That is inherent to a portrait lockup in a horizontal bar, not a defect in the implementation. If it should read, the options are the landscape lockup (rejected once), a horizontal mark-plus-wordmark lockup that the Brand Guidelines do not currently contain, or accepting it. **Client's call, currently: accept it.**

### 16c. "Listings" set in Bold

Client request. Resting nav weight `font-medium` (500) → `font-bold` (700). Quicksand loads exactly two weights (Brand Guidelines p.9, enforced in `app/layout.tsx`), so "bolder" has one available meaning and this is it. No new weight was loaded and no third typeface introduced.

**Knock-on, handled rather than ignored:** §9 recorded that the active nav state was carried by *weight plus the underline rule*, because the brand hex audit left resting text and brand text the same Deep Blue. With the resting weight now Bold, weight differentiates nothing, so `font-bold` was **removed from the active branch** instead of being left there pretending to work. The active state is now Deep Blue → Dark Blue plus the rule. The rule is the load-bearing cue — it is what survives greyscale and colour-blindness, which a shift between two dark blues does not — and `aria-current="page"` states it outright for assistive tech regardless.

### 16b. The back-to-home arrow

A circular, bordered icon control at the far left of the header, on **every route except `/`**. Because `<Header />` is mounted once in `app/providers.tsx`, this covers public pages, listing detail, login/register and the whole dashboard from one place.

Three decisions worth stating, because each had a plausible alternative:

- **`<Link href="/">`, not `router.back()`.** The client asked to get back to *this page* — the homepage — not to wherever they happened to come from. Browser history is frequently not this site's homepage at all, so only a fixed destination can be labelled honestly.
- **Icon-only.** A labelled "Home" control would re-introduce the exact top-level nav item §6 deliberately removed. The `aria-label` and `title` carry the meaning instead.
- **Bordered, not bare.** It sits directly beside the logo, which is *also* a link to `/`. The border is what makes it read as a control in its own right rather than as part of the mark.

Redundant with the logo by design: the logo is the *implicit* home affordance, which works only once you already know it. This is the discoverable one.

### Verified

Lint clean, `next build` green across all 29 routes, re-run after the revert. Checked signed-out and signed-in as the two-role demo account (the fullest the bar ever gets: back arrow · logo · Listings · role switcher · List Your Property · Dashboard · bell · avatar) — **no horizontal overflow at 375px or 1200px**. Arrow confirmed navigating `/dashboard/landlord` → `/`, and correctly absent on `/`. Post-revert DOM state confirmed: header logo `primary` at 34 × 44, bar 64.7px, nav `font-weight: 700`, `Footer.tsx` diff empty against its original.

## 17. NEW — Homepage hero redesign, phase 1 (reference-led)

Client: the hero had no clear action, "verified listings" was repeated down the page, and the dark FeatureBar competed with the search. Reference image: `docs/reference/hero-reference.png`. Only the hero, nav styling and the search container changed; routes, auth, dashboards and the backend client are untouched.

- **Hero** (`Hero.tsx`): white, no gradient or card. Two-line Dark Blue headline left, short paragraph right, one "Browse listings" → `/listings` button (Dark Blue, 6px radius, 44px). Full-bleed photo below it, top faded into white with `mask-image`, no scrim, not a link. Static: it takes no listing data, so it renders with zero listings or the backend down. The `heroListing` logic is gone from `page.tsx`.
- **Nav** (`Header.tsx`), styling only: white, no bottom border, 14px links. Log in is a text link, Register an outlined Dark Blue button. Items are unchanged: logged-out users see Listings · Log in · Register, and List Your Property stays role-gated. The logged-in account trigger and List Your Property button were restyled to match.
- **Search** (`SearchBar.tsx`): now one slim hairline-bordered row from `lg` (mode toggle · fields · Search), stacked inputs below. State and `handleSearch` are unchanged. Field labels became screen-reader-only (each select's first option is the visible prompt) and the selects gained a chevron.
- **Removed from the homepage:** `<FeatureBar />`. The component file is left in place, unused.

**Placeholder photo.** `public/images/hero-home.jpg` is a free Unsplash photo by Archidea X ([unsplash.com/photos/QfIIsMOAuMM](https://unsplash.com/photos/QfIIsMOAuMM)), cropped to about 2.2:1 so the whole house sits in a wide strip. Swap it for client photography; the crop (house in the lower half, pale sky above) is what makes the fade work.

**Responsive pass** (against `RESPONSIVE_STRATEGY.md`; measured at 320 to 1440px)
- Hero and search use only the three spec tiers: Compact (<`md`), Medium (`md`), Wide (`lg`). The `sm:` structural steps are gone; `sm:px-6` stays as the shared gutter that lines up with the header.
- Touch targets: the selects had their 44px of padding on the cell around them, so the control itself was a 20px strip. The padding now sits on the select. The nav "Listings" link (36px at tablet) and the logged-in bell (36px) are 44px.
- Wide search bar: one slim row when the bar is at least 67rem wide (a container query, not a fourth viewport tier; roughly viewports ≥1120px), otherwise two rows (toggle, then fields + Search) so no prompt truncates at 1024px. The single row drops the toggle icons to save width.
- Tablet: Duration and Service Type take the full row instead of leaving half of it empty. Headline is fluid on phones (40 to 56px) and fixed at 60px on tablet.
- Not changed: the role-switcher trigger is 36px tall at phone and tablet; it is `RoleSwitcher.tsx`, outside this change.

**Judgement calls**
- The headline is "~80px" but capped by available width (`min(5rem, (100vw − 23.5rem)/10)`): at 80px "Find your next home," is about 785px wide, which does not fit in 60% of the container beside the paragraph. Both lines stay on two lines from `sm` up; on phones it wraps to three at 40px.
- Photo height is `max(60vh, 37.5vw)`: 60vh as briefed, but never shorter than the house needs, so wide screens do not crop the roof.
- The search row keeps Services, price, bedrooms and duration, not only Rent/Buy · location · Search: dropping them would remove homepage functionality the brief said to leave alone. Hiding them is a class change if the client wants the barer bar.

---

## 18. NEW — Landing page: wide-screen layout and a richer finish

Supersedes parts of §17: the hero is a photo with a white headline again (not type on white with the photo below), and the search bar floats over the hero's bottom edge. The "Browse listings" button stays, now white on the photo.

**Wide screens.** The page (header, content, footer) is wrapped in a centred 1600px column in `providers.tsx`; beyond it the Off-white body shows either side, and the hero's bottom corners round (`rounded-b-3xl`) once the screen is wider than the column. The header, hero, search bar, sections and footer share one 1280px container (`ui/Container.tsx`). Hero height is `min(70vh, 720px)`, independent of the image. The wrapper applies to every route, so other pages gain the Off-white margins above 1600px and are otherwise unchanged; only the landing page, header and footer use the new 1280px container, because the other routes are laid out on 6xl and would otherwise sit out of line with the logo.

**Hero.** Dark Blue overlay: 40% at the bottom fading out, plus a uniform 28% tint and a scrim behind the text. The extra layers are not in the brief: with the 40% gradient alone the white headline measured under 3:1 over the sky and white walls at 375, 768 and 1024px. Now the headline (large text) is ≥ 3.8:1 at the 90th-percentile pixel at every width tested (375 to 1920px; its brightest 1% at 1024px dips to 2.8:1), and the subline is ≥ 5.6:1 even at its worst pixel. Headline 36–60px (clamp), Quicksand Bold; subline Medium. The photo is still the §17 placeholder; it was chosen for a pale sky, so a darker photo would need less overlay.

**Sections.** Alternating White / Off-white with the Dark Blue trust chapter between; `py-20` to `py-28`; each section fades its own content up once (`Reveal`, reduced motion respected). Eyebrows keep the `u-label` style with a short Blue rule. Body copy on the landing page uses Dark Blue at 70% (`--color-text-body`, 5.5:1 on white).

**Cards.** "Browse by" is now four photo cards (a real listing's photo per state; counts from the catalog). Listing cards (shared with `/listings`): rounded-2xl, layered shadow, 4px hover lift, photo zoom, Verified pill, price in Deep Blue, bed and bath counts with icons. There is no floor-area field in the data, so none is shown.

**Stats strip.** Homes listed, states covered, service trades: counted from the live catalog, nothing typed in. With the mock catalog the numbers are small (18, 6, 5).

**Judgement calls**
- The eyebrow text is Deep Blue with a Blue rule, not Blue text: Blue at 11px is 3.6:1 on white and 3.2:1 on Off-white, under AA. One class flips it.
- At a hard 1600px cap the page is physically small when the browser is zoomed far out (at 25% on a 1920px monitor the column is about 400px wide). That is what a cap does; raising it, or scaling the type above 1600px, is a one-line change if the client wants more.

---

## 19. REVERT — hero returns to the white design (supersedes the hero parts of §18)

Client: bring back the white hero (dark headline left, subline right, dark Browse button, photo fading into white) and make it hold up zoomed out and on 2K/4K screens. Only the hero, the search bar's position and the header's backdrop changed; every other section keeps its §18 styling.

- **Source.** Git has only the original card-style hero; the white version was this session's §17 work and was never committed, so it was rebuilt from that, not restored from history. Commit it once approved so it has a history.
- **Container.** Header, hero text, search bar and sections all use the shared 1280px container.
- **Photo.** In a wrapper centred and capped at 1600px, `fill` + `object-cover` + `preload` (Next 16's name for `priority`). A CSS mask of two intersected gradients (top fade; left and right fades) means no hard edge at any width, with the `-webkit-` pair. From `lg` the height is `min(max(60vh, 37.5vw), 640px)`: the brief's `min(60vh, 640px)` plus a width term, because at 1366×768 plain 60vh put the roofline inside the top fade. Phones and tablets keep the 4:3 and 2:1 plates from §17.
- **Headline.** Two `clamp()`s: 40–60px on phones and tablets, 56–80px from `lg`. Always two lines beside the subline from `md` up.
- **White to the screen edge.** The page is still capped at 1600px with Off-white margins (§18), which would have put a faint white rectangle on Off-white around the faded photo. The top block (header, hero, search, stats) gets a full-viewport white backdrop (`.u-bleed-white`), and `body` gets `overflow-x: clip` so it cannot cause a horizontal scrollbar. The Off-white margins begin below it.
- **Search bar.** Unchanged (still the §18 look and the same logic), now directly under the photo instead of floating over it.

Measured at 1366, 1440, 1920, 2560, 3840 and, for 33% and 25% zoom on a 1920px monitor, 5760 and 7680px: photo edges within 6/255 of white (16/255 on phones, where the fade is narrower), pure white outside the photo, no horizontal overflow.

---

## 20. Search card redesign; stats strip removed (supersedes the search parts of §18 and §19)

**Stats strip removed.** "Homes listed / States covered / Service trades" and its component are gone, and "Browse by" now follows the search card with the white block's bottom padding and the section's top padding both reduced.

**Search card.** One floating white `rounded-3xl` card, a faint Dark Blue 8% border and the layered shadow, overlapping the photo's bottom edge by 40px (`-mt-10`) in the shared 1280px container. Buy / Rent / Services is a segmented control whose Blue pill slides (200ms); below it Location (widest), Price, Bedrooms and Duration have small uppercase labels, hairline dividers, 56px hit areas, an Off-white hover and a Blue focus ring, then Search. Below `lg` it stacks: Location, Price | Bedrooms, Duration, a full-width Search; every control is at least 48px.

**Dropdowns.** The native `<select>`s became `ui/SelectField.tsx`, a button + listbox (rounded panel, soft shadow, Off-white hover, Light Blue tint and a check on the chosen row). Opens with Enter, Space or the arrows; arrows, Home/End, PageUp/PageDown and type-ahead move; Enter chooses; Escape or an outside click closes, and Tab hands focus on. The two long lists (37 states, up to 44 LGAs per state) have a filter box; names that start with what was typed rank above names that only contain it. The segmented control is a radio group with arrow-key selection.

**Behaviour is unchanged.** `handleSearch`, the state/LGA/price reset rules, the Rent-only Duration, the Services-only service type and every option list are the same code as before, and the redesign touched markup only. Eight scenarios (Rent, Buy and Services, with and without filters; the price reset on Rent→Buy; the LGA reset on a state change) produce URLs identical to the previous search bar's. The first Location option now reads "Any state" in the list, while the field still shows "State, locality or area".

**Judgement calls**
- Labels and placeholders use Dark Blue at 70% (`--color-text-body`, 5.5:1), not 60% (about 4.0:1, under AA at 11px).
- White on brand Blue (the active segment and the Search button) is 3.6:1: fine for large or bold UI text, short of AA for body-size text. It is the same pairing the existing primary buttons use; hover goes to Deep Blue (7.8:1). Flagged, not changed.
- The 56px field row wraps a long selected price range onto two lines at narrow desktop widths rather than truncating it.

---

## 21. Navbar: Listings menu, Menu button, account menu, mobile sheet

The top-level nav is unchanged: **Listings, Log in, Register** (plus the existing demo shortcut). Rent, Buy, Services and Help are not top-level items, and the logo still links home. What changed is what sits under them.

- **Listings ▾** opens on hover, click or keyboard: Rent / Buy (the Listings toggle's URLs), "All listings", Browse by location (the same four states and counts as the landing page, from the new shared `lib/browse-facets.ts`), Short-term / Long-term rentals, and the line "Every listing is reviewed before it goes live."
- **Menu** (icon and label from `lg`, icon only on tablet; on phones the hamburger opens the full sheet): How it works, Verified listings, FAQs.
- **Signed in**, the account menu: Dashboard, Switch role (only with more than one role), Profile, Log out. It calls the same `setActiveRole` and landing-page navigation as the header's role switcher, with the same two gates (not for admin, not for one role); `auth-context.tsx` and `RoleSwitcher.tsx` are untouched. An admin sees Admin overview in place of Dashboard and has no Profile or Switch role, as before.
- **Bar:** 80px tall on the shared 1280px container (other routes keep their 6xl so the logo stays aligned with their content), white at 90% with a backdrop blur, and a soft shadow and hairline once the page scrolls. Hover is Off-white `rounded-xl`; the current section gets a Blue bar under its label.
- **Behaviour:** a menu-button pattern (`aria-haspopup="menu"`, `aria-expanded`, `role="menu"`): Enter, Space or the arrows open it; arrows, Home and End move; Escape closes and returns focus; Tab closes and moves on; an outside click closes. Fade and 6px slide, 180ms in and 140ms out; the exit unmounts on a timer, not on animation end, so a navigation cannot strand a panel. All of it collapses to near-zero under `prefers-reduced-motion`.
- **Phone:** one sheet from the hamburger with every item above; each item 48px or taller, and the always-visible bar controls are 48px (44px from tablet up).

**Left out because the page does not exist**
- **Contact**: there is no contact page. Feedback (`/feedback`) and Report a Concern (`/complaints`) exist but are forms.
- **How it works** and **Verified listings** have no pages of their own. "How it works" points at the landing page's trust-process section (`id="how-it-works"` added to it); "Verified listings" uses the existing `?verified=1` filter on `/listings`.

**Judgement calls**
- "Active item in Blue" is the Blue bar and left rule; the text stays Dark Blue or Deep Blue, since Blue text at 14–15px is 3.6:1 on white.
- The header's persistent role switcher stays (client requirement §3B); the menu's Switch role is a second entry point to the same state, not a second source of truth.
- The role-switcher chip is 36px tall; it is `RoleSwitcher.tsx`, outside this change.

---

## Open items — still need client confirmation

Carried forward from Spec §4 and the revision request. **None of these were guessed at**; each has a documented interim and a single place to change it.

| # | Question | Interim | Where it changes |
|---|---|---|---|
| 1 | Is walling off the full detail page genuinely intended, given it reverses a reasoned public/SEO decision? | Implemented as specified | `ListingDetailGate` |
| 2 | Exact teaser field list for an anonymous visitor | Card parity — never more than the card showed | `ListingTeaser` in `lib/types.ts` |
| 3 | Exact destination for relocated Services/Help | Footer (the destination the spec names first, and where they already lived) | `Footer.tsx` |
| 4 | First-visit default for the Buy/Rent toggle | `rent` — a continuation of the old `/search` default, not a new guess | `DEFAULT_MODE` in `lib/listings-mode.ts` |
| 5 | Are Service Provider and Advertiser still in scope? | Still offered, visually secondary | `SECONDARY_ROLES` in `app/register/page.tsx` |
| 6 | Brand-owner decision on an error/rejected colour | Flagged proposal, unchanged | `--color-status-rejected` |
| 7 | Logo-as-home vs. an explicit label | **Both, as of §16b** — the logo stays the home link, plus an explicit icon control beside it. Still no text label, so the §6 nav reduction is intact. | `Header.tsx` |
| 8 | Can a service provider cover **more than one state**? (Multi-LGA coverage within a state is implemented — §11a.) | Coverage is a list of LGAs inside one state; an empty list means statewide | `ServiceListing.lgas` in `lib/types.ts` (§11a) |

Also unchanged and still open: everything in [IMPLEMENTATION_NOTES.md](./IMPLEMENTATION_NOTES.md). None of those nine items were silently resolved by this pass.
