"use client";

import { ReactNode, useEffect } from "react";
import { AdminLoadGate } from "@/components/admin/AdminLoadError";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { BillingItemByTab, BillingTab, billingFilterProblem } from "@/lib/admin-billing-client";
import { useAdminBillingList } from "@/lib/use-admin-billing-list";
import { useBillingUrlState } from "@/lib/use-billing-url-state";
import { BillingFilterBar } from "./BillingFilterBar";
import { BillingPager } from "./BillingPager";

export interface BillingTabControls {
  /** Ask the server again quietly (what is on screen stays; a failure shows as the "Couldn't refresh" banner). */
  refresh: () => void;
}

// Everything the three lists have in common: the URL state, the search and filters, the loading / error /
// empty states, the pager and the Refresh button. Each tab only says how its rows look.
//
//   Loader            the first load of this page / search / filter
//   error + Retry     that load failed (never shown as an empty list)
//   banner + rows     a refresh failed but older rows are still on screen
//   empty             "No payments yet", or "No payments match these filters" with Clear filters
export function BillingTabShell<K extends BillingTab>({
  tab,
  what,
  noun,
  intro,
  renderAbove,
  renderItems,
  renderDialogs,
}: {
  tab: K;
  /** Plural, for messages: "payments". */
  what: string;
  /** Singular, for the count: "payment". */
  noun: string;
  intro?: ReactNode;
  /** Between the filters and the list (the refund notice). */
  renderAbove?: (controls: BillingTabControls) => ReactNode;
  renderItems: (items: BillingItemByTab[K][], controls: BillingTabControls) => ReactNode;
  renderDialogs?: (controls: BillingTabControls) => ReactNode;
}) {
  const { query, update, draft, setDraft, flushSearch } = useBillingUrlState(tab);
  const problem = billingFilterProblem(tab, query);
  const list = useAdminBillingList(tab, problem ? null : query);
  const controls: BillingTabControls = { refresh: list.refresh };

  const canClear = Object.keys(query.filters).length > 0 || query.q !== "" || draft.trim() !== "";
  const clear = () => {
    setDraft("");
    update({ filters: Object.fromEntries(Object.keys(query.filters).map((k) => [k, ""])), q: "" });
  };

  // A page that no longer exists (the list shrank, or a hand-edited link) goes to the last one that does.
  const answered = list.page;
  useEffect(() => {
    if (answered && answered.items.length === 0 && answered.total > 0 && query.page > answered.totalPages) {
      update({ page: answered.totalPages });
    }
  }, [answered, query.page, update]);

  const totals = list.page ?? list.lastPage;

  return (
    <div>
      {intro}
      <BillingFilterBar
        tab={tab}
        filters={query.filters}
        search={draft}
        onSearch={setDraft}
        onSearchSubmit={flushSearch}
        onFilter={(key, value) => update({ filters: { [key]: value } })}
        onClear={clear}
        canClear={canClear}
        onRefresh={list.refresh}
        problem={problem}
      />

      {renderAbove?.(controls)}

      {problem ? (
        <EmptyState className="mt-4" title={`Fix the dates to see ${what}`} description={problem} />
      ) : (
        <AdminLoadGate load={list} what={what} className="mt-4">
          {list.page && list.page.items.length === 0 ? (
            canClear ? (
              <EmptyState
                className="mt-4"
                title={`No ${what} match these filters`}
                description="Try a different search, or clear the filters."
                action={
                  <Button variant="secondary" size="dense" onClick={clear}>
                    Clear filters
                  </Button>
                }
              />
            ) : (
              <EmptyState className="mt-4" title={`No ${what} yet`} />
            )
          ) : (
            list.page && renderItems(list.page.items, controls)
          )}
        </AdminLoadGate>
      )}

      {!problem && totals && (
        <BillingPager
          page={query.page}
          totalPages={totals.totalPages}
          total={totals.total}
          noun={noun}
          busy={!list.hasLoaded}
          onPage={(page) => update({ page })}
        />
      )}

      {renderDialogs?.(controls)}
    </div>
  );
}
