"use client";

import { useCallback, useEffect, useState } from "react";
import type { AdminLoad } from "./admin-client";
import { BillingItemByTab, BillingPage, BillingQuery, BillingTab, fetchBillingPage } from "./admin-billing-client";

// Loads ONE page of one billing list and keeps it in step with the query (page, search, filters).
// Its answer fits AdminLoadGate (components/admin/AdminLoadError.tsx):
//
//   a new query, not answered yet     -> loadState "loading", hasLoaded false  (the Loader)
//   the first answer for it failed    -> loadState "error",   hasLoaded false  (the whole-section error + Retry)
//   a refresh of what is shown failed -> loadState "error",   hasLoaded true   (the banner, old rows underneath)
//
// `lastPage` is the newest answer for ANY query: it only feeds the pager's totals while the next page loads, so
// the pager stays on screen (and keeps keyboard focus) instead of disappearing.
//
// Passing a null query means "nothing to ask" (the filters are inconsistent): nothing is requested.
//
// No AbortSignal is passed to the request on purpose: that would switch off authedRequest's 30-second timeout.
// A slow answer for an OLD query is simply ignored instead.

export interface AdminBillingList<T> extends AdminLoad {
  /** The rows for the CURRENT query, or null until they have loaded. */
  page: BillingPage<T> | null;
  lastPage: BillingPage<T> | null;
  /** Ask again quietly: what is on screen stays, and a failure shows as the banner. */
  refresh: () => void;
}

export function useAdminBillingList<K extends BillingTab>(tab: K, query: BillingQuery | null): AdminBillingList<BillingItemByTab[K]> {
  type Item = BillingItemByTab[K];
  // The query as text, so the effect depends on its content and not on a new object each render.
  const key = query ? JSON.stringify(query) : null;

  const [answer, setAnswer] = useState<{ key: string; page: BillingPage<Item> } | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (key === null) return;
    let cancelled = false;
    Promise.resolve().then(async () => {
      try {
        const page = await fetchBillingPage(tab, JSON.parse(key) as BillingQuery);
        if (cancelled) return;
        setAnswer({ key, page: page as BillingPage<Item> });
        setFailedKey((k) => (k === key ? null : k));
      } catch {
        if (!cancelled) setFailedKey(key);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [tab, key, attempt]);

  const current = answer !== null && answer.key === key ? answer.page : null;
  const loadState = failedKey !== null && failedKey === key ? "error" : current ? "ready" : "loading";

  const reload = useCallback(() => {
    setFailedKey(null);
    setAttempt((n) => n + 1);
  }, []);
  const refresh = useCallback(() => setAttempt((n) => n + 1), []);

  return { page: current, lastPage: answer?.page ?? null, loadState, hasLoaded: current !== null, reload, refresh };
}
