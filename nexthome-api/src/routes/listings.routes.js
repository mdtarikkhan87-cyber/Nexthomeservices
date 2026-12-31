const express = require("express");
const jwt = require("jsonwebtoken");
const { body, query, param, validationResult } = require("express-validator");

const prisma = require("../lib/prisma");
const { toListItem } = require("../lib/listing-view");
const { updateListingVisibility } = require("../lib/listing-write");
const { ACTOR, getSaverIds, publishListingChange, publishListingRemoved, publishAdminQueueChange } = require("../lib/realtime");
const { deriveListingTitle } = require("../lib/listing-title");
const { getListingAllowance } = require("../lib/listing-allowance");
const { settleExpiredSubscriptions } = require("../lib/subscription-settle");
const { getAdvertiserStats } = require("../lib/response-rate");
const { rankListings, publicResponse, renewStatus, hasPersistentlyLowResponse, isBold, isExemptFromExclusion, RESPONSE_WINDOW_DAYS, RESPONSE_GRACE_HOURS, EXCLUDE_MIN_COUNTED, EXCLUDE_BELOW_RATE, RENEW_COOLDOWN_HOURS } = require("../lib/ad-rules");
const { authenticate, requireRole, requireVerifiedRole } = require("../middleware/auth.middleware");

const router = express.Router();

// Unlike `authenticate`, this NEVER rejects the request — it just attaches
// req.user if a valid token happens to be present, and silently continues
// otherwise. GET /:id is public, but the owning landlord (or an admin)
// checking a pending/rejected listing should still see it, and — see
// redactForAnonymous below — a signed-in visitor unlocks full detail while
// a truly anonymous one gets only the public teaser fields.
function optionalAuthenticate(req, res, next) {
  const header = req.headers.authorization;
  if (header && header.startsWith("Bearer ")) {
    const token = header.slice("Bearer ".length);
    try {
      req.user = jwt.verify(token, process.env.JWT_ACCESS_SECRET);
    } catch {
      // Invalid/expired token on an optional-auth route — proceed as an
      // anonymous request rather than rejecting it.
    }
  }
  next();
}

// Website Revision Spec §3B: anonymous visitors can browse listing cards but
// "cannot open a full property detail page" — description, the rest of the
// gallery, amenities, bathrooms, furnishing and shared-room facility detail
// all stay behind registration. This used to be enforced only by the
// frontend choosing not to render those fields (ListingDetailGate.tsx) while
// this endpoint always returned everything to every caller regardless of
// auth — meaning a direct request to this URL (curl, devtools, anything
// that isn't the React app) bypassed the wall entirely. galleryUrls keeps
// its true LENGTH (blanking every entry past the first) so the "N more
// photos" count the wall shows stays accurate without leaking the URLs.
function redactForAnonymous(listing) {
  return {
    ...listing,
    description: "",
    amenities: [],
    bathrooms: null,
    furnishing: null,
    shared: null,
    galleryUrls: listing.galleryUrls.map((url, i) => (i === 0 ? url : "")),
  };
}


// Photos must be uploaded to S3 first (POST /uploads/presign) and referenced
// by URL. Rejecting anything else — notably inline `data:` base64 images,
// which is how photos used to be stored — keeps the database small and the
// list endpoints fast.
const PHOTO_URL_OPTIONS = { protocols: ["http", "https"], require_protocol: true, require_tld: false };
const photoUrlRule = (field) => body(field).isString().isLength({ max: 2048 }).isURL(PHOTO_URL_OPTIONS);
const galleryUrlsRules = [
  body("galleryUrls").optional().isArray({ max: 20 }),
  body("galleryUrls.*").isString().isLength({ max: 2048 }).isURL(PHOTO_URL_OPTIONS),
];

const LISTING_TYPES = ["rent", "sale"];
const AVAILABILITIES = ["available", "rented", "sold"];
const RENT_DURATIONS = ["short_term", "long_term"];
const OCCUPANCY_TYPES = ["entire", "shared"];
const BATHROOM_TYPES = ["private_bath", "shared_bath"];
const PROPERTY_TYPES = ["apartment", "duplex", "bungalow", "terrace", "studio", "detached"];
const FURNISHING_STATUSES = ["furnished", "semi_furnished", "unfurnished"];
const AMENITIES = [
  "borehole",
  "power_backup",
  "gated_security",
  "parking",
  "air_conditioning",
  "fitted_kitchen",
  "swimming_pool",
  "balcony",
];

// price, bedrooms, bathrooms and the shared-room numbers are 32-bit integers in the database. A larger
// number reaches Postgres as an overflow and used to come back as a 500. Writes are refused up front
// with a 400 (it can't be stored); search filters are answered sensibly instead (see GET /listings).
const INT_MAX = 2147483647;
const TOO_BIG = `That number is too large (the most we can store is ${INT_MAX.toLocaleString("en-US")}).`;
const tooBig = (v) => v !== undefined && Number(v) > INT_MAX;

function checkValidation(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(400).json({ errors: errors.array() });
    return false;
  }
  return true;
}

// -----------------------------------------------------------------------
// POST /listings — create a new listing. Verified landlord only (an
// unverified landlord gets 403; see requireVerifiedRole).
// Starts as status "pending_review" — only becomes visible to the public
// once an admin approves it (Phase 6). Landlords can still see their own
// pending listings via GET /listings/mine.
// -----------------------------------------------------------------------
router.post(
  "/",
  authenticate,
  requireRole("landlord"),
  requireVerifiedRole("landlord"),
  [
    body("type").isIn(LISTING_TYPES),
    body("description").isString().isLength({ min: 10, max: 5000 }).withMessage("The description must be 10 to 5000 characters."),
    body("price").isInt({ min: 0 }).bail().isInt({ max: INT_MAX }).withMessage(TOO_BIG),
    body("currency").optional().isString(),
    body("state").isString().notEmpty(),
    body("lga").optional().isString(),
    body("bedrooms").isInt({ min: 0 }).bail().isInt({ max: INT_MAX }).withMessage(TOO_BIG),
    body("bathrooms").optional().isInt({ min: 0 }).bail().isInt({ max: INT_MAX }).withMessage(TOO_BIG),
    body("rentDuration").optional().isIn(RENT_DURATIONS),
    body("propertyType").optional().isIn(PROPERTY_TYPES),
    body("furnishing").optional().isIn(FURNISHING_STATUSES),
    body("amenities").optional().isArray(),
    body("amenities.*").optional().isIn(AMENITIES),
    photoUrlRule("photoUrl"),
    ...galleryUrlsRules,
    body("occupancyType").optional().isIn(OCCUPANCY_TYPES),
    // Only required/validated when occupancyType === "shared"
    body("shared").optional().isObject(),
    body("shared.totalRooms").if(body("shared").exists()).isInt({ min: 1 }).bail().isInt({ max: INT_MAX }).withMessage(TOO_BIG),
    body("shared.bathroomType").if(body("shared").exists()).isIn(BATHROOM_TYPES),
    body("shared.kitchenShared").if(body("shared").exists()).isBoolean(),
    body("shared.maxOccupantsPerRoom").if(body("shared").exists()).isInt({ min: 1 }).bail().isInt({ max: INT_MAX }).withMessage(TOO_BIG),
    body("shared.rentPerRoom").if(body("shared").exists()).isInt({ min: 0 }).bail().isInt({ max: INT_MAX }).withMessage(TOO_BIG),
    body("shared.rooms").if(body("shared").exists()).isArray({ min: 1 }),
  ],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    const {
      type, description, price, currency, state, lga, bedrooms,
      bathrooms, rentDuration, propertyType, furnishing, amenities,
      photoUrl, galleryUrls, occupancyType, shared,
    } = req.body;

    const data = {
      landlordId: req.user.sub,
      type, description, price,
      // Derived, never taken from the request — see lib/listing-title.js.
      title: deriveListingTitle({ bedrooms, propertyType, occupancyType }),
      currency: currency || "NGN",
      state, lga, bedrooms, bathrooms, rentDuration, propertyType,
      furnishing,
      amenities: amenities || [],
      photoUrl,
      galleryUrls: galleryUrls || [],
      occupancyType,
    };

    // If it's a shared-room listing, create the nested SharedDetails +
    // SharedRoom rows in the same transaction Prisma builds for a nested
    // write, so we never end up with a Listing that has no room data.
    if (occupancyType === "shared" && shared) {
      data.shared = {
        create: {
          totalRooms: shared.totalRooms,
          bathroomType: shared.bathroomType,
          kitchenShared: shared.kitchenShared,
          maxOccupantsPerRoom: shared.maxOccupantsPerRoom,
          rentPerRoom: shared.rentPerRoom,
          rooms: {
            create: shared.rooms.map((label) => ({ label })),
          },
        },
      };
    }

    // The listing allowance (Terms 4.2, 5.1): the plan's slots, less the listings created in the
    // rolling 28 days. Counted and created under one per-user lock, so two requests sent at once
    // cannot both take the last slot.
    await settleExpiredSubscriptions({ userId: req.user.sub });
    const created = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"listing-slots:" + req.user.sub}))`;
      const allowance = await getListingAllowance(req.user.sub, { db: tx });
      if (allowance.remaining <= 0) return { blocked: allowance };
      return { listing: await tx.listing.create({ data, include: { shared: { include: { rooms: true } } } }) };
    });
    if (created.blocked) {
      const a = created.blocked;
      // No active plan (paid or admin comp) means no slots at all: there is no free tier (PRD 6.5).
      if (a.slots === 0) {
        return res.status(403).json({
          code: "PLAN_REQUIRED",
          message: "You need an active plan to post a listing. Choose the Monthly or Annual plan to get started.",
          allowance: a,
        });
      }
      return res.status(403).json({
        code: "LISTING_ALLOWANCE_REACHED",
        message: `You have used all ${a.slots} of your listing slot${a.slots === 1 ? "" : "s"} for the last ${a.windowDays} days. A slot frees up ${a.windowDays} days after its listing was posted, or you can upgrade your plan.`,
        allowance: a,
      });
    }
    const { listing } = created;

    // Committed. Owner's other tabs see the new listing; admins' review queue refreshes.
    await publishListingChange(listing, ACTOR.SELF);
    publishAdminQueueChange("listing");

    res.status(201).json(listing);
  },
);

// -----------------------------------------------------------------------
// GET /listings — public search/browse. Only ever returns "live" listings.
// Query params: state, type, minPrice, maxPrice, bedrooms, rentDuration,
// page (default 1), limit (default 20, max 50)
// -----------------------------------------------------------------------
router.get(
  "/",
  [
    query("state").optional().isString(),
    query("type").optional().isIn(LISTING_TYPES),
    query("minPrice").optional().isInt({ min: 0 }),
    query("maxPrice").optional().isInt({ min: 0 }),
    query("bedrooms").optional().isInt({ min: 0 }),
    query("rentDuration").optional().isIn(RENT_DURATIONS),
    query("page").optional().isInt({ min: 1 }),
    query("limit").optional().isInt({ min: 1, max: 50 }),
  ],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    const { state, type, minPrice, maxPrice, bedrooms, rentDuration } = req.query;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;

    // Nothing in the database can cost, or have, more than INT_MAX. So a minimum price or a bedroom
    // count above it matches nothing (an empty result, not an error), and a maximum price above it
    // is the same as no maximum. Neither is passed to Postgres, where it would overflow.
    if (tooBig(minPrice) || tooBig(bedrooms)) {
      return res.json({ listings: [], pagination: { page, limit, total: 0, totalPages: 0 } });
    }

    const where = {
      status: "live",
      // Rented/sold listings stay reachable by direct link (GET /listings/:id)
      // and in the landlord's own list, but drop out of public browsing.
      availability: "available",
      // Owner can unpublish a listing without deleting it.
      isPublished: true,
      ...(state && { state }),
      ...(type && { type }),
      ...(bedrooms && { bedrooms: parseInt(bedrooms) }),
      ...(rentDuration && { rentDuration }),
      ...((minPrice || maxPrice) && {
        price: {
          ...(minPrice && { gte: parseInt(minPrice) }),
          ...(maxPrice && !tooBig(maxPrice) && { lte: parseInt(maxPrice) }),
        },
      }),
    };

    // RANKING AND HIDING (Terms 4.3, 4.8, 4.12; rules in lib/ad-rules.js). Only the few columns the
    // ranking reads are loaded for every match; the full rows are loaded for just the page asked for.
    const now = new Date();
    const candidates = await prisma.listing.findMany({
      where,
      select: { id: true, landlordId: true, createdAt: true, renewedAt: true, boldUntil: true },
    });
    const stats = await getAdvertiserStats([...new Set(candidates.map((c) => c.landlordId))], { now });
    const { ranked } = rankListings(candidates, stats, now);
    const total = ranked.length;
    const pageIds = ranked.slice((page - 1) * limit, page * limit).map((r) => r.id);
    const rows = pageIds.length ? await prisma.listing.findMany({ where: { id: { in: pageIds } } }) : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const listings = pageIds
      .map((id) => byId.get(id))
      .filter(Boolean)
      .map((row) => ({ ...toListItem(row), landlordResponse: publicResponse(stats.get(row.landlordId)) }));

    res.json({
      listings,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  },
);

// -----------------------------------------------------------------------
// GET /listings/mine — the authenticated landlord's own listings,
// regardless of status (pending_review, live, or rejected).
// IMPORTANT: this route must be declared BEFORE GET /listings/:id, or
// Express will try to match "mine" as an :id value instead.
// -----------------------------------------------------------------------
router.get("/mine", authenticate, requireRole("landlord"), async (req, res) => {
  const listings = await prisma.listing.findMany({
    where: { landlordId: req.user.sub },
    include: { shared: { include: { rooms: true } } },
    orderBy: { createdAt: "desc" },
  });
  const now = new Date();
  res.json(listings.map((l) => ({ ...toListItem(l), boldUntil: l.boldUntil, boldPausedSeconds: l.boldPausedSeconds, nextRenewAt: renewStatus(l, now).nextRenewAt })));
});

// -----------------------------------------------------------------------
// GET /listings/mine/response-rate — the signed-in advertiser's OWN response record and whether
// it is currently hiding their ads from search (Terms 4.8), with enough to act on it. Declared
// before GET /listings/:id so "mine" is not read as an id.
// -----------------------------------------------------------------------
router.get("/mine/response-rate", authenticate, requireRole("landlord"), async (req, res) => {
  const now = new Date();
  const stats = (await getAdvertiserStats([req.user.sub], { now })).get(req.user.sub);
  const summary = stats ?? { counted: 0, answered: 0, waiting: 0, rate: null, typicalReplyHours: null };
  const low = hasPersistentlyLowResponse(summary);
  const live = await prisma.listing.findMany({ where: { landlordId: req.user.sub, status: "live", isPublished: true, availability: "available" }, select: { id: true, boldUntil: true } });
  const hidden = low ? live.filter((l) => !isExemptFromExclusion(l, now)) : [];
  res.json({
    ...publicResponse(summary),
    // The private detail only the owner sees:
    counted: summary.counted,
    answered: summary.answered,
    waiting: summary.waiting,
    ratePercentExact: summary.rate === null ? null : Math.round(summary.rate * 100),
    hidden: hidden.length > 0,
    hiddenListingCount: hidden.length,
    exemptListingCount: low ? live.length - hidden.length : 0,
    rules: { windowDays: RESPONSE_WINDOW_DAYS, graceHours: RESPONSE_GRACE_HOURS, hideAfterEnquiries: EXCLUDE_MIN_COUNTED, hideBelowPercent: Math.round(EXCLUDE_BELOW_RATE * 100) },
  });
});

// -----------------------------------------------------------------------
// GET /listings/:id?count=false — full listing detail. Increments viewCount
// by default. Pass ?count=false to read without counting a view — used by
// ListingFullDetail.tsx's client-side fetch, since the server-rendered
// teaser page (app/(public)/listing/[id]/page.tsx) already counted this
// same visit once; without this, a signed-in visitor's page view would be
// double-counted (teaser fetch + full-detail fetch) while an anonymous
// visitor's (teaser only) counted once.
// -----------------------------------------------------------------------
router.get(
  "/:id",
  optionalAuthenticate,
  [param("id").isString(), query("count").optional().isBoolean()],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    const shouldCount = req.query.count !== "false";

    const listing = shouldCount
      ? await prisma.listing
          .update({
            where: { id: req.params.id },
            data: { viewCount: { increment: 1 } },
            include: { shared: { include: { rooms: true } } },
          })
          .catch(() => null)
      : await prisma.listing
          .findUnique({
            where: { id: req.params.id },
            include: { shared: { include: { rooms: true } } },
          })
          .catch(() => null);

    if (!listing) {
      return res.status(404).json({ message: "Listing not found." });
    }

    const isOwner = req.user && listing.landlordId === req.user.sub;
    const isAdmin = req.user && req.user.isAdmin;
    // Unpublished listings are hidden from everyone but the owner and admins,
    // exactly like a listing that isn't live yet.
    if ((listing.status !== "live" || !listing.isPublished) && !isOwner && !isAdmin) {
      return res.status(404).json({ message: "Listing not found." });
    }

    // Response rate is public (Terms 4.8), so it rides on every view of the listing, redacted or not.
    const stats = (await getAdvertiserStats([listing.landlordId])).get(listing.landlordId);
    const extras = { isBold: isBold(listing, new Date()), landlordResponse: publicResponse(stats) };
    if (isOwner) extras.nextRenewAt = renewStatus(listing, new Date()).nextRenewAt;
    else {
      // only the owner sees when the paid period ends, and how much is kept while it is hidden
      delete listing.boldUntil;
      delete listing.boldPausedSeconds;
    }

    if (listing.status === "live" && !req.user) {
      return res.json({ ...redactForAnonymous(listing), ...extras });
    }
    res.json({ ...listing, ...extras });
  },
);

// -----------------------------------------------------------------------
// PATCH /listings/:id — update a listing. Only the owning landlord can.
// -----------------------------------------------------------------------
router.patch(
  "/:id",
  authenticate,
  requireRole("landlord"),
  [
    param("id").isString(),
    body("description").optional().isString().isLength({ min: 10, max: 5000 }).withMessage("The description must be 10 to 5000 characters."),
    body("price").optional().isInt({ min: 0 }).bail().isInt({ max: INT_MAX }).withMessage(TOO_BIG),
    body("bedrooms").optional().isInt({ min: 0 }).bail().isInt({ max: INT_MAX }).withMessage(TOO_BIG),
    body("bathrooms").optional().isInt({ min: 0 }).bail().isInt({ max: INT_MAX }).withMessage(TOO_BIG),
    body("availability").optional().isIn(AVAILABILITIES),
    body("isPublished").optional().isBoolean({ strict: true }),
    photoUrlRule("photoUrl").optional(),
    ...galleryUrlsRules,
  ],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    const { description, price, bedrooms, bathrooms, availability, isPublished, photoUrl, galleryUrls } = req.body;

    // The change is worked out from the listing as it is at the moment of the write, and applied
    // with a conditional update that also pauses or resumes Bold time when the ad stops or starts
    // being visible (lib/listing-write.js). On a concurrent change it is simply worked out again.
    const result = await updateListingVisibility(req.params.id, (existing) => {
      if (existing.landlordId !== req.user.sub) {
        return { error: [403, { message: "You don't own this listing." }] };
      }

      // Only allow updating a fixed set of fields — never let the request
      // body silently overwrite landlordId, status, or viewCount.
      // `availability` ("is it still on the market") and `isPublished` ("does the
      // owner want it shown") are owner-controlled; moderation `status` stays
      // admin-only and is deliberately absent.

      // A rental can be "rented" and a sale can be "sold" — not the other way
      // round. "available" is valid for both.
      if (
        (availability === "rented" && existing.type !== "rent") ||
        (availability === "sold" && existing.type !== "sale")
      ) {
        return {
          error: [400, { message: existing.type === "rent" ? "A rental can only be marked as rented." : "A property for sale can only be marked as sold." }],
        };
      }
      // The title is re-derived on every edit (not only when bedrooms changes),
      // so a row saved before titles were derived is corrected the next time
      // its owner touches it.
      const title = deriveListingTitle({
        bedrooms: bedrooms ?? existing.bedrooms,
        propertyType: existing.propertyType,
        occupancyType: existing.occupancyType,
      });
      // RE-REVIEW. What the public sees and the admin approved is the content:
      // description, price, bedrooms, bathrooms and photos. If an owner changes
      // any of those on a LIVE listing, it goes back to review (and loses the
      // Verified badge until approved again), exactly like a new listing, instead
      // of publishing the edit unchecked. Only an actual change counts: saving the
      // form with the same values leaves it live. The owner-only toggles
      // (availability: rented/sold, isPublished) never trigger review.
      const same = (a, b) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
      const contentChanged =
        (description !== undefined && String(description).trim() !== String(existing.description).trim()) ||
        (price !== undefined && Number(price) !== existing.price) ||
        (bedrooms !== undefined && Number(bedrooms) !== existing.bedrooms) ||
        (bathrooms !== undefined && Number(bathrooms) !== existing.bathrooms) ||
        (photoUrl !== undefined && photoUrl !== existing.photoUrl) ||
        (galleryUrls !== undefined && !same(galleryUrls, existing.galleryUrls));
      const sendBackToReview = contentChanged && existing.status === "live";

      return {
        sendBackToReview,
        data: {
          title, description, price, bedrooms, bathrooms, availability, isPublished, photoUrl, galleryUrls,
          ...(sendBackToReview && { status: "pending_review", verified: false }),
        },
      };
    });
    if (result.notFound) {
      return res.status(404).json({ message: "Listing not found." });
    }
    if (result.error) {
      return res.status(result.error[0]).json(result.error[1]);
    }
    const { listing: updated, sendBackToReview } = result;

    // Committed. Covers rented/sold, unpublish/republish and edits: the owner's
    // other tabs update, and anyone who saved it is told to refresh their Saved list.
    await publishListingChange(updated, ACTOR.SELF);
    if (sendBackToReview) publishAdminQueueChange("listing"); // it is in the review queue again

    res.json(updated);
  },
);

// -----------------------------------------------------------------------
// POST /listings/:id/renew — repost the ad to the top of the new listings (Terms 4.12).
// Sets renewedAt only. createdAt is never touched, so the ad keeps its real
// "Posted X days ago" and does NOT become "New Today"; the ranking uses the later of
// the two (lib/ad-rules.js). Needs an ACTIVE plan (paid or admin comp), the same gate as
// posting a listing: without one it answers 403 PLAN_REQUIRED, so Renew is never a free
// ranking boost for a lapsed or missing plan. With a plan it costs nothing, takes no listing
// slot, and is limited to once per RENEW_COOLDOWN_HOURS so it cannot be used to sit on top
// permanently.
// -----------------------------------------------------------------------
router.post(
  "/:id/renew",
  authenticate,
  requireRole("landlord"),
  requireVerifiedRole("landlord"),
  [param("id").isString()],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    const existing = await prisma.listing.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ message: "Listing not found." });
    if (existing.landlordId !== req.user.sub) return res.status(403).json({ message: "You don't own this listing." });

    // Same plan gate (and response shape) as POST /listings: no active plan means no slots at all.
    await settleExpiredSubscriptions({ userId: req.user.sub });
    const allowance = await getListingAllowance(req.user.sub);
    if (allowance.slots === 0) {
      return res.status(403).json({
        code: "PLAN_REQUIRED",
        message: "You need an active plan to renew an ad. Renew your plan (Monthly or Annual) to renew this ad.",
        allowance,
      });
    }

    if (existing.status !== "live" || !existing.isPublished || existing.availability !== "available") {
      return res.status(409).json({ code: "NOT_RENEWABLE", message: "Only a live, published ad that is still available can be renewed." });
    }

    const now = new Date();
    const { allowed, nextRenewAt } = renewStatus(existing, now);
    if (!allowed) {
      return res.status(429).json({ code: "RENEW_COOLDOWN", message: "This ad was renewed or posted very recently. You can renew it again later.", nextRenewAt });
    }
    // Conditional write: two simultaneous taps renew once, not twice.
    const cutoff = new Date(now.getTime() - RENEW_COOLDOWN_HOURS * 60 * 60 * 1000);
    const result = await prisma.listing.updateMany({
      where: {
        id: existing.id,
        status: "live",
        createdAt: { lte: cutoff },
        OR: [{ renewedAt: null }, { renewedAt: { lte: cutoff } }],
      },
      data: { renewedAt: now },
    });
    if (result.count === 0) {
      return res.status(429).json({ code: "RENEW_COOLDOWN", message: "This ad was renewed or posted very recently. You can renew it again later.", nextRenewAt: renewStatus({ ...existing, renewedAt: now }, now).nextRenewAt });
    }

    const updated = await prisma.listing.findUnique({ where: { id: existing.id } });
    await publishListingChange(updated, ACTOR.SELF);
    res.json({ ...toListItem(updated), boldUntil: updated.boldUntil, boldPausedSeconds: updated.boldPausedSeconds, nextRenewAt: renewStatus(updated, now).nextRenewAt });
  },
);

// -----------------------------------------------------------------------
// DELETE /listings/:id — only the owning landlord can delete.
// -----------------------------------------------------------------------
router.delete(
  "/:id",
  authenticate,
  requireRole("landlord"),
  [param("id").isString()],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    const existing = await prisma.listing.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ message: "Listing not found." });
    }
    if (existing.landlordId !== req.user.sub) {
      return res.status(403).json({ message: "You don't own this listing." });
    }

    // Read who saved it first: the delete cascades to their saved-list rows.
    const saverIds = await getSaverIds(existing.id);
    await prisma.listing.delete({ where: { id: req.params.id } });
    await publishListingRemoved(existing, ACTOR.SELF, saverIds);
    res.status(204).send();
  },
);

// -----------------------------------------------------------------------
// PATCH /listings/:id/rooms/:roomId — mark a shared-listing room occupied
// or available. Landlord-only, and only the listing's own landlord.
//
// "occupied" is an atomic conditional update (WHERE status = 'available'),
// not a read-then-write — mirrors exactly what
// src/lib/listings-context.tsx on the frontend already documents as the
// eventual real-database behavior for this action.
// -----------------------------------------------------------------------
router.patch(
  "/:id/rooms/:roomId",
  authenticate,
  requireRole("landlord"),
  [
    param("id").isString(),
    param("roomId").isString(),
    body("status").isIn(["available", "occupied"]),
  ],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    const listing = await prisma.listing.findUnique({
      where: { id: req.params.id },
      include: { shared: true },
    });
    if (!listing) return res.status(404).json({ message: "Listing not found." });
    if (listing.landlordId !== req.user.sub) {
      return res.status(403).json({ message: "You don't own this listing." });
    }
    if (!listing.shared) {
      return res.status(400).json({ message: "This listing has no shared rooms." });
    }

    const room = await prisma.sharedRoom.findUnique({ where: { id: req.params.roomId } });
    if (!room || room.sharedDetailsId !== listing.shared.id) {
      return res.status(404).json({ message: "Room not found on this listing." });
    }

    const { status } = req.body;

    if (status === "occupied") {
      // Conditional update: only succeeds if the room is still "available"
      // at the moment of the write, closing the same race a naive
      // read-then-write would leave open.
      const result = await prisma.sharedRoom.updateMany({
        where: { id: room.id, status: "available" },
        data: { status: "occupied" },
      });
      if (result.count === 0) {
        return res.status(409).json({ message: "Room was already occupied." });
      }
    } else {
      await prisma.sharedRoom.update({ where: { id: room.id }, data: { status: "available" } });
    }

    const updatedRoom = await prisma.sharedRoom.findUnique({ where: { id: room.id } });
    // A room's occupancy is part of the listing the owner is looking at.
    await publishListingChange(listing, ACTOR.SELF);
    res.json(updatedRoom);
  },
);

module.exports = router;