"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  BillingQuery,
  BillingTab,
  MAX_SEARCH_LENGTH,
  billingQueryToSearch,
  parseBillingQuery,
} from "./admin-billing-client";

// A billing tab's page, search and filters live in the URL (?tab=refunds&status=failed&q=ada&page=2), so a view can
// be bookmarked, shared and survives a reload. The URL is the source of truth: the query is READ from it on every
// render, and changes are WRITTEN to it with history.replaceState (not router.replace: see the long comment in
// PropertyBrowser.tsx, a real navigation per keystroke re-suspends the page). Next.js feeds replaceState changes
// back into useSearchParams, so the screen follows. No history entry per filter tweak: Back still means "the
// previous page" (switching TABS is a real link, so that one does get an entry).

export const SEARCH_DEBOUNCE_MS = 350;

export interface BillingUrlChange {
  /** Merged over the current filters; an empty string removes a filter. Resets the page to 1. */
  filters?: Record<string, string>;
  /** Replaces the search. Resets the page to 1. */
  q?: string;
  page?: number;
}

export function useBillingUrlState(tab: BillingTab) {
  const searchParams = useSearchParams();
  const query = useMemo(() => parseBillingQuery(tab, searchParams), [tab, searchParams]);

  const update = useCallback(
    (change: BillingUrlChange) => {
      // Built from the address bar as it is NOW, so two quick changes can't overwrite each other.
      const current = parseBillingQuery(tab, new URLSearchParams(window.location.search));
      const filters = { ...current.filters };
      for (const [key, value] of Object.entries(change.filters ?? {})) {
        if (value) filters[key] = value;
        else delete filters[key];
      }
      const next: BillingQuery = {
        q: change.q ?? current.q,
        filters,
        page: change.page ?? (change.filters || change.q !== undefined ? 1 : current.page),
      };
      const url = `${window.location.pathname}?${billingQueryToSearch(tab, next)}`;
      if (url !== `${window.location.pathname}${window.location.search}`) window.history.replaceState(null, "", url);
    },
    [tab],
  );

  // ---- The search box ----
  // What is typed lives here; the URL (and so the request) follows after a short pause.
  const [draft, setDraft] = useState(query.q);

  // If the URL's search changes from OUTSIDE (Back, a pasted link), the box follows. It does not when the change
  // is only our own debounced write of what is already typed (that would eat a trailing space mid-typing).
  const [seenQ, setSeenQ] = useState(query.q);
  if (query.q !== seenQ) {
    setSeenQ(query.q);
    if (query.q !== draft.trim().slice(0, MAX_SEARCH_LENGTH)) setDraft(query.q);
  }

  useEffect(() => {
    const wanted = draft.trim().slice(0, MAX_SEARCH_LENGTH);
    if (wanted === query.q) return;
    const timer = setTimeout(() => update({ q: wanted }), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [draft, query.q, update]);

  /** Apply the typed search now (Enter) instead of waiting for the pause. */
  const flushSearch = useCallback(() => update({ q: draft.trim().slice(0, MAX_SEARCH_LENGTH) }), [draft, update]);

  return { query, update, draft, setDraft, flushSearch };
}
