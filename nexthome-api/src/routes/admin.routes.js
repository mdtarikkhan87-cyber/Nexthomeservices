const express = require("express");
const { param, query, validationResult } = require("express-validator");

const prisma = require("../lib/prisma");
const { auditUserSubject } = require("../lib/audit-subject");
const { settleExpiredSubscriptions } = require("../lib/subscription-settle");
const { processRefund } = require("../lib/payments");
const { COMPANY_DOCUMENTS, formatDateOnly } = require("../lib/identity");
const { authenticate, requireAdmin } = require("../middleware/auth.middleware");
const { captureError } = require("../lib/monitoring");
const { updateListingVisibility } = require("../lib/listing-write");
const {
  ACTOR,
  publishRoleChange,
  publishListingChange,
  publishServiceChange,
  publishAdChange,
  publishAdminQueueChange,
} = require("../lib/realtime");
const {
  isConfigured,
  kindFromKey,
  fileNameFromKey,
  objectExists,
  getSignedReadUrl,
  PENDING_AD_PREFIX,
  PUBLIC_AD_PREFIX,
  publicUrlForKey,
  copyObject,
  deleteObject,
} = require("../lib/s3");

const router = express.Router();

// Every route below requires a real, authenticated admin account —
// isAdmin is a hardcoded, non-self-serve flag (see schema.prisma User.isAdmin
// and its own comment), never combined with the RoleName system.
router.use(authenticate, requireAdmin);

function checkValidation(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(400).json({ errors: errors.array() });
    return false;
  }
  return true;
}

const VALID_ROLES = ["landlord", "tenant_buyer", "service_provider", "advertiser", "service_user"];
// Real, persisted audit trail — this used to be client-side React state only
// (admin-client.tsx's AdminAuditLogProvider), which reset to empty on every
// page reload and was never shared between admin sessions. Its own comment
// said an entry couldn't name WHO acted ("no real actor") only because there
// was nowhere durable to attribute it to; now that this is a real table,
// every entry properly records the acting admin.
//
// subjectUserId is the ONE account the entry is about, when there is one: it is what lets the
// account purge find the entry by id instead of by a name that may have changed since. Pass
// it for every entry about a person or their content; leave it out only when the entry has no
// single account (a conversation has two). An id that matches no account is stored as null
// rather than failing the admin action it describes.
async function logAudit(req, action, itemTitle, subjectUserId = null) {
  const subject = subjectUserId ? await prisma.user.findUnique({ where: { id: subjectUserId }, select: { id: true } }) : null;
  await prisma.auditLogEntry.create({
    data: { actorId: req.user.sub, action, itemTitle, userId: subject?.id ?? null },
  });
}

// -----------------------------------------------------------------------
// GET /admin/activity — the audit log, newest first.
// -----------------------------------------------------------------------
router.get("/activity", async (req, res) => {
  const entries = await prisma.auditLogEntry.findMany({
    include: { actor: { select: { name: true } } },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  res.json(
    entries.map((e) => ({
      id: e.id,
      action: e.action,
      itemTitle: e.itemTitle,
      actorName: e.actor.name,
      timestamp: e.createdAt,
    })),
  );
});

// -----------------------------------------------------------------------
// GET /admin/users — every non-admin account and the roles it holds.
//
// `hasDocument` is derived from documentUrl here and the raw value is
// dropped before the response goes out — the admin UI needs to know
// whether a role has *something* on file (to decide whether "Review
// document" shows at all for a role-added/role-verified row), but the raw
// S3 key itself should never reach the client, same principle as the
// signed-URL document route below.
// -----------------------------------------------------------------------
router.get("/users", async (req, res) => {
  await settleExpiredSubscriptions(); // a lapsed paid plan must not show as active
  const users = await prisma.user.findMany({
    // A purged account is an empty "Deleted user" tombstone (see lib/account-purge.js): nothing to review.
    where: { isAdmin: false, anonymizedAt: null },
    select: {
      id: true,
      name: true,
      accountType: true,
      companyName: true,
      roles: { select: { role: true, state: true, subscriptionState: true, documentUrl: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  res.json(
    users.map((u) => ({
      ...u,
      roles: u.roles.map(({ documentUrl, ...role }) => ({ ...role, hasDocument: Boolean(documentUrl) })),
    })),
  );
});

// -----------------------------------------------------------------------
// PATCH /admin/users/:userId/roles/:role/verify — clears document review.
// PATCH /admin/users/:userId/roles/:role/reject — sends it back to
// role_added (RoleState has no terminal "rejected" — see UserRole.state).
// -----------------------------------------------------------------------
router.patch(
  "/users/:userId/roles/:role/verify",
  [param("userId").isString(), param("role").isIn(VALID_ROLES)],
  async (req, res) => {
    if (!checkValidation(req, res)) return;
    await reviewUserRole(req, res, "verify");
  },
);

router.patch(
  "/users/:userId/roles/:role/reject",
  [param("userId").isString(), param("role").isIn(VALID_ROLES)],
  async (req, res) => {
    if (!checkValidation(req, res)) return;
    await reviewUserRole(req, res, "reject");
  },
);

const PENDING_REVIEW = "pending_admin_document_review";

// Both decisions are only valid for a role that is actually awaiting document
// review, and verifying additionally requires a document on file — an admin
// can't approve what was never submitted. The transition is a conditional
// update (the checks are in the WHERE clause), so two admins acting at once,
// or a request racing the user's own resubmission, can't both succeed.
async function reviewUserRole(req, res, action) {
  const { userId, role } = req.params;
  const verifying = action === "verify";
  try {
    const existing = await prisma.userRole.findUnique({
      where: { userId_role: { userId, role } },
      include: { user: { select: { name: true } } },
    });
    if (!existing) {
      return res.status(404).json({ message: "That user doesn't hold this role." });
    }

    // A company registration is verified on all three documents, never on the ID alone.
    if (verifying) {
      const company = await prisma.user.findUnique({
        where: { id: userId },
        select: { accountType: true, documents: { select: { kind: true } } },
      });
      if (company?.accountType === "company") {
        const missing = COMPANY_DOCUMENTS.filter((d) => !company.documents.some((e) => e.kind === d.kind));
        if (missing.length > 0 && existing.state === PENDING_REVIEW) {
          return res.status(409).json({ message: `This is a company registration and is missing: ${missing.map((d) => d.label).join(" and ")}. It can't be verified without them.` });
        }
      }
    }

    const claimed = await prisma.userRole.updateMany({
      where: {
        userId,
        role,
        state: PENDING_REVIEW,
        ...(verifying ? { documentUrl: { not: null } } : {}),
      },
      data: verifying
        ? { state: "role_verified" }
        : // Rejecting sends the role back to "role_added" AND clears the stored
          // document: it must not linger looking like a submission awaiting
          // review, and the user has to upload a fresh one. (The S3 object is
          // left in place — the app's IAM user can't delete — and its key is
          // recorded in the audit entry below.)
          { state: "role_added", documentUrl: null, documentSubmittedAt: null },
    });

    if (claimed.count === 0) {
      if (existing.state !== PENDING_REVIEW) {
        return res.status(409).json({
          message:
            existing.state === "role_verified"
              ? "This role is already verified."
              : "This role isn't awaiting document review — the user hasn't submitted a document yet.",
        });
      }
      return res.status(409).json({ message: "No document is on file for this role, so it can't be verified." });
    }

    const updated = await prisma.userRole.findUnique({ where: { userId_role: { userId, role } } });
    // The change is committed — tell the user's open tabs so a "documents under
    // review" banner turns into "verified" (or back to "add documents") live.
    publishRoleChange(userId, updated, ACTOR.ADMIN);
    publishAdminQueueChange("user-role"); // other admins' open queues drop/refresh this row
    const subject = auditUserSubject(existing.user.name, role);
    await logAudit(
      req,
      verifying ? "Verified user role" : "Rejected user role",
      verifying || !existing.documentUrl ? subject : `${subject} (cleared document: ${existing.documentUrl})`,
      userId,
    );
    res.json(updated);
  } catch (err) {
    console.error(`[admin] Failed to ${action} role ${role} for user ${userId}:`, err);
    captureError(err, "admin");
    res.status(500).json({ message: "Couldn't update that role." });
  }
}

// -----------------------------------------------------------------------
// GET /admin/users/:userId/roles/:role/document — a short-lived signed
// view of the trust document submitted for that role (never the raw key,
// which the client must never be able to hand back to us — see lib/s3.js).
// Looked up by the same (userId, role) pair /verify and /reject use, so no
// new id needs to flow to the frontend. Cache-Control: no-store since the
// signed URL expires in 5 minutes — nothing here should be cached.
// -----------------------------------------------------------------------
router.get(
  "/users/:userId/roles/:role/document",
  [param("userId").isString(), param("role").isIn(VALID_ROLES)],
  async (req, res) => {
    if (!checkValidation(req, res)) return;
    res.set("Cache-Control", "no-store");

    const { userId, role } = req.params;

    // Explicit try/catch (not relying on Express 5's automatic
    // promise-rejection forwarding alone) so a Prisma or S3/AWS SDK failure
    // here always returns a clean 500 JSON message, same as the rest of
    // this router's existing routes below.
    try {
      const userRole = await prisma.userRole.findUnique({
        where: { userId_role: { userId, role } },
        select: {
          documentUrl: true,
          documentSubmittedAt: true,
          user: {
            select: {
              name: true,
              accountType: true,
              dateOfBirth: true,
              companyName: true,
              documents: { select: { kind: true, documentUrl: true, submittedAt: true } },
            },
          },
        },
      });

      if (!userRole) {
        return res.status(404).json({ message: "That user doesn't hold this role." });
      }
      const { user: applicant } = userRole;

      // What the person typed about themselves, for the admin to compare with what is
      // printed on the document (a by-eye check: nothing reads the ID by machine).
      // Returned with the document, so it is only ever shown with the thing it is
      // compared against, and the view is logged below.
      const applicantDetails = {
        accountType: applicant.accountType,
        dateOfBirth: formatDateOnly(applicant.dateOfBirth),
        companyName: applicant.companyName,
      };

      // One stored file as the admin may see it. Never the raw key, only a 5-minute signed link.
      // Opening a file is logged BEFORE the link is handed out, and a failure to log aborts
      // the request (the catch below returns a 500): no access without a trail.
      const present = async (key, submittedAt, auditAction) => {
        if (!key) return { available: false, reason: "no-document", submittedAt };
        const kind = kindFromKey(key);
        const fileName = fileNameFromKey(key);
        // Not configured at all (local dev without AWS credentials) — the key
        // was never a real S3 upload to begin with.
        if (!isConfigured()) return { available: false, reason: "placeholder", kind, fileName, submittedAt };
        // Configured now, but this key may predate that — e.g. a document
        // submitted while S3 wasn't set up yet. Nothing in the DB records
        // which case this is, so we check the bucket directly rather than
        // trusting the stored value.
        if (!(await objectExists(key))) return { available: false, reason: "not-found", kind, fileName, submittedAt };
        await logAudit(req, auditAction, auditUserSubject(applicant.name, role), userId);
        const url = await getSignedReadUrl({ key, disposition: kind === "other" ? "attachment" : "inline", fileName });
        return { available: true, url, fileName, kind, submittedAt };
      };

      const main = await present(userRole.documentUrl, userRole.documentSubmittedAt, "Viewed user document");

      // A company registration also has its CAC certificate and proof of address.
      let companyDocuments;
      if (applicant.accountType === "company") {
        companyDocuments = [];
        for (const doc of COMPANY_DOCUMENTS) {
          const row = applicant.documents.find((d) => d.kind === doc.kind);
          companyDocuments.push({
            type: doc.kind,
            label: doc.label,
            ...(await present(row?.documentUrl, row?.submittedAt ?? null, doc.kind === "cac_certificate" ? "Viewed company certificate" : "Viewed proof of address")),
          });
        }
      }

      res.json({ ...main, applicant: applicantDetails, ...(companyDocuments ? { companyDocuments } : {}) });
    } catch (err) {
      console.error(`[admin] Failed to load document for user ${userId}, role ${role}:`, err);
      captureError(err, "admin");
      res.status(500).json({ message: "Couldn't load that document." });
    }
  },
);

// -----------------------------------------------------------------------
// PATCH /admin/users/:userId/roles/:role/activate-subscription
// PATCH /admin/users/:userId/roles/:role/deactivate-subscription
//
// Stand-in for real payment processing (Stripe/Paystack), which isn't
// wired up yet — see SubscriptionPage on the frontend, which currently
// can't move a landlord's subscriptionState off "inactive" on its own.
// subscriptionState only exists on the landlord role (schema.prisma), so
// this is scoped to that role rather than accepting any of VALID_ROLES.
// -----------------------------------------------------------------------
router.patch(
  "/users/:userId/roles/:role/activate-subscription",
  [param("userId").isString(), param("role").equals("landlord")],
  async (req, res) => {
    if (!checkValidation(req, res)) return;
    await setUserSubscriptionState(req, res, "active");
  },
);

router.patch(
  "/users/:userId/roles/:role/deactivate-subscription",
  [param("userId").isString(), param("role").equals("landlord")],
  async (req, res) => {
    if (!checkValidation(req, res)) return;
    await setUserSubscriptionState(req, res, "inactive");
  },
);

async function setUserSubscriptionState(req, res, subscriptionState) {
  const { userId, role } = req.params;
  try {
    const updated = await prisma.userRole.update({
      where: { userId_role: { userId, role } },
      // An admin comp has no end date: clear any paid expiry, so a lapsing payment never revokes it.
      data: { subscriptionState, subscriptionExpiresAt: null },
      include: { user: { select: { name: true } } },
    });
    publishRoleChange(userId, updated, ACTOR.ADMIN);
    await logAudit(
      req,
      subscriptionState === "active" ? "Activated subscription" : "Deactivated subscription",
      auditUserSubject(updated.user.name, role),
      userId,
    );
    res.json(updated);
  } catch {
    res.status(404).json({ message: "That user doesn't hold this role." });
  }
}

// -----------------------------------------------------------------------
// GET /admin/listings — every property, service listing, AND
// advertisement, any status. Shaped as one combined list
// ({ id, kind, title, status }) since the admin UI's toggle switches
// between them client-side, not via separate requests. Ads previously had
// no admin surface at all — schema.prisma's own comment says every content
// item shares "one shape [for] admin moderation... per DESIGN_SYSTEM.md
// §7," but nothing ever implemented that shape for Advertisement, so every
// ad submitted stayed in pending_review forever with no way to ever go
// live.
// -----------------------------------------------------------------------
router.get("/listings", async (req, res) => {
  const [properties, services, ads] = await Promise.all([
    prisma.listing.findMany({
      select: { id: true, title: true, status: true },
      orderBy: { createdAt: "desc" },
    }),
    prisma.serviceListing.findMany({
      select: {
        id: true,
        category: true,
        status: true,
        provider: { select: { name: true } },
      },
      orderBy: { createdAt: "desc" },
    }),
    prisma.advertisement.findMany({
      select: {
        id: true,
        headline: true,
        status: true,
        advertiser: { select: { name: true } },
      },
      orderBy: { createdAt: "desc" },
    }),
  ]);

  const rows = [
    ...properties.map((p) => ({ id: p.id, kind: "property", title: p.title, status: p.status })),
    ...services.map((s) => ({
      id: s.id,
      kind: "service",
      title: `${s.category} — ${s.provider.name}`,
      status: s.status,
    })),
    ...ads.map((a) => ({
      id: a.id,
      kind: "advertisement",
      title: `${a.headline} — ${a.advertiser.name}`,
      status: a.status,
    })),
  ];

  res.json(rows);
});

// -----------------------------------------------------------------------
// GET /admin/listings/advertisement/:id/review — full ad detail for the
// review dialog (the combined /admin/listings list above deliberately
// stays lean — see its own comment — so this is fetched only when an
// admin opens the dialog, not preloaded per row).
//
// imageUrl is passed through UNSIGNED: ad images are public by design
// (lib/s3.js's PUBLIC_PURPOSES — a bucket policy grants public read on the
// ads/ prefix), so there's no key to sign here, only a URL already fully
// resolved at upload time. isPlaceholder flags the one case that URL can't
// actually be trusted — a dev-mode "/dev-fake-file/" URL recorded before
// S3 was configured, which no longer resolves to anything.
// -----------------------------------------------------------------------
router.get(
  "/listings/advertisement/:id/review",
  [param("id").isString()],
  async (req, res) => {
    if (!checkValidation(req, res)) return;
    res.set("Cache-Control", "no-store");

    // Explicit try/catch for the same reason as the document route above —
    // a clean 500 JSON message on a Prisma failure, not an implicit
    // framework behavior.
    try {
      const ad = await prisma.advertisement.findUnique({
        where: { id: req.params.id },
        select: { headline: true, linkUrl: true, imageUrl: true, status: true },
      });
      if (!ad) {
        return res.status(404).json({ message: "Advertisement not found." });
      }

      let imageUrl = ad.imageUrl;
      let isPlaceholder = imageUrl.includes("/dev-fake-file/");
      // Before approval the creative is a PRIVATE object (ads-pending/...): the
      // admin sees it through a short-lived signed URL, same as a trust
      // document. Once the ad is live its image is public and passes through.
      if (ad.status !== "live" && imageUrl.startsWith(PENDING_AD_PREFIX)) {
        if (isConfigured() && (await objectExists(imageUrl))) {
          imageUrl = await getSignedReadUrl({ key: imageUrl, fileName: fileNameFromKey(imageUrl) });
        } else {
          isPlaceholder = true; // never a raw key in the response
          imageUrl = "";
        }
      }

      res.json({ headline: ad.headline, linkUrl: ad.linkUrl, imageUrl, status: ad.status, isPlaceholder });
    } catch (err) {
      console.error(`[admin] Failed to load ad review for ${req.params.id}:`, err);
      captureError(err, "admin");
      res.status(500).json({ message: "Couldn't load that advertisement." });
    }
  },
);

// -----------------------------------------------------------------------
// GET /admin/listings/:kind/:id/review — kind: property|service. Full
// detail for the review dialog, same "fetched only on open" reasoning as
// the ad route above. Advertisement keeps its own dedicated route (image
// handling is different enough — public URL vs this route's photo array —
// that folding it in here wouldn't actually simplify anything).
//
// photos is built from photoUrl + galleryUrls (property) or just photoUrl
// (service, which has no gallery) — de-duplicated, since photoUrl usually
// repeats galleryUrls[0] (see scripts/migrate-listing-photos.js). All
// public by design (lib/s3.js PUBLIC_PURPOSES), so passed through
// unsigned, same as ad images; isPlaceholder flags a dead dev-mode URL.
//
// ownerVerificationState is the owner's OWN UserRole.state for the role
// that actually submitted this listing (landlord for a property,
// service_provider for a service) — i.e. "is this a verified landlord?",
// not the listing's own `verified` flag (which is also returned
// separately, and is always false before an admin's first approval).
// -----------------------------------------------------------------------
const REVIEWABLE_LISTING_KIND = {
  property: "landlord",
  service: "service_provider",
};

function photosFromUrls(urls) {
  const unique = [...new Set(urls.filter(Boolean))];
  return unique.map((url) => ({ url, isPlaceholder: url.includes("/dev-fake-file/") }));
}

router.get(
  "/listings/:kind/:id/review",
  [param("kind").isIn(Object.keys(REVIEWABLE_LISTING_KIND)), param("id").isString()],
  async (req, res) => {
    if (!checkValidation(req, res)) return;
    res.set("Cache-Control", "no-store");

    const { kind, id } = req.params;
    const ownerRole = REVIEWABLE_LISTING_KIND[kind];

    try {
      if (kind === "property") {
        const listing = await prisma.listing.findUnique({
          where: { id },
          select: {
            title: true,
            description: true,
            status: true,
            verified: true,
            createdAt: true,
            photoUrl: true,
            galleryUrls: true,
            landlord: {
              select: { name: true, roles: { where: { role: ownerRole }, select: { state: true } } },
            },
          },
        });
        if (!listing) {
          return res.status(404).json({ message: "Listing not found." });
        }
        return res.json({
          title: listing.title,
          description: listing.description,
          status: listing.status,
          verified: listing.verified,
          submittedAt: listing.createdAt,
          ownerName: listing.landlord.name,
          ownerVerificationState: listing.landlord.roles[0]?.state ?? null,
          photos: photosFromUrls([listing.photoUrl, ...listing.galleryUrls]),
        });
      }

      const service = await prisma.serviceListing.findUnique({
        where: { id },
        select: {
          category: true,
          description: true,
          status: true,
          verified: true,
          createdAt: true,
          photoUrl: true,
          provider: {
            select: { name: true, roles: { where: { role: ownerRole }, select: { state: true } } },
          },
        },
      });
      if (!service) {
        return res.status(404).json({ message: "Service listing not found." });
      }
      res.json({
        title: service.category,
        description: service.description,
        status: service.status,
        verified: service.verified,
        submittedAt: service.createdAt,
        ownerName: service.provider.name,
        ownerVerificationState: service.provider.roles[0]?.state ?? null,
        photos: photosFromUrls([service.photoUrl]),
      });
    } catch (err) {
      console.error(`[admin] Failed to load ${kind} review for ${id}:`, err);
      captureError(err, "admin");
      res.status(500).json({ message: "Couldn't load that listing." });
    }
  },
);

// -----------------------------------------------------------------------
// PATCH /admin/listings/:kind/:id/:action —
// kind: property|service|advertisement, action: approve|reject.
// -----------------------------------------------------------------------
const LISTING_MODEL_BY_KIND = {
  property: () => prisma.listing,
  service: () => prisma.serviceListing,
  advertisement: () => prisma.advertisement,
};

router.patch(
  "/listings/:kind/:id/:action",
  [
    param("kind").isIn(Object.keys(LISTING_MODEL_BY_KIND)),
    param("id").isString(),
    param("action").isIn(["approve", "reject"]),
  ],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    const { kind, id, action } = req.params;
    const status = action === "approve" ? "live" : "rejected";
    const model = LISTING_MODEL_BY_KIND[kind]();

    const data = { status };
    // GET /ads (ads.routes.js) only ever matches an exact placement, and an
    // advertiser can't set one themselves (PRD §9 — the admin decides where
    // an ad appears). Without this, approving an ad left it "live" with
    // placement still null, which matched no placement-scoped query
    // anywhere — the ad was approved but literally unable to appear on the
    // site. "homepage-banner" is the only placement that exists today
    // (AdBanner on the homepage); this stops being a blanket assignment the
    // moment a second one is added and an admin needs to actually choose.
    // Approving an ad also PUBLISHES its image: the creative sits in the
    // private ads-pending/ prefix until now (see lib/s3.js), and is copied to
    // the public ads/ prefix. Legacy ads (a full URL already) have nothing to move.
    let pendingKeyToDelete = null;
    if (kind === "advertisement" && action === "approve") {
      data.placement = "homepage-banner";

      const ad = await prisma.advertisement.findUnique({ where: { id }, select: { imageUrl: true, advertiserId: true } });
      if (ad && ad.imageUrl.startsWith(PENDING_AD_PREFIX)) {
        // Only ever copy from the advertiser's OWN pending folder - never an
        // arbitrary key, which would publish someone else's private file.
        if (!ad.imageUrl.startsWith(`${PENDING_AD_PREFIX}${ad.advertiserId}/`) || ad.imageUrl.includes("..")) {
          return res.status(400).json({ message: "This ad's image isn't a valid pending upload, so it can't be approved." });
        }
        if (isConfigured()) {
          const publicKey = PUBLIC_AD_PREFIX + ad.imageUrl.slice(PENDING_AD_PREFIX.length);
          try {
            await copyObject({ fromKey: ad.imageUrl, toKey: publicKey });
          } catch (err) {
            // Without the copy the ad would go live with an image nobody can
            // see, so it is NOT approved.
            console.error(`[admin] Couldn't publish the image for ad ${id}:`, err?.name || err);
            captureError(err, "admin");
            return res.status(502).json({ message: "Couldn't publish the ad's image, so the ad was not approved. Try again." });
          }
          data.imageUrl = publicUrlForKey(publicKey);
          pendingKeyToDelete = ad.imageUrl;
        }
      }
    }
    // The "Verified" badge on property and service listings means an admin
    // has reviewed and approved them (the homepage promises "every listing
    // is reviewed"). Nothing else ever set this flag, so every approved
    // listing used to show "Not yet verified". Rejecting clears it.
    // Advertisements have no verified field.
    if (kind === "property" || kind === "service") {
      data.verified = action === "approve";
    }

    try {
      // A property listing goes through the shared write (lib/listing-write.js): rejecting a live
      // Bold ad pauses its Bold time, approving it (published and available) starts it again.
      let updated;
      if (kind === "property") {
        const r = await updateListingVisibility(id, () => ({ data }));
        if (r.notFound) throw new Error("not found");
        updated = r.listing;
      } else {
        updated = await model.update({ where: { id }, data });
      }
      // The new public URL is saved; only now remove the private copy. A failure
      // here is logged, not fatal - the leftover object stays private.
      if (pendingKeyToDelete) {
        await deleteObject(pendingKeyToDelete).catch((err) =>
          console.error(`[admin] Published ad ${id} but couldn't delete ${pendingKeyToDelete}:`, err?.name || err),
        );
      }
      // Committed — push the new status to the owner (and, for a property, to
      // anyone who saved it) so their dashboard updates without a refresh.
      if (kind === "property") await publishListingChange(updated, ACTOR.ADMIN);
      else if (kind === "service") publishServiceChange(updated, ACTOR.ADMIN);
      else publishAdChange(updated, ACTOR.ADMIN);
      publishAdminQueueChange("listing");
      const itemTitle = kind === "property" ? updated.title : kind === "service" ? updated.category : updated.headline;
      // The owner is the account the entry is about (the listing itself is deleted with the account).
      const ownerId = kind === "property" ? updated.landlordId : kind === "service" ? updated.providerId : updated.advertiserId;
      await logAudit(req, action === "approve" ? "Approved listing" : "Rejected listing", itemTitle, ownerId);
      res.json(updated);
    } catch {
      res.status(404).json({ message: "Listing not found." });
    }
  },
);

// -----------------------------------------------------------------------
// GET /admin/complaints — every complaint ticket, any status.
// -----------------------------------------------------------------------
router.get("/complaints", async (req, res) => {
  const complaints = await prisma.complaintTicket.findMany({
    orderBy: { createdAt: "desc" },
  });
  res.json(complaints);
});

// -----------------------------------------------------------------------
// PATCH /admin/complaints/:id/resolve
// -----------------------------------------------------------------------
router.patch("/complaints/:id/resolve", [param("id").isString()], async (req, res) => {
  if (!checkValidation(req, res)) return;

  try {
    const updated = await prisma.complaintTicket.update({
      where: { id: req.params.id },
      data: { status: "resolved" },
    });
    publishAdminQueueChange("complaint");
    await logAudit(req, "Resolved complaint", updated.subject, updated.userId);
    res.json(updated);
  } catch {
    res.status(404).json({ message: "Complaint not found." });
  }
});

// -----------------------------------------------------------------------
// MESSAGES, for an admin (Terms 4.9). Archived messages are hidden from the two people in a
// conversation (scripts/archive-old-messages.js) but are still here, for a dispute or a legal
// request. Private conversations, so every look is recorded: the entry names the conversation
// or the account by id only, never a person's name, so there is nothing for the account
// purge to have to scrub from the log later.
// -----------------------------------------------------------------------

// A participant as an admin sees them.
const participantView = (u) => ({ id: u.id, name: u.name, deleted: Boolean(u.anonymizedAt) });
const conversationContext = (c) =>
  c.listing ? { kind: "listing", id: c.listing.id, title: c.listing.title } : c.serviceListing ? { kind: "service", id: c.serviceListing.id, title: c.serviceListing.category } : null;
const PARTICIPANTS = {
  participantA: { select: { id: true, name: true, anonymizedAt: true } },
  participantB: { select: { id: true, name: true, anonymizedAt: true } },
  listing: { select: { id: true, title: true } },
  serviceListing: { select: { id: true, category: true } },
};

// GET /admin/conversations?userId=<id> — every conversation that account is in, newest activity
// first, with how many of its messages are archived. The way to find a conversation id.
router.get("/conversations", [query("userId").isString().notEmpty()], async (req, res) => {
  if (!checkValidation(req, res)) return;
  res.set("Cache-Control", "no-store");
  const userId = req.query.userId;
  try {
    const conversations = await prisma.conversation.findMany({
      where: { OR: [{ participantAId: userId }, { participantBId: userId }] },
      include: { ...PARTICIPANTS, _count: { select: { messages: true } } },
      orderBy: { updatedAt: "desc" },
      take: 200,
    });
    const archived = await prisma.message.groupBy({
      by: ["conversationId"],
      where: { conversationId: { in: conversations.map((c) => c.id) }, archivedAt: { not: null } },
      _count: { _all: true },
    });
    const archivedBy = new Map(archived.map((a) => [a.conversationId, a._count._all]));

    await logAudit(req, "Listed user conversations", `User ${userId}`, userId);
    res.json(
      conversations.map((c) => ({
        id: c.id,
        participants: [participantView(c.participantA), participantView(c.participantB)],
        context: conversationContext(c),
        messageCount: c._count.messages,
        archivedCount: archivedBy.get(c.id) ?? 0,
        updatedAt: c.updatedAt,
      })),
    );
  } catch (err) {
    console.error(`[admin] Failed to list conversations for user ${userId}:`, err);
    captureError(err, "admin");
    res.status(500).json({ message: "Couldn't load those conversations." });
  }
});

// GET /admin/conversations/:id/messages[?archived=all|only|exclude] — a conversation's messages,
// archived ones included by default, each with its archivedAt.
router.get(
  "/conversations/:id/messages",
  [param("id").isString(), query("archived").optional().isIn(["all", "only", "exclude"])],
  async (req, res) => {
    if (!checkValidation(req, res)) return;
    res.set("Cache-Control", "no-store");
    const { id } = req.params;
    const which = req.query.archived ?? "all";
    try {
      const conversation = await prisma.conversation.findUnique({ where: { id }, include: PARTICIPANTS });
      if (!conversation) return res.status(404).json({ message: "Conversation not found." });

      const messages = await prisma.message.findMany({
        where: { conversationId: id, ...(which === "only" ? { archivedAt: { not: null } } : which === "exclude" ? { archivedAt: null } : {}) },
        orderBy: { createdAt: "asc" },
      });

      // Logged BEFORE the messages go out, and a failure to log aborts the request: no access without a trail.
      // No single account: a conversation has two people, so no userId.
      await logAudit(req, "Viewed conversation messages", `Conversation ${id}`);

      const names = new Map([conversation.participantA, conversation.participantB].map((u) => [u.id, u.name]));
      res.json({
        conversation: {
          id: conversation.id,
          participants: [participantView(conversation.participantA), participantView(conversation.participantB)],
          context: conversationContext(conversation),
        },
        messages: messages.map((m) => ({
          id: m.id,
          senderId: m.senderId,
          senderName: names.get(m.senderId) ?? null,
          body: m.body,
          createdAt: m.createdAt,
          readAt: m.readAt,
          archivedAt: m.archivedAt,
        })),
      });
    } catch (err) {
      console.error(`[admin] Failed to load conversation ${id}:`, err);
      captureError(err, "admin");
      res.status(500).json({ message: "Couldn't load that conversation." });
    }
  },
);

// -----------------------------------------------------------------------
// Refunds (Terms 5.5-5.10). A refund is requested from Paystack when a user cancels inside the
// 3-day window; one that Paystack refused or could not be reached for is left "failed" with the
// reason, and an admin can send it again here. Retrying is safe: lib/payments.js asks Paystack
// whether it already holds a refund for the payment first.
// -----------------------------------------------------------------------
router.get("/refunds", async (req, res) => {
  const rows = await prisma.refund.findMany({ orderBy: { createdAt: "desc" }, take: 100, include: { user: { select: { name: true } } } });
  res.json(
    rows.map((r) => ({
      id: r.id,
      status: r.status,
      amountKobo: r.amountKobo,
      reason: r.reason,
      userName: r.user.name,
      failureReason: r.failureReason,
      attempts: r.attempts,
      expectedAt: r.expectedAt,
      processedAt: r.processedAt,
      createdAt: r.createdAt,
    })),
  );
});

router.post("/refunds/:id/retry", [param("id").isString()], async (req, res) => {
  if (!checkValidation(req, res)) return;
  const refund = await prisma.refund.findUnique({ where: { id: req.params.id } });
  if (!refund) return res.status(404).json({ message: "Refund not found." });
  if (refund.status !== "failed") return res.status(409).json({ message: "Only a failed refund can be retried." });
  const after = await processRefund(refund.id);
  await logAudit(req, "Retried refund", `Refund ${refund.id}`, refund.userId);
  res.json({ id: after.id, status: after.status, failureReason: after.failureReason });
});

module.exports = router;
