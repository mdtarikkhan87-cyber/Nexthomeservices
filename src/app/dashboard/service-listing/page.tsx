"use client";

import { useEffect, useState } from "react";
import { useNotifications } from "@/lib/notification-context";
import { useLiveEvent, type ServiceUpdatedEvent } from "@/lib/live-events";
import { StatusBadge, StatusKind } from "@/components/ui/StatusBadge";
import { StatusBanner } from "@/components/ui/StatusBanner";
import { Button } from "@/components/ui/Button";
import { Input, Label, Select, Textarea } from "@/components/ui/Input";
import { IconCheck } from "@/components/ui/icons";
import { useAuth } from "@/lib/auth-context";
import { NIGERIAN_STATES, lgasForState } from "@/lib/nigeria-locations";
import { ServiceListing } from "@/lib/types";
import {
  apiCreateServiceListing,
  apiFetchMyServiceListings,
  apiFetchServiceCategories,
  apiSetServicePublished,
  apiUpdateServiceListing,
} from "@/lib/services-client";

const STATUS_TO_BADGE_KIND: Record<ServiceListing["status"], StatusKind> = {
  "pending-review": "pending",
  live: "live",
  rejected: "rejected",
};

export default function ServiceListingPage() {
  const { roles } = useAuth();
  const providerRole = roles.find((r) => r.role === "service-provider");

  // The provider's one listing, once loaded — this page manages a single
  // listing per provider (a UI choice; the backend itself allows more).
  // Null while loading or if none exists yet.
  const [existing, setExisting] = useState<ServiceListing | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Owner-controlled visibility: a hidden service (for instance after the account's
  // deletion was cancelled) stays hidden until the owner publishes it again.
  const [publishBusy, setPublishBusy] = useState(false);

  // Free text: whatever trade this provider offers. The server tidies it (spaces,
  // capitalisation) so "electrician" and "Electrician" are one category.
  const [category, setCategory] = useState("");
  // Categories already in the directory, offered as suggestions while typing
  // (a datalist: suggestions only, never a restriction), so a provider who
  // offers what others already list tends to pick the same spelling.
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [description, setDescription] = useState("");
  // COVERAGE AREA, not an address: the state this provider works in, plus
  // every LGA inside it they will travel to. Customers filter the directory
  // by LGA, so each ticked box is a search this provider can be found in.
  const [state, setState] = useState("");
  const [lgas, setLgas] = useState<string[]>([]);
  // "The whole state" is a real answer, and its own control rather than
  // making someone tick forty-four boxes to say it. It maps to an empty
  // `lgas` list — see ServiceListing.lgas.
  const [statewide, setStatewide] = useState(false);
  const { notify } = useNotifications();

  // Live updates: an admin approving/rejecting this listing (or it changing in
  // another tab). Only the review STATUS is patched — never the form fields,
  // which may hold what the provider is in the middle of typing.
  useLiveEvent<ServiceUpdatedEvent>("service:updated", (e) => {
    setExisting((prev) => {
      if (!prev || prev.id !== e.id) return prev;
      if (e.removed) return null;
      return {
        ...prev,
        ...(e.status && { status: ({ pending_review: "pending-review", live: "live", rejected: "rejected" } as const)[e.status] }),
        ...(e.isPublished !== undefined && { isPublished: e.isPublished }),
        ...(e.verified !== undefined && { verified: e.verified }),
      };
    });
  });

  useEffect(() => {
    let cancelled = false;
    apiFetchServiceCategories()
      .then((list) => {
        if (!cancelled) setSuggestions(list);
      })
      .catch(() => {});
    apiFetchMyServiceListings()
      .then((listings) => {
        if (cancelled) return;
        const mine = listings[0] ?? null;
        setExisting(mine);
        if (mine) {
          setCategory(mine.category);
          setDescription(mine.description);
          setState(mine.state);
          setLgas(mine.lgas);
          setStatewide(mine.lgas.length === 0);
        }
      })
      .catch(() => {
        if (!cancelled) setError("Couldn't load your service listing. Try refreshing the page.");
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const publishAgain = async () => {
    if (!existing) return;
    setError(null);
    setPublishBusy(true);
    try {
      const saved = await apiSetServicePublished(existing.id, true);
      setExisting((prev) => (prev ? { ...prev, isPublished: saved.isPublished } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't publish your service listing. Please try again.");
    } finally {
      setPublishBusy(false);
    }
  };

  const available = lgasForState(state);
  const coverageInvalid = !!state && !statewide && lgas.length === 0;

  const toggleLga = (lga: string) =>
    setLgas((prev) => (prev.includes(lga) ? prev.filter((l) => l !== lga) : [...prev, lga]));

  // PRODUCT_DECISIONS.md §6: submission requires the role itself to be
  // verified, distinct from account-level authentication.
  if (providerRole?.state === "pending-admin-document-review") {
    return (
      <div className="max-w-xl">
        <h1 className="mb-4 text-2xl font-bold tracking-tight text-[var(--color-text-primary)]">My Service Listing</h1>
        <StatusBanner
          kind="blocked"
          title="Your service provider account is still pending document review"
          description="You'll be able to create your listing once our team approves your documents."
        />
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="max-w-xl">
        <h1 className="mb-4 text-2xl font-bold tracking-tight text-[var(--color-text-primary)]">My Service Listing</h1>
        <p className="text-sm text-[var(--color-text-secondary)]">Loading…</p>
      </div>
    );
  }

  return (
    <div className="max-w-xl">
      <div className="mb-5 flex items-center gap-3">
        <h1 className="text-2xl font-bold tracking-tight text-[var(--color-text-primary)]">My Service Listing</h1>
        {existing && <StatusBadge kind={STATUS_TO_BADGE_KIND[existing.status]} />}
        {existing && existing.isPublished === false && <StatusBadge kind="unavailable" label="Unpublished" />}
      </div>

      {existing && existing.isPublished === false && (
        <StatusBanner
          kind="blocked"
          className="mb-5"
          title="Your service listing is hidden"
          description="It isn't shown in the directory or search, and its link doesn't open for anyone else. Publish it again whenever you're ready; it doesn't need a new review."
          action={
            <Button size="dense" loading={publishBusy} onClick={publishAgain}>
              Publish again
            </Button>
          }
        />
      )}

      {error && (
        <p className="mb-4 text-sm font-medium text-[var(--color-status-rejected)]" role="alert">
          {error}
        </p>
      )}

      <form
        className="flex flex-col gap-4"
        onSubmit={async (e) => {
          e.preventDefault();
          // Submitting with a state but no areas would publish a listing that
          // matches no LGA search at all — worse than useless, because the
          // provider would believe they were listed.
          if (coverageInvalid) return; // the message under the fieldset says why
          setError(null);
          setIsSaving(true);
          const payload = {
            category,
            description,
            state,
            lgas: statewide ? [] : lgas,
          };
          try {
            const saved = existing
              ? await apiUpdateServiceListing(existing.id, payload)
              : await apiCreateServiceListing(payload);
            setExisting(saved);
            setCategory(saved.category); // show it as the server stored it (tidied)
            notify({
              role: "service-provider",
              kind: "content-status",
              title: existing ? "Service listing updated" : "Service listing submitted",
              body: "Our team is reviewing your service listing before it appears in the directory.",
              href: "/dashboard/service-listing",
              status: "pending",
            });
          } catch {
            setError("Couldn't save your service listing. Please try again.");
          } finally {
            setIsSaving(false);
          }
        }}
      >
        <div>
          <Label htmlFor="category">Category</Label>
          <Input
            id="category"
            required
            minLength={2}
            maxLength={40}
            list="category-suggestions"
            autoComplete="off"
            placeholder="e.g. Electrician, Swimming coach"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            hint="The trade or service you offer. Customers can find you under this name."
          />
          <datalist id="category-suggestions">
            {suggestions.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
        </div>

        <div>
          <Label htmlFor="svc-state">State you work in</Label>
          <Select
            id="svc-state"
            required
            value={state}
            onChange={(e) => {
              // Coverage is expressed in the LGAs of one state, so changing
              // the state necessarily discards the areas picked under the old
              // one — they do not exist here.
              setState(e.target.value);
              setLgas([]);
              setStatewide(false);
            }}
          >
            <option value="">Select a state</option>
            {NIGERIAN_STATES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </Select>
        </div>

        <fieldset disabled={!state} className="disabled:opacity-60">
          <legend className="mb-1.5 block text-sm font-bold text-[var(--color-text-primary)]">
            Areas you cover
          </legend>
          <p className="u-ui mb-3 text-[13px] text-[var(--color-text-secondary)]">
            {state
              ? "Tick every LGA you will travel to. Customers filter the directory by LGA, so each one you tick is a search you appear in."
              : "Choose a state first."}
          </p>

          <label className="flex cursor-pointer items-center gap-2.5 rounded-[var(--radius-control)] border border-[var(--color-border-hairline)] bg-[var(--color-surface-dense)] px-4 py-3 text-sm">
            <input
              type="checkbox"
              checked={statewide}
              onChange={(e) => {
                setStatewide(e.target.checked);
                if (e.target.checked) setLgas([]);
              }}
              className="sr-only"
            />
            <span
              aria-hidden
              className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors duration-[var(--motion-duration-short)] ${
                statewide
                  ? "border-[var(--color-brand-primary)] bg-[var(--color-brand-primary)] text-white"
                  : "border-[var(--color-border-default)] bg-[var(--color-surface-raised)]"
              }`}
            >
              {statewide && <IconCheck className="h-2.5 w-2.5" />}
            </span>
            <span className="u-ui font-semibold text-[var(--color-text-primary)]">
              I cover the whole state{state ? ` (${available.length} LGAs)` : ""}
            </span>
          </label>

          {/* The LGA list is hidden entirely while "whole state" is ticked:
              leaving forty inert checkboxes on screen would suggest the
              choice still matters when it no longer does. */}
          {!statewide && state && (
            <>
              <div className="mt-3 flex items-center justify-between gap-3">
                <p className="u-ui text-[13px] font-semibold text-[var(--color-text-primary)]">
                  {lgas.length} of {available.length} selected
                </p>
                {lgas.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setLgas([])}
                    className="u-ui text-[13px] font-bold text-[var(--color-brand-primary-text)] underline underline-offset-2"
                  >
                    Clear selection
                  </button>
                )}
              </div>

              <div className="mt-2 grid max-h-64 grid-cols-1 gap-1 overflow-y-auto rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[var(--color-surface-raised)] p-2 sm:grid-cols-2">
                {available.map((l) => {
                  const checked = lgas.includes(l);
                  return (
                    <label
                      key={l}
                      className="flex cursor-pointer items-center gap-2.5 rounded-[var(--radius-control)] px-2 py-1.5 text-[13px] text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-dense)]"
                    >
                      <input type="checkbox" checked={checked} onChange={() => toggleLga(l)} className="sr-only" />
                      <span
                        aria-hidden
                        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors duration-[var(--motion-duration-short)] ${
                          checked
                            ? "border-[var(--color-brand-primary)] bg-[var(--color-brand-primary)] text-white"
                            : "border-[var(--color-border-default)] bg-[var(--color-surface-raised)]"
                        }`}
                      >
                        {checked && <IconCheck className="h-2.5 w-2.5" />}
                      </span>
                      <span className="u-ui">{l}</span>
                    </label>
                  );
                })}
              </div>
            </>
          )}

          {coverageInvalid && (
            <p className="mt-2 text-sm font-medium text-[var(--color-status-rejected)]" role="alert">
              Pick at least one LGA, or tick &ldquo;I cover the whole state&rdquo;.
            </p>
          )}
        </fieldset>

        <div>
          <Label htmlFor="svc-desc">Description</Label>
          <Textarea
            id="svc-desc"
            required
            rows={4}
            maxLength={3000}
            placeholder="Describe your services and coverage area"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="svc-contact">Contact details</Label>
          {/* Not sent anywhere yet — the backend's ServiceListing has no
              contact field; customers reach a provider through Messaging
              instead. Kept in the UI pending a product decision on whether
              this should be stored, shown publicly, or dropped. */}
          <Input id="svc-contact" required placeholder="Phone number customers can reach you on" />
        </div>
        <Button type="submit" className="self-start" disabled={isSaving || coverageInvalid}>
          {isSaving ? "Saving…" : existing ? "Resubmit" : "Submit for review"}
        </Button>
      </form>
    </div>
  );
}
