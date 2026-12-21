"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import { AnimatePresence } from "motion/react";
import { Button } from "@/components/ui/Button";
import { Label, PasswordInput } from "@/components/ui/Input";
import { Overlay } from "@/components/ui/Overlay";
import { useAuth } from "@/lib/auth-context";
import { useBodyScrollLock } from "@/lib/use-body-scroll-lock";
import { ACCOUNT_DELETION_GRACE_DAYS } from "@/lib/account-deletion";

// "Delete account" on the Account page. A soft delete with a grace period: nothing
// is removed when this is confirmed. The warning below says exactly what happens,
// and the password is re-entered (and re-checked by the API) so that a borrowed
// phone or a leaked session alone cannot start it.
export function DeleteAccountSection() {
  const { user, deleteAccount } = useAuth();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useBodyScrollLock(open);

  const close = useCallback(() => {
    if (busy) return;
    setOpen(false);
    setPassword("");
    setError(null);
  }, [busy]);

  // Admin accounts are provisioned by hand and are never removed through this flow
  // (the API refuses it too).
  if (!user || user.isAdmin) return null;

  const confirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password || busy) return;
    setError(null);
    setBusy(true);
    try {
      const scheduledFor = await deleteAccount(password);
      // Signed out now. The login page explains what happened and how to cancel.
      router.replace(`/login?deletion=${encodeURIComponent(scheduledFor)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't delete your account. Try again.");
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="delete-account-heading" className="mt-10 border-t border-[var(--color-border-hairline)] pt-6">
      <h2 id="delete-account-heading" className="text-base font-bold text-[var(--color-text-primary)]">
        Delete account
      </h2>
      <p className="mt-1.5 max-w-prose text-sm text-[var(--color-text-secondary)]">
        Permanently delete your NextHome account. You have {ACCOUNT_DELETION_GRACE_DAYS} days to change your mind.
      </p>
      <Button variant="destructive" size="dense" className="mt-3" onClick={() => setOpen(true)}>
        Delete account
      </Button>

      <AnimatePresence>
        {open && (
          <Overlay onDismiss={close} labelledBy="delete-account-title" role="alertdialog" maxWidth="max-w-md" align="bottom-on-mobile">
            <form onSubmit={confirm} className="-m-6 flex max-h-[90dvh] flex-col">
              <div className="min-h-0 flex-1 overflow-y-auto p-6">
                <h3 id="delete-account-title" className="text-lg font-bold text-[var(--color-text-primary)]">
                  Delete your account?
                </h3>
                <p className="mt-2 text-sm text-[var(--color-text-secondary)]">You&rsquo;ll be signed out straight away. Here&rsquo;s what happens:</p>
                <ul className="mt-3 flex list-disc flex-col gap-2 pl-5 text-sm leading-relaxed text-[var(--color-text-secondary)]">
                  <li>Your listings, services and ads are hidden from everyone immediately.</li>
                  <li>
                    You have <strong className="text-[var(--color-text-primary)]">{ACCOUNT_DELETION_GRACE_DAYS} days</strong> to change your mind. Log in
                    any time before then and choose <em>Cancel deletion</em>. Your account comes back, but your listings, services and ads stay hidden
                    until you publish each one again.
                  </li>
                  <li>
                    After {ACCOUNT_DELETION_GRACE_DAYS} days your account is <strong className="text-[var(--color-text-primary)]">permanently deleted</strong>
                    : your profile details, listings, services, ads, saved homes and the photos and documents you uploaded are removed and can&rsquo;t
                    be recovered.
                  </li>
                  <li>
                    Messages and reviews you wrote stay where other people can still read them, shown as &ldquo;Deleted user&rdquo;. Payment records are
                    kept for our accounts.
                  </li>
                </ul>

                <div className="mt-5">
                  <Label htmlFor="delete-account-password">Enter your password to confirm</Label>
                  <PasswordInput
                    id="delete-account-password"
                    autoComplete="current-password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    aria-invalid={error ? true : undefined}
                    aria-describedby={error ? "delete-account-error" : undefined}
                  />
                  {error && (
                    <p id="delete-account-error" role="alert" className="mt-2 text-sm font-bold text-red-600">
                      {error}
                    </p>
                  )}
                </div>
              </div>

              <div className="flex justify-end gap-3 border-t border-[var(--color-border-hairline)] px-6 py-4">
                <Button type="button" variant="secondary" size="dense" onClick={close} disabled={busy}>
                  Keep my account
                </Button>
                <Button type="submit" variant="destructive" size="dense" loading={busy} disabled={!password}>
                  Delete my account
                </Button>
              </div>
            </form>
          </Overlay>
        )}
      </AnimatePresence>
    </section>
  );
}
