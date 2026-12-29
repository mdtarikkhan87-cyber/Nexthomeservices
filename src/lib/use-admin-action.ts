"use client";

import { useCallback, useRef, useState } from "react";
import { describeAdminActionError } from "./admin-action-error";

// Runs one admin action (a PATCH behind a confirmation dialog) and reports how it went, so the
// dialog can stay open with a message instead of closing over a failure.
//
//   const action = useAdminAction();
//   onConfirm={async () => { if (await action.run(() => verifyUserRole(id, role))) setVerifying(null); }}
//   busy={action.busy} error={action.error}
//
// run() never throws. It resolves true on success and false on failure (or if an action is already
// running: a second click while busy is ignored, not sent twice).
export function useAdminAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false);

  const run = useCallback(async (fn: () => Promise<unknown>): Promise<boolean> => {
    if (running.current) return false;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      await fn();
      return true;
    } catch (err) {
      setError(describeAdminActionError(err));
      return false;
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, []);

  /** Forget the last error (call when a dialog is cancelled, so it doesn't show again next time). */
  const reset = useCallback(() => setError(null), []);

  return { busy, error, run, reset };
}
