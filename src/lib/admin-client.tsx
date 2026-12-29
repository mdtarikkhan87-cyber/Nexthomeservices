"use client";

import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { useLiveEvent, type AdminQueueChangedEvent } from "./live-events";
import { AdminActionError } from "./admin-action-error";
import { authedRequest as apiAuthedRequest } from "./backend-client";
import { ContentItemState, RoleName } from "./types";

// ---------------------------------------------------------------------------
// Admin data layer — real backend now (see nexthome-api/src/routes/admin.routes.js).
//
// Shaped exactly like the mock layer it replaces: useAdminUsers(),
// useAdminListings(), useAdminComplaints() are the same calls the admin
// pages already make — only what's inside them changed. No admin page
// reaches into a data source directly.
// ---------------------------------------------------------------------------

// Same translation reasoning as every other -client.ts file: Prisma enums
// can't use hyphens, so several fields are underscored server-side.
type BackendRoleName = "landlord" | "tenant_buyer" | "service_provider" | "advertiser" | "service_user";
type BackendRoleState = "role_added" | "pending_admin_document_review" | "role_verified";
type BackendContentItemState = "pending_review" | "live" | "rejected";
type BackendSubscriptionState = "inactive" | "pending_confirmation" | "active";
type FrontendSubscriptionState = "inactive" | "pending-confirmation" | "active";

const ROLE_TO_FRONTEND: Record<BackendRoleName, RoleName> = {
  landlord: "landlord",
  tenant_buyer: "tenant-buyer",
  service_provider: "service-provider",
  advertiser: "advertiser",
  service_user: "service-user",
};
const ROLE_TO_BACKEND: Record<RoleName, BackendRoleName> = {
  landlord: "landlord",
  "tenant-buyer": "tenant_buyer",
  "service-provider": "service_provider",
  advertiser: "advertiser",
  "service-user": "service_user",
};
const ROLE_STATE_TO_FRONTEND: Record<BackendRoleState, AdminUserRoleRow["state"]> = {
  role_added: "role-added",
  pending_admin_document_review: "pending-admin-document-review",
  role_verified: "role-verified",
};
const STATUS_TO_FRONTEND: Record<BackendContentItemState, ContentItemState> = {
  pending_review: "pending-review",
  live: "live",
  rejected: "rejected",
};
const SUBSCRIPTION_STATE_TO_FRONTEND: Record<BackendSubscriptionState, FrontendSubscriptionState> = {
  inactive: "inactive",
  pending_confirmation: "pending-confirmation",
  active: "active",
};

// ---- Load state -------------------------------------------------------------
//
// A failed fetch used to leave an empty list, which every page rendered as "No
// users yet" / "No complaints": a broken connection looked like an empty system.
// Each list hook now also reports whether its LAST attempt is still running, worked,
// or failed, and whether it has EVER worked (so a failed refresh can keep showing the
// older data with a notice, instead of blanking the screen). Pages render this with
// AdminLoadGate (components/admin/AdminLoadError.tsx).

export type AdminLoadState = "loading" | "ready" | "error";

export interface AdminLoad {
  loadState: AdminLoadState;
  /** At least one fetch has succeeded, so there is data on screen even if the latest attempt failed. */
  hasLoaded: boolean;
  /** Try again. Shows nothing new while it runs if there is already data. */
  reload: () => void;
}

function useLoadStatus() {
  const [loadState, setLoadState] = useState<AdminLoadState>("loading");
  const [hasLoaded, setHasLoaded] = useState(false);
  const markLoading = useCallback(() => setLoadState("loading"), []);
  const markLoaded = useCallback(() => {
    setLoadState("ready");
    setHasLoaded(true);
  }, []);
  const markFailed = useCallback(() => setLoadState("error"), []);
  return { loadState, hasLoaded, markLoading, markLoaded, markFailed };
}

// ---- Actions ----------------------------------------------------------------
//
// Every moderation action is a PATCH followed by a re-read of the list. The two steps fail
// differently, and only the first is the action failing:
//   - the PATCH fails: re-read the list quietly (another admin may already have done it, or the
//     server may have saved it before erroring) and rethrow, so the page can show why;
//   - the PATCH worked but the re-read fails: the action did NOT fail. The list's own
//     "Couldn't refresh" notice (loadState) covers it, so it is swallowed here.
async function patchThenRefresh(path: string, refetch: () => Promise<void>) {
  try {
    await apiAuthedRequest(path, { method: "PATCH" });
  } catch (err) {
    refetch().catch(() => {});
    throw err;
  }
  await refetch().catch(() => {});
}

// ---- Audit log --------------------------------------------------------------
//
// REAL BACKEND NOW (see nexthome-api/src/routes/admin.routes.js GET
// /admin/activity). This used to be pure client-side React state, logged
// from each hook below AFTER its own mutation succeeded — which meant the
// Activity tab reset to empty on every page reload and was never shared
// between admin sessions or admins. The backend now writes an entry
// server-side, inside the same request that makes the change, so this is
// just a fetch — no more logAction() calls scattered through the hooks
// below, and no more "HONEST SCOPE: not WHO" limitation, since a real
// table can properly attribute an entry to the admin who made it.

export interface AdminAuditLogEntry {
  id: string;
  action: string;
  itemTitle: string;
  actorName: string;
  timestamp: Date;
}

interface BackendAuditLogEntry {
  id: string;
  action: string;
  itemTitle: string;
  actorName: string;
  timestamp: string;
}

export function useAdminActivity() {
  const [entries, setEntries] = useState<AdminAuditLogEntry[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const { loadState, hasLoaded, markLoading, markLoaded, markFailed } = useLoadStatus();

  const refetch = useCallback(async () => {
    setIsLoading(true);
    try {
      const result = await apiAuthedRequest<BackendAuditLogEntry[]>("/admin/activity");
      setEntries(result.map((e) => ({ ...e, timestamp: new Date(e.timestamp) })));
      markLoaded();
    } catch (err) {
      markFailed();
      throw err;
    } finally {
      setIsLoading(false);
    }
  }, [markLoaded, markFailed]);

  const reload = useCallback(() => {
    markLoading();
    refetch().catch(() => {});
  }, [markLoading, refetch]);

  // Live: every admin action writes an audit entry.
  useLiveEvent<AdminQueueChangedEvent>("admin:queue-changed", () => {
    refetch().catch(() => {});
  });

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(async () => {
      if (cancelled) return;
      setIsLoading(true);
      try {
        const result = await apiAuthedRequest<BackendAuditLogEntry[]>("/admin/activity");
        if (!cancelled) {
          setEntries(result.map((e) => ({ ...e, timestamp: new Date(e.timestamp) })));
          markLoaded();
        }
      } catch {
        if (!cancelled) markFailed();
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [markLoaded, markFailed]);

  return { entries, isLoading, refetch, loadState, hasLoaded, reload };
}

// ---- Users ----------------------------------------------------------------

export interface AdminUserRoleRow {
  role: RoleName;
  state: "role-added" | "pending-admin-document-review" | "role-verified";
  /** landlord only — null/undefined for every other role. */
  subscriptionState?: FrontendSubscriptionState;
  /** Whether a document exists on file for this role, in ANY state — not
      just while pending. Used to decide whether "Review document" shows at
      all for a role-added (previously rejected) or role-verified row. The
      raw key is never sent down for this; see admin.routes.js. */
  hasDocument: boolean;
}

export interface AdminUser {
  id: string;
  name: string;
  /** "company" registrations are reviewed on three documents, not one. */
  accountType: "individual" | "company";
  companyName?: string;
  roles: AdminUserRoleRow[];
}

interface BackendAdminUser {
  id: string;
  name: string;
  accountType?: "individual" | "company";
  companyName?: string | null;
  roles: {
    role: BackendRoleName;
    state: BackendRoleState;
    subscriptionState: BackendSubscriptionState | null;
    hasDocument: boolean;
  }[];
}

export function useAdminUsers() {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const { loadState, hasLoaded, markLoading, markLoaded, markFailed } = useLoadStatus();

  // Still throws on failure (setRole awaits it), but now also records that it failed.
  const refetch = useCallback(async () => {
    let result: BackendAdminUser[];
    try {
      result = await apiAuthedRequest<BackendAdminUser[]>("/admin/users");
    } catch (err) {
      markFailed();
      throw err;
    }
    setUsers(
      result.map((u) => ({
        id: u.id,
        name: u.name,
        accountType: u.accountType ?? "individual",
        companyName: u.companyName ?? undefined,
        roles: u.roles.map((r) => ({
          role: ROLE_TO_FRONTEND[r.role],
          state: ROLE_STATE_TO_FRONTEND[r.state],
          subscriptionState: r.subscriptionState ? SUBSCRIPTION_STATE_TO_FRONTEND[r.subscriptionState] : undefined,
          hasDocument: r.hasDocument,
        })),
      })),
    );
    markLoaded();
  }, [markLoaded, markFailed]);

  const reload = useCallback(() => {
    markLoading();
    refetch().catch(() => {});
  }, [markLoading, refetch]);

  // Live: a user submitted documents (or another admin acted) — re-read the queue.
  useLiveEvent<AdminQueueChangedEvent>("admin:queue-changed", (e) => {
    if (e.kind === "user-role") refetch().catch(() => {});
  });

  // Written as a promise callback (not synchronous code in the effect body)
  // to satisfy React's "no setState directly in an effect" guidance — same
  // pattern as listings-context.tsx's refetchMyListings effect.
  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(async () => {
      try {
        if (!cancelled) await refetch();
      } catch {
        // refetch has recorded the failure (loadState "error"); the page shows it with a Retry.
      }
    });
    return () => {
      cancelled = true;
    };
  }, [refetch]);

  const setRole = useCallback(
    async (userId: string, role: RoleName, action: "verify" | "reject") => {
      await patchThenRefresh(`/admin/users/${userId}/roles/${ROLE_TO_BACKEND[role]}/${action}`, refetch);
    },
    [refetch],
  );

  // Stand-in for real payment processing (Stripe/Paystack), which isn't
  // wired up yet — landlord-only, matching the backend's scoping of
  // subscriptionState to that one role.
  const setSubscription = useCallback(
    async (userId: string, action: "activate-subscription" | "deactivate-subscription") => {
      await patchThenRefresh(`/admin/users/${userId}/roles/landlord/${action}`, refetch);
    },
    [refetch],
  );

  return {
    users,
    loadState,
    hasLoaded,
    reload,
    verifyUserRole: (userId: string, role: RoleName) => setRole(userId, role, "verify"),
    rejectUserRole: (userId: string, role: RoleName) => setRole(userId, role, "reject"),
    activateSubscription: (userId: string) => setSubscription(userId, "activate-subscription"),
    deactivateSubscription: (userId: string) => setSubscription(userId, "deactivate-subscription"),
  };
}

export interface AdminDocumentFile {
  available: boolean;
  /** A short-lived (5 min) signed URL — only present when available. Never
      cached; re-fetch on every dialog open rather than reusing a stale one. */
  url?: string;
  fileName?: string;
  kind?: "image" | "pdf" | "other";
  submittedAt: string | null;
  reason?: "no-document" | "placeholder" | "not-found";
}

/** What the applicant typed about themselves, for the admin to compare by eye with what is
    printed on the documents (Terms 5.12.4). Nothing here is read from a document by machine. */
export interface AdminApplicantDetails {
  accountType: "individual" | "company";
  /** "YYYY-MM-DD". Null for companies, and for accounts from before the check. */
  dateOfBirth: string | null;
  /** Companies: must match the trading name on the CAC certificate (Terms 2.3.2). */
  companyName: string | null;
}

export interface AdminCompanyDocument extends AdminDocumentFile {
  type: "cac_certificate" | "proof_of_address";
  label: string;
}

export interface AdminDocumentReview extends AdminDocumentFile {
  applicant: AdminApplicantDetails;
  /** Company registrations only: the CAC certificate and the proof of address. The
      representative's government ID is the document above. */
  companyDocuments?: AdminCompanyDocument[];
}

// Plain on-demand fetch, not a hook — called once when a review dialog
// opens, never preloaded for every row. Not wrapped in useAdminUsers()
// because unlike the list data, this isn't something every page render
// needs: it's a 5-minute signed link, fetched fresh each time it's viewed.
export function fetchUserDocument(userId: string, role: RoleName): Promise<AdminDocumentReview> {
  return apiAuthedRequest<AdminDocumentReview>(`/admin/users/${userId}/roles/${ROLE_TO_BACKEND[role]}/document`);
}

// ---- Listings ---------------------------------------------------------------

export interface AdminListingRow {
  id: string;
  kind: "property" | "service" | "advertisement";
  title: string;
  status: ContentItemState;
}

interface BackendAdminListingRow {
  id: string;
  kind: "property" | "service" | "advertisement";
  title: string;
  status: BackendContentItemState;
}

export function useAdminListings() {
  const [listings, setListings] = useState<AdminListingRow[]>([]);
  const { loadState, hasLoaded, markLoading, markLoaded, markFailed } = useLoadStatus();

  // Still throws on failure (setStatus awaits it), but now also records that it failed.
  const refetch = useCallback(async () => {
    let result: BackendAdminListingRow[];
    try {
      result = await apiAuthedRequest<BackendAdminListingRow[]>("/admin/listings");
    } catch (err) {
      markFailed();
      throw err;
    }
    setListings(result.map((row) => ({ ...row, status: STATUS_TO_FRONTEND[row.status] })));
    markLoaded();
  }, [markLoaded, markFailed]);

  const reload = useCallback(() => {
    markLoading();
    refetch().catch(() => {});
  }, [markLoading, refetch]);

  // Live: a listing/service/ad was submitted (or another admin acted).
  useLiveEvent<AdminQueueChangedEvent>("admin:queue-changed", (e) => {
    if (e.kind === "listing") refetch().catch(() => {});
  });

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(async () => {
      try {
        if (!cancelled) await refetch();
      } catch {
        // refetch has recorded the failure (loadState "error"); the page shows it with a Retry.
      }
    });
    return () => {
      cancelled = true;
    };
  }, [refetch]);

  // approveListing/rejectListing take only an id (matching the mock
  // layer's exact signature) — kind is looked up from the currently loaded
  // rows rather than asked for again, since the backend needs to know
  // which table (Listing vs ServiceListing) to update.
  const setStatus = useCallback(
    async (id: string, action: "approve" | "reject") => {
      const row = listings.find((r) => r.id === id);
      if (!row) {
        // Used to return silently, which looked like success. Say so, and re-read the list.
        refetch().catch(() => {});
        throw new AdminActionError("That item is no longer in the list. Refresh the page and try again.");
      }
      await patchThenRefresh(`/admin/listings/${row.kind}/${id}/${action}`, refetch);
    },
    [listings, refetch],
  );

  return {
    listings,
    loadState,
    hasLoaded,
    reload,
    pending: listings.filter((row) => row.status === "pending-review"),
    approveListing: (id: string) => setStatus(id, "approve"),
    rejectListing: (id: string) => setStatus(id, "reject"),
  };
}

export interface AdminAdReview {
  headline: string;
  linkUrl: string;
  /** Public by design (ad images are served from a publicly-readable S3
      prefix) — passed through unsigned, never a signed URL. */
  imageUrl: string;
  status: ContentItemState;
  /** A dev-mode placeholder recorded before S3 was configured — won't
      resolve to a real image. Not the same as a URL that 404s at render
      time (see the dialog's onError handling for that case). */
  isPlaceholder: boolean;
}

interface BackendAdReview {
  headline: string;
  linkUrl: string;
  imageUrl: string;
  status: BackendContentItemState;
  isPlaceholder: boolean;
}

// Plain on-demand fetch, same reasoning as fetchUserDocument above — the
// combined /admin/listings list deliberately omits imageUrl/linkUrl (see
// admin.routes.js), so this is fetched only when a review dialog opens.
export async function fetchAdReview(adId: string): Promise<AdminAdReview> {
  const result = await apiAuthedRequest<BackendAdReview>(`/admin/listings/advertisement/${adId}/review`);
  return { ...result, status: STATUS_TO_FRONTEND[result.status] };
}

export interface AdminListingReviewPhoto {
  url: string;
  isPlaceholder: boolean;
}

export interface AdminListingReview {
  title: string;
  description: string;
  status: ContentItemState;
  /** The listing's own moderation flag — true only after an admin has
      approved it at least once. Separate from ownerVerificationState. */
  verified: boolean;
  submittedAt: string;
  ownerName: string;
  /** The OWNER's own identity-verification state (landlord/service_provider
      role), not the listing's `verified` flag — null if, somehow, the owner
      no longer holds that role at all. */
  ownerVerificationState: AdminUserRoleRow["state"] | null;
  photos: AdminListingReviewPhoto[];
}

interface BackendListingReview {
  title: string;
  description: string;
  status: BackendContentItemState;
  verified: boolean;
  submittedAt: string;
  ownerName: string;
  ownerVerificationState: BackendRoleState | null;
  photos: AdminListingReviewPhoto[];
}

// Plain on-demand fetch, same reasoning as fetchAdReview above. kind is
// "property" | "service" only — advertisement keeps fetchAdReview/its own
// route (see admin.routes.js).
export async function fetchListingReview(
  kind: "property" | "service",
  id: string,
): Promise<AdminListingReview> {
  const result = await apiAuthedRequest<BackendListingReview>(`/admin/listings/${kind}/${id}/review`);
  return {
    ...result,
    status: STATUS_TO_FRONTEND[result.status],
    ownerVerificationState: result.ownerVerificationState
      ? ROLE_STATE_TO_FRONTEND[result.ownerVerificationState]
      : null,
  };
}

// ---- Complaints -------------------------------------------------------------

export type ComplaintStatus = "open" | "resolved";

export interface Complaint {
  id: string;
  subject: string;
  description: string;
  status: ComplaintStatus;
}

interface BackendComplaint {
  id: string;
  subject: string;
  body: string;
  status: "open" | "in_review" | "resolved";
}

// Collapses the backend's 3-state status into this UI's existing 2-state
// model (open vs resolved) — in_review has no separate treatment anywhere
// in the admin UI, so it folds into "open" rather than inventing a third
// badge state this pass never asked for.
function toFrontendComplaint(b: BackendComplaint): Complaint {
  return {
    id: b.id,
    subject: b.subject,
    description: b.body,
    status: b.status === "resolved" ? "resolved" : "open",
  };
}

interface AdminComplaintsContextValue extends AdminLoad {
  complaints: Complaint[];
  /** Resolves when the server has saved it; rejects (so the page can show why) when it has not. */
  resolveComplaint: (id: string) => Promise<void>;
}

const AdminComplaintsContext = createContext<AdminComplaintsContextValue | null>(null);

// A CONTEXT, same as the mock layer it replaces — admin/layout.tsx (not the
// page components underneath it, which remount on every route change) is
// what persists across navigation between sibling /admin/* routes, so this
// is the one piece of admin state that actually needs to live there.
export function AdminComplaintsProvider({ children }: { children: ReactNode }) {
  const [complaints, setComplaints] = useState<Complaint[]>([]);
  // Bumped by a live "admin:queue-changed" (kind "complaint") to re-read the list.
  const [reloadKey, setReloadKey] = useState(0);
  const { loadState, hasLoaded, markLoading, markLoaded, markFailed } = useLoadStatus();
  useLiveEvent<AdminQueueChangedEvent>("admin:queue-changed", (e) => {
    if (e.kind === "complaint") setReloadKey((k) => k + 1);
  });

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(async () => {
      try {
        const result = await apiAuthedRequest<BackendComplaint[]>("/admin/complaints");
        if (!cancelled) {
          setComplaints(result.map(toFrontendComplaint));
          markLoaded();
        }
      } catch {
        // Not an empty list: record the failure so the page can say so and offer a Retry.
        if (!cancelled) markFailed();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [reloadKey, markLoaded, markFailed]);

  const reload = useCallback(() => {
    markLoading();
    setReloadKey((k) => k + 1);
  }, [markLoading]);

  const resolveComplaint = useCallback(async (id: string) => {
    try {
      await apiAuthedRequest(`/admin/complaints/${id}/resolve`, { method: "PATCH" });
    } catch (err) {
      setReloadKey((k) => k + 1); // re-read the list quietly: it may already be resolved
      throw err;
    }
    setComplaints((prev) => prev.map((c) => (c.id === id ? { ...c, status: "resolved" as const } : c)));
  }, []);

  const value = useMemo(
    () => ({ complaints, resolveComplaint, loadState, hasLoaded, reload }),
    [complaints, resolveComplaint, loadState, hasLoaded, reload],
  );

  return <AdminComplaintsContext.Provider value={value}>{children}</AdminComplaintsContext.Provider>;
}

export function useAdminComplaints() {
  const ctx = useContext(AdminComplaintsContext);
  if (!ctx) throw new Error("useAdminComplaints must be used within AdminComplaintsProvider");
  return ctx;
}

// ---- Messages (Terms 4.9) ---------------------------------------------------
//
// Archived messages (older than 60 days) are hidden from the two people in a
// conversation but stay readable here. Each look is recorded in the activity log by id.

export interface AdminConversationParticipant {
  id: string;
  name: string;
  /** The account was deleted: the name is already "Deleted user". */
  deleted: boolean;
}

export interface AdminConversationContext {
  kind: "listing" | "service";
  id: string;
  title: string;
}

export interface AdminConversationSummary {
  id: string;
  participants: AdminConversationParticipant[];
  context: AdminConversationContext | null;
  messageCount: number;
  archivedCount: number;
  updatedAt: string;
}

export interface AdminConversationMessage {
  id: string;
  senderId: string;
  senderName: string | null;
  body: string;
  createdAt: string;
  readAt: string | null;
  /** Set once the message is archived (hidden from the two people). */
  archivedAt: string | null;
}

export interface AdminConversationDetail {
  conversation: {
    id: string;
    participants: AdminConversationParticipant[];
    context: AdminConversationContext | null;
  };
  messages: AdminConversationMessage[];
}

/** Every conversation the account is in, newest activity first. Plain on-demand fetch (it is logged). */
export function fetchUserConversations(userId: string): Promise<AdminConversationSummary[]> {
  return apiAuthedRequest<AdminConversationSummary[]>(`/admin/conversations?userId=${encodeURIComponent(userId)}`);
}

/** One conversation's messages, archived ones included and marked. */
export function fetchConversationMessages(conversationId: string): Promise<AdminConversationDetail> {
  return apiAuthedRequest<AdminConversationDetail>(`/admin/conversations/${encodeURIComponent(conversationId)}/messages`);
}
