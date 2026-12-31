"use client";

import { Button } from "@/components/ui/Button";
import { Input, Label, Select } from "@/components/ui/Input";
import { BILLING_FILTERS, BILLING_SEARCH, BillingTab, MAX_SEARCH_LENGTH } from "@/lib/admin-billing-client";

// Search, this tab's filters, Clear filters and Refresh. The values come from the URL (use-billing-url-state.ts),
// so this holds no state of its own except what the parent passes in.
export function BillingFilterBar({
  tab,
  filters,
  search,
  onSearch,
  onSearchSubmit,
  onFilter,
  onClear,
  canClear,
  onRefresh,
  problem,
}: {
  tab: BillingTab;
  filters: Record<string, string>;
  search: string;
  onSearch: (value: string) => void;
  /** Enter in the search box: apply it now instead of after the short pause. */
  onSearchSubmit: () => void;
  onFilter: (key: string, value: string) => void;
  onClear: () => void;
  canClear: boolean;
  onRefresh: () => void;
  /** Why the chosen filters can't be used (shown on the "To" date). */
  problem: string | null;
}) {
  const fields = BILLING_FILTERS[tab];
  const copy = BILLING_SEARCH[tab];
  const hasDates = fields.some((f) => f.type === "date");

  return (
    <div className="mt-4 rounded-[var(--radius-card)] border border-[var(--color-border-hairline)] bg-[var(--color-surface-raised)] p-4">
      <Label htmlFor={`billing-search-${tab}`}>{copy.label}</Label>
      <Input
        id={`billing-search-${tab}`}
        type="search"
        placeholder={copy.placeholder}
        autoComplete="off"
        maxLength={MAX_SEARCH_LENGTH}
        value={search}
        onChange={(e) => onSearch(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") onSearchSubmit();
        }}
      />

      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {fields.map((field) => {
          const id = `billing-${tab}-${field.key}`;
          return (
            <div key={field.key}>
              <Label htmlFor={id}>{field.label}</Label>
              {field.type === "select" ? (
                <Select id={id} value={filters[field.key] ?? ""} onChange={(e) => onFilter(field.key, e.target.value)}>
                  <option value="">{field.allLabel}</option>
                  {field.options.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </Select>
              ) : (
                <Input
                  id={id}
                  type="date"
                  value={filters[field.key] ?? ""}
                  onChange={(e) => onFilter(field.key, e.target.value)}
                  error={field.key === "to" && problem ? problem : undefined}
                />
              )}
            </div>
          );
        })}
      </div>
      {hasDates && <p className="mt-2 text-sm text-[var(--color-text-secondary)]">Dates are whole days in UTC (Nigerian time is one hour ahead).</p>}

      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button variant="secondary" size="dense" onClick={onRefresh}>
          Refresh
        </Button>
        {canClear && (
          <Button variant="text" size="dense" onClick={onClear}>
            Clear filters
          </Button>
        )}
      </div>
    </div>
  );
}
