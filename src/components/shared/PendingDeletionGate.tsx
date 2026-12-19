"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Overlay } from "@/components/ui/Overlay";
import { useAuth } from "@/lib/auth-context";
import { useBodyScrollLock } from "@/lib/use-body-scroll-lock";
import { formatDeletionDate, isGracePeriodOver } from "@/lib/account-deletion";

// The ONE screen an account sees while it is scheduled for deletion.
//
// The API refuses every request from such an account except "who am I", cancel,
// refresh and log out (nexthome-api middleware/restrict-pending-deletion.js), and
// the auth provider turns any refused request into `user.deletionScheduledFor`
// (see setPendingDeletionHandler). So whichever page the person is on, and whatever
// it was trying to load, they land here instead of on an error or a broken page.
//
// It cannot be dismissed (the Escape/outside-click handlers do nothing): the only
// ways out are cancelling the deletion or logging out.
//
// After cancelling it stays one step longer to say the one thing that is easy to
// miss: the account is back but its listings, services and ads are still hidden.
// Stable identity on purpose: Overlay re-runs its focus handling whenever onDismiss changes.
const noop = () => {};

export function PendingDeletionGate() {
  const { user, cancelAccountDeletion, logout } = useAuth();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restored, setRestored] = useState(false);

  const scheduledFor = user?.deletionScheduledFor;
  const open = Boolean(scheduledFor) || restored;
  useBodyScrollLock(open);
  if (!open) return null;

  if (!scheduledFor) {
    return (
      <Overlay key="restored" onDismiss={noop} labelledBy="deletion-gate-title" role="alertdialog" maxWidth="max-w-md">
        <h2 id="deletion-gate-title" className="text-lg font-bold text-[var(--color-text-primary)]">
          Your account is back
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-[var(--color-text-secondary)]">
          Deletion is cancelled and you can use NextHome as before. Your listings, services and ads are still hidden: publish each one
          again from your dashboard when you&rsquo;re ready.
        </p>
        <div className="mt-6 flex justify-end">
          <Button size="dense" onClick={() => setRestored(false)}>
            Continue
          </Button>
        </div>
      </Overlay>
    );
  }

  const date = formatDeletionDate(scheduledFor);
  const graceOver = isGracePeriodOver(scheduledFor);

  const cancel = async () => {
    setError(null);
    setBusy(true);
    try {
      await cancelAccountDeletion();
      setRestored(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't cancel the deletion. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const logOut = () => {
    logout();
    router.replace("/");
  };

  return (
    <Overlay key="pending" onDismiss={noop} labelledBy="deletion-gate-title" role="alertdialog" maxWidth="max-w-md">
      <h2 id="deletion-gate-title" className="text-lg font-bold text-[var(--color-text-primary)]">
        Your account is scheduled for deletion
      </h2>
      {graceOver ? (
        <p className="mt-2 text-sm leading-relaxed text-[var(--color-text-secondary)]">
          The cancellation period ended on {date}, so this account can no longer be restored. It will be permanently deleted shortly.
        </p>
      ) : (
        <>
          <p className="mt-2 text-sm leading-relaxed text-[var(--color-text-secondary)]">
            It will be permanently deleted on <strong className="text-[var(--color-text-primary)]">{date}</strong>. Until then your listings,
            services and ads are hidden and you can&rsquo;t use NextHome.
          </p>
          <p className="mt-2 text-sm leading-relaxed text-[var(--color-text-secondary)]">
            Cancel the deletion to keep your account. Your listings, services and ads stay hidden until you publish each one again.
          </p>
        </>
      )}
      {error && (
        <p role="alert" className="mt-3 text-sm font-bold text-red-600">
          {error}
        </p>
      )}
      <div className="mt-6 flex flex-wrap justify-end gap-3">
        <Button variant="secondary" size="dense" onClick={logOut}>
          Log out
        </Button>
        {!graceOver && (
          <Button size="dense" loading={busy} onClick={cancel}>
            Cancel deletion
          </Button>
        )}
      </div>
    </Overlay>
  );
}
