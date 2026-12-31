"use client";

import Link from "next/link";
import { ReactNode, useState } from "react";
import { AdminLoadGate } from "@/components/admin/AdminLoadError";
import { AdReviewDialog } from "@/components/admin/AdReviewDialog";
import { DocumentReviewDialog } from "@/components/admin/DocumentReviewDialog";
import { FailedRefundsNotice } from "@/components/admin/FailedRefundsNotice";
import { ListingReviewDialog } from "@/components/admin/ListingReviewDialog";
import { Button } from "@/components/ui/Button";
import { ConfirmationDialog } from "@/components/ui/ConfirmationDialog";
import { EmptyState } from "@/components/ui/EmptyState";
import { StatusBadge, statusBadgeColor, StatusKind } from "@/components/ui/StatusBadge";
import { AdminListingRow, useAdminComplaints, useAdminListings, useAdminUsers } from "@/lib/admin-client";
import { ROLE_LABELS } from "@/lib/roles";
import { RoleName } from "@/lib/types";
import { useAdminAction } from "@/lib/use-admin-action";

function pluralize(count: number, singular: string, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

/**
 * One KPI tile. The count is the click target (a real Link, not a button
 * inside a link) so the whole card navigates — Overview is meant to be
 * jumped off from, not just read.
 *
 * The number is tinted to match its badge's color, read from StatusBadge
 * itself (statusBadgeColor) rather than a second copy of that table — so if
 * "pending"'s color ever changes, this follows without a separate edit.
 * Today that means pending/open render in the same deep-blue as live/verified
 * (globals.css defines no amber or green status color, only blue-family +
 * terracotta for rejected — see IMPLEMENTATION_NOTES.md #12 on why an
 * invented shade isn't added here without a brand-owner decision), so the
 * tint is a subtler cue than color alone — which is also why the badge
 * (icon + label) stays the primary signal, per DESIGN_SYSTEM.md §7.
 */
function StatTile({
  href,
  count,
  label,
  badgeKind,
  badgeLabel,
  captions,
}: {
  href: string;
  count: number;
  label: string;
  badgeKind: StatusKind;
  badgeLabel: string;
  captions?: string[];
}) {
  return (
    <Link
      href={href}
      className="group flex flex-col gap-3 rounded-[var(--radius-card)] border border-[var(--color-border-hairline)] bg-[var(--color-surface-raised)] p-5 shadow-[var(--elevation-xs)] transition-[border-color,box-shadow] duration-[var(--motion-duration-short)] hover:border-[var(--color-brand-primary)] hover:shadow-[var(--elevation-sm)]"
    >
      <StatusBadge kind={badgeKind} label={badgeLabel} dense className="self-start" />
      <div>
        <p className="text-3xl font-bold" style={{ color: statusBadgeColor(badgeKind) }}>
          {count}
        </p>
        {captions?.map((caption) => (
          <p key={caption} className="mt-0.5 text-xs text-[var(--color-text-secondary)]">
            {caption}
          </p>
        ))}
      </div>
      <p className="u-ui text-sm font-bold text-[var(--color-text-secondary)] group-hover:text-[var(--color-text-primary)]">
        {label}
      </p>
    </Link>
  );
}

function StatTileGrid({ children }: { children: ReactNode }) {
  return <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-4">{children}</div>;
}

// One "needs attention" row — either a user's pending role or a pending
// listing. No complaint variant: complaints are deliberately excluded from
// this list (a scoping decision, not a data-availability gap — resolving a
// complaint is a real action, see useAdminComplaints() below).
type AttentionItem =
  | { source: "user-role"; userId: string; userName: string; role: RoleName }
  | { source: "listing"; row: AdminListingRow };

export default function AdminOverviewPage() {
  const { users, loadState: usersState, hasLoaded: usersLoaded, reload: reloadUsers, verifyUserRole, rejectUserRole } = useAdminUsers();
  const {
    listings,
    loadState: listingsState,
    hasLoaded: listingsLoaded,
    reload: reloadListings,
    pending,
    approveListing,
    rejectListing,
  } = useAdminListings();
  const {
    complaints,
    loadState: complaintsState,
    hasLoaded: complaintsLoaded,
    reload: reloadComplaints,
  } = useAdminComplaints();
  // Only one confirmation dialog is open at a time, so one action state serves all three.
  const action = useAdminAction();
  const [reviewing, setReviewing] = useState<AttentionItem | null>(null);
  const [verifying, setVerifying] = useState<{ userId: string; userName: string; role: RoleName } | null>(null);
  const [approving, setApproving] = useState<AdminListingRow | null>(null);
  const [rejecting, setRejecting] = useState<AttentionItem | null>(null);

  const pendingUsers = users.filter((user) =>
    user.roles.some((role) => role.state === "pending-admin-document-review")
  ).length;
  const liveListings = listings.filter((row) => row.status === "live");
  const rejectedListings = listings.filter((row) => row.status === "rejected").length;
  const openComplaints = complaints.filter((c) => c.status === "open").length;

  const byKind = (rows: AdminListingRow[], kind: AdminListingRow["kind"]) =>
    rows.filter((row) => row.kind === kind).length;

  const pendingBreakdown = `${pluralize(byKind(pending, "property"), "property", "properties")}, ${pluralize(
    byKind(pending, "service"),
    "service"
  )}, ${pluralize(byKind(pending, "advertisement"), "ad", "ads")}`;
  const liveBreakdown = `${pluralize(byKind(liveListings, "property"), "property", "properties")}, ${pluralize(
    byKind(liveListings, "service"),
    "service"
  )}, ${pluralize(byKind(liveListings, "advertisement"), "ad", "ads")}`;

  // No rejected caption on Pending users: unlike listings, RoleState
  // (lib/types.ts) has no "rejected" state — rejecting a role's document
  // review returns it to "role-added", not a terminal rejected state — so
  // there is nothing real to count here without inventing a state that
  // doesn't exist in the model.

  // The first three pending items in the order the API returns them. The admin
  // list types carry no submitted-at time, so this is NOT "oldest first": users
  // come oldest account first, listings newest first within each kind
  // (properties, then services, then ads). Users before listings is an
  // arbitrary but fixed, stated tiebreak.
  const attentionItems: AttentionItem[] = [
    ...users.flatMap((user) =>
      user.roles
        .filter((role) => role.state === "pending-admin-document-review")
        .map((role): AttentionItem => ({ source: "user-role", userId: user.id, userName: user.name, role: role.role }))
    ),
    ...pending.map((row): AttentionItem => ({ source: "listing", row })),
  ].slice(0, 3);

  return (
    <div>
      <h1 className="text-2xl font-bold tracking-tight text-[var(--color-text-primary)]">Admin overview</h1>
      <p className="mt-1.5 text-[var(--color-text-secondary)]">
        Pending reviews, live listings and open complaints at a glance. Everything else is in the admin menu.
      </p>

      {/* Outside the gate below: it asks on its own, and neither failure hides the other. */}
      <FailedRefundsNotice className="mt-6" />

      {/* A failed load must not read as "0 pending, 0 live": the counts and the attention list
          only show once all three lists have loaded, and a failed refresh gets a notice. */}
      <AdminLoadGate
        className="mt-6"
        what="the overview"
        load={[
          { loadState: usersState, hasLoaded: usersLoaded, reload: reloadUsers },
          { loadState: listingsState, hasLoaded: listingsLoaded, reload: reloadListings },
          { loadState: complaintsState, hasLoaded: complaintsLoaded, reload: reloadComplaints },
        ]}
      >
        <StatTileGrid>
          <StatTile
            href="/admin/users"
            count={pendingUsers}
            label="Pending users"
            badgeKind="pending"
            badgeLabel="Pending"
          />
          <StatTile
            href="/admin/listings"
            count={pending.length}
            label="Pending listings"
            badgeKind="pending"
            badgeLabel="Pending"
            captions={[pendingBreakdown]}
          />
          <StatTile
            href="/admin/listings"
            count={liveListings.length}
            label="Live listings"
            badgeKind="live"
            badgeLabel="Live"
            captions={[liveBreakdown, `${rejectedListings} rejected`]}
          />
          <StatTile
            href="/admin/complaints"
            count={openComplaints}
            label="Open complaints"
            badgeKind="pending"
            badgeLabel="Open"
          />
        </StatTileGrid>

        <div className="mt-8">
          <h2 className="u-label text-[var(--color-text-secondary)]">Needs your attention</h2>

          {attentionItems.length === 0 ? (
            <EmptyState
              className="mt-2.5"
              title="You're all caught up"
              description="No pending users or listings need review right now."
            />
          ) : (
            <ul className="mt-2.5 flex flex-col gap-1">
              {attentionItems.map((item) => {
                if (item.source === "user-role") {
                  const key = `${item.userId}:${item.role}`;
                  return (
                    <li
                      key={key}
                      className="flex flex-wrap items-center gap-2.5 rounded-[var(--radius-control)] border border-[var(--color-border-hairline)] px-3 py-1.5"
                    >
                      <StatusBadge kind="pending" label="Pending Document Review" dense />
                      <p className="min-w-0 flex-1 truncate text-sm font-bold text-[var(--color-text-primary)]">
                        {item.userName} — {ROLE_LABELS[item.role]}
                      </p>
                      <Button variant="secondary" size="dense" onClick={() => setReviewing(item)}>
                        Review
                      </Button>
                    </li>
                  );
                }

                const { row } = item;
                return (
                  <li
                    key={row.id}
                    className="flex flex-wrap items-center gap-2.5 rounded-[var(--radius-control)] border border-[var(--color-border-hairline)] px-3 py-1.5"
                  >
                    <StatusBadge kind="pending" dense />
                    <p className="min-w-0 flex-1 truncate text-sm font-bold text-[var(--color-text-primary)]">
                      {row.title}
                    </p>
                    <Button variant="secondary" size="dense" onClick={() => setReviewing(item)}>
                      Review
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </AdminLoadGate>

      {/* Every "Needs your attention" item is, by construction, in a
          pending state — a user-role item is always pending-admin-
          document-review, a listing item is always pending-review — so
          these dialogs never need a status/mode decision the way the
          Users and Listings pages do; it's always the fully-actionable
          variant. Reusing the exact same dialog components as those pages
          (not copies) means Verify/Approve now go through the same
          ConfirmationDialog + audit-log path as everywhere else, which
          Overview's old inline buttons never did — they fired immediately
          with no confirmation step at all. */}
      {reviewing &&
        (reviewing.source === "user-role" ? (
          <DocumentReviewDialog
            open={reviewing !== null}
            userId={reviewing.userId}
            userName={reviewing.userName}
            role={reviewing.role}
            roleLabel={ROLE_LABELS[reviewing.role]}
            onClose={() => setReviewing(null)}
            mode={{
              kind: "actionable",
              onVerify: () => {
                setVerifying(reviewing);
                setReviewing(null);
              },
              onReject: () => {
                setRejecting(reviewing);
                setReviewing(null);
              },
            }}
          />
        ) : reviewing.row.kind === "advertisement" ? (
          <AdReviewDialog
            open={reviewing !== null}
            adId={reviewing.row.id}
            status={reviewing.row.status}
            fallbackTitle={reviewing.row.title}
            onClose={() => setReviewing(null)}
            onApprove={() => {
              setApproving(reviewing.row);
              setReviewing(null);
            }}
            onReject={() => {
              setRejecting(reviewing);
              setReviewing(null);
            }}
          />
        ) : (
          <ListingReviewDialog
            open={reviewing !== null}
            kind={reviewing.row.kind}
            id={reviewing.row.id}
            status={reviewing.row.status}
            fallbackTitle={reviewing.row.title}
            onClose={() => setReviewing(null)}
            onApprove={() => {
              setApproving(reviewing.row);
              setReviewing(null);
            }}
            onReject={() => {
              setRejecting(reviewing);
              setReviewing(null);
            }}
          />
        ))}

      <ConfirmationDialog
        open={verifying !== null}
        title={verifying ? `Verify ${ROLE_LABELS[verifying.role]} for ${verifying.userName}?` : ""}
        description="Their document review passes and the role becomes verified."
        confirmLabel="Verify"
        destructive={false}
        busy={action.busy}
        error={action.error}
        onCancel={() => {
          setVerifying(null);
          action.reset();
        }}
        onConfirm={async () => {
          if (verifying && (await action.run(() => verifyUserRole(verifying.userId, verifying.role)))) setVerifying(null);
        }}
      />

      <ConfirmationDialog
        open={approving !== null}
        title={approving ? `Approve "${approving.title}"?` : ""}
        description="It becomes visible to the public immediately."
        confirmLabel="Approve"
        destructive={false}
        busy={action.busy}
        error={action.error}
        onCancel={() => {
          setApproving(null);
          action.reset();
        }}
        onConfirm={async () => {
          if (approving && (await action.run(() => approveListing(approving.id)))) setApproving(null);
        }}
      />

      <ConfirmationDialog
        open={rejecting !== null}
        title={
          rejecting?.source === "user-role"
            ? `Reject ${ROLE_LABELS[rejecting.role]} for ${rejecting.userName}?`
            : rejecting?.source === "listing"
              ? `Reject "${rejecting.row.title}"?`
              : ""
        }
        description={
          rejecting?.source === "user-role"
            ? "Their document review is denied and the role returns to Role Added, unverified."
            : "It will no longer be visible to the public."
        }
        confirmLabel="Reject"
        busy={action.busy}
        error={action.error}
        onCancel={() => {
          setRejecting(null);
          action.reset();
        }}
        onConfirm={async () => {
          if (!rejecting) return;
          const target = rejecting;
          const done = await action.run(() =>
            target.source === "user-role" ? rejectUserRole(target.userId, target.role) : rejectListing(target.row.id),
          );
          if (done) setRejecting(null);
        }}
      />
    </div>
  );
}
