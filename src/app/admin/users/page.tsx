"use client";

import { useState } from "react";
import { AdminLoadGate } from "@/components/admin/AdminLoadError";
import { DocumentReviewDialog } from "@/components/admin/DocumentReviewDialog";
import { Button } from "@/components/ui/Button";
import { ConfirmationDialog } from "@/components/ui/ConfirmationDialog";
import { EmptyState } from "@/components/ui/EmptyState";
import { StatusBadge, StatusKind } from "@/components/ui/StatusBadge";
import { useAdminUsers } from "@/lib/admin-client";
import { useAdminAction } from "@/lib/use-admin-action";
import { ROLE_LABELS } from "@/lib/roles";
import { RoleName, RoleState } from "@/lib/types";

const ROLE_STATE_BADGE: Record<RoleState, { kind: StatusKind; label: string }> = {
  "role-verified": { kind: "verified", label: "Verified" },
  "pending-admin-document-review": { kind: "pending", label: "Pending Document Review" },
  "role-added": { kind: "pending", label: "Role Added" },
};

const SUBSCRIPTION_BADGE: Record<"inactive" | "pending-confirmation" | "active", { kind: StatusKind; label: string }> = {
  active: { kind: "verified", label: "Subscribed" },
  "pending-confirmation": { kind: "pending", label: "Payment Pending" },
  inactive: { kind: "rejected", label: "Not Subscribed" },
};

type ReviewTarget = { userId: string; userName: string; role: RoleName; mode: "actionable" | "previous" | "verified" };

export default function AdminUsersPage() {
  const { users, loadState, hasLoaded, reload, verifyUserRole, rejectUserRole, activateSubscription, deactivateSubscription } =
    useAdminUsers();
  // Only one confirmation dialog is open at a time, so one action state serves all three.
  const action = useAdminAction();
  const [rejecting, setRejecting] = useState<{ userId: string; userName: string; role: RoleName } | null>(null);
  const [verifying, setVerifying] = useState<{ userId: string; userName: string; role: RoleName } | null>(null);
  const [reviewing, setReviewing] = useState<ReviewTarget | null>(null);
  const [subscriptionAction, setSubscriptionAction] = useState<{
    userId: string;
    userName: string;
    activate: boolean;
  } | null>(null);

  return (
    <div>
      <h1 className="text-2xl font-bold tracking-tight text-[var(--color-text-primary)]">Users</h1>
      <p className="mt-1.5 text-[var(--color-text-secondary)]">
        Every account and the roles it holds. Verifying clears document review; rejecting sends it back to
        Role Added.
      </p>

      <AdminLoadGate load={{ loadState, hasLoaded, reload }} what="users" className="mt-6">
        {users.length === 0 ? (
          <EmptyState className="mt-6" title="No users yet" />
        ) : (
          // One card per row on laptops. From 1440px, as many columns as fit with
          // each card at least 30rem wide (2 across on a full-HD monitor); at 1440
          // only one fits, so nothing changes there.
          <ul className="mt-6 flex flex-col gap-3 min-[1440px]:grid min-[1440px]:grid-cols-[repeat(auto-fill,minmax(30rem,1fr))] min-[1440px]:items-start">
            {users.map((user) => (
              <li
                key={user.id}
                className="rounded-[var(--radius-card)] border border-[var(--color-border-hairline)] bg-[var(--color-surface-raised)] p-5 shadow-[var(--elevation-xs)]"
              >
                <p className="font-bold text-[var(--color-text-primary)]">{user.name}</p>
                {user.accountType === "company" && (
                  <p className="u-ui mt-0.5 text-sm text-[var(--color-text-secondary)]">
                    Company: <span className="font-bold text-[var(--color-text-primary)]">{user.companyName ?? "name not given"}</span>
                  </p>
                )}
                <ul className="mt-3 flex flex-col gap-2.5">
                  {user.roles.map((row) => {
                    const badge = ROLE_STATE_BADGE[row.state];
                    return (
                      <li
                        key={row.role}
                        className="flex flex-wrap items-center gap-3 rounded-[var(--radius-control)] border border-[var(--color-border-hairline)] px-3.5 py-2.5"
                      >
                        <StatusBadge kind={badge.kind} label={badge.label} dense />
                        <p className="min-w-0 flex-1 font-bold text-[var(--color-text-primary)]">
                          {ROLE_LABELS[row.role]}
                        </p>
                        {row.state === "pending-admin-document-review" ? (
                          // Document-gated: the only path to Verify/Reject is
                          // through the review dialog, so an admin can't act
                          // without the actual document in front of them.
                          <Button
                            variant="secondary"
                            size="dense"
                            onClick={() =>
                              setReviewing({ userId: user.id, userName: user.name, role: row.role, mode: "actionable" })
                            }
                          >
                            Review document
                          </Button>
                        ) : row.state === "role-verified" ? (
                          // View-only: the backend's reject route has no state
                          // restriction, but this UI deliberately doesn't offer
                          // Reject on an already-verified role from here.
                          row.hasDocument ? (
                            <Button
                              variant="secondary"
                              size="dense"
                              onClick={() =>
                                setReviewing({ userId: user.id, userName: user.name, role: row.role, mode: "verified" })
                              }
                            >
                              Review document
                            </Button>
                          ) : (
                            <p className="text-sm text-[var(--color-text-secondary)]">No document on file</p>
                          )
                        ) : // role-added: no standalone Verify any more. A document here, if
                        // any, is a PRIOR (already-rejected) submission — view-only, and
                        // deliberately relabeled inside the dialog so it isn't mistaken
                        // for a new pending one.
                        row.hasDocument ? (
                          <Button
                            variant="secondary"
                            size="dense"
                            onClick={() =>
                              setReviewing({ userId: user.id, userName: user.name, role: row.role, mode: "previous" })
                            }
                          >
                            Review document
                          </Button>
                        ) : (
                          <p className="text-sm text-[var(--color-text-secondary)]">Waiting for document</p>
                        )}
                        {/* Manual activation by an admin (a comp), separate from Paystack payments: it sets the
                            landlord role's subscription state with no payment behind it, so the activation
                            itself does not show under Billing. Landlord-only, matching the backend's scoping
                            of subscriptionState. */}
                        {row.role === "landlord" && (
                          <>
                            <StatusBadge
                              kind={SUBSCRIPTION_BADGE[row.subscriptionState ?? "inactive"].kind}
                              label={SUBSCRIPTION_BADGE[row.subscriptionState ?? "inactive"].label}
                              dense
                            />
                            {row.subscriptionState === "active" ? (
                              <Button
                                variant="destructive"
                                size="dense"
                                onClick={() => setSubscriptionAction({ userId: user.id, userName: user.name, activate: false })}
                              >
                                Deactivate Subscription
                              </Button>
                            ) : (
                              <Button
                                variant="secondary"
                                size="dense"
                                onClick={() => setSubscriptionAction({ userId: user.id, userName: user.name, activate: true })}
                              >
                                Activate Subscription
                              </Button>
                            )}
                          </>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </AdminLoadGate>

      {reviewing && (
        <DocumentReviewDialog
          open={reviewing !== null}
          userId={reviewing.userId}
          userName={reviewing.userName}
          role={reviewing.role}
          roleLabel={ROLE_LABELS[reviewing.role]}
          onClose={() => setReviewing(null)}
          mode={
            reviewing.mode === "actionable"
              ? {
                  kind: "actionable",
                  onVerify: () => {
                    setVerifying(reviewing);
                    setReviewing(null);
                  },
                  onReject: () => {
                    setRejecting(reviewing);
                    setReviewing(null);
                  },
                }
              : { kind: "view-only", variant: reviewing.mode }
          }
        />
      )}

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
        open={rejecting !== null}
        title={rejecting ? `Reject ${ROLE_LABELS[rejecting.role]} for ${rejecting.userName}?` : ""}
        description="Their document review is denied and the role returns to Role Added, unverified."
        confirmLabel="Reject"
        busy={action.busy}
        error={action.error}
        onCancel={() => {
          setRejecting(null);
          action.reset();
        }}
        onConfirm={async () => {
          if (rejecting && (await action.run(() => rejectUserRole(rejecting.userId, rejecting.role)))) setRejecting(null);
        }}
      />

      <ConfirmationDialog
        open={subscriptionAction !== null}
        title={
          subscriptionAction
            ? `${subscriptionAction.activate ? "Activate" : "Deactivate"} subscription for ${subscriptionAction.userName}?`
            : ""
        }
        description={
          subscriptionAction?.activate
            ? "Manually marks their landlord subscription active — a stand-in until real payment processing exists. They'll be able to publish listings."
            : "Marks their landlord subscription inactive. Existing live listings are not affected, but they won't be able to publish new ones."
        }
        confirmLabel={subscriptionAction?.activate ? "Activate" : "Deactivate"}
        destructive={!subscriptionAction?.activate}
        busy={action.busy}
        error={action.error}
        onCancel={() => {
          setSubscriptionAction(null);
          action.reset();
        }}
        onConfirm={async () => {
          if (!subscriptionAction) return;
          const { userId, activate } = subscriptionAction;
          if (await action.run(() => (activate ? activateSubscription(userId) : deactivateSubscription(userId)))) setSubscriptionAction(null);
        }}
      />
    </div>
  );
}
