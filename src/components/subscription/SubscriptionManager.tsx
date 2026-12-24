"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { ConfirmationDialog } from "@/components/ui/ConfirmationDialog";
import { Loader } from "@/components/ui/Loader";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { StatusBanner } from "@/components/ui/StatusBanner";
import { useAuth } from "@/lib/auth-context";
import {
  cancelSubscription,
  fetchPaymentStatus,
  fetchSubscriptionOverview,
  formatDate,
  formatKobo,
  PlanInfo,
  PlanKey,
  scheduleDowngradeToFree,
  startCheckout,
  SubscriptionOverview,
} from "@/lib/subscription-client";

// DESIGN_SYSTEM.md §9: cost stated plainly, before any payment step.
//
// Everything on this page is read from the server: what a plan costs THIS account right now
// (a fresh period, or an upgrade credited for the unused days), how many listings it allows, and
// exactly what cancelling would refund. The page never works out an amount itself.

const planNote: Record<PlanKey, string> = {
  monthly: "30 days. Doesn't renew by itself.",
  annual: "365 days. Can't be cancelled or downgraded.",
};

type Return = { state: "checking" } | { state: "confirmed" } | { state: "failed" } | { state: "pending" } | null;

export function SubscriptionManager() {
  const { roles, refreshUser } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const landlord = roles.find((r) => r.role === "landlord");

  const [data, setData] = useState<SubscriptionOverview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [confirmDowngrade, setConfirmDowngrade] = useState(false);
  const [back, setBack] = useState<Return>(null);

  const load = useCallback(async () => {
    try {
      setData(await fetchSubscriptionOverview());
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Couldn't load your plan.");
    }
  }, []);

  // Coming back from Paystack (?reference=…): our server asks Paystack about the payment, then the
  // page and the account's access flag are refreshed. Runs once per reference.
  const handled = useRef<string | null>(null);
  const reference = params.get("reference") ?? params.get("trxref");
  useEffect(() => {
    if (!reference || handled.current === reference) return;
    handled.current = reference;
    setBack({ state: "checking" });
    (async () => {
      try {
        const p = await fetchPaymentStatus(reference);
        setBack({ state: p.status === "confirmed" ? "confirmed" : p.status === "failed" ? "failed" : "pending" });
      } catch {
        setBack({ state: "pending" });
      }
      await refreshUser();
      await load();
      router.replace(pathname); // drop the reference from the address bar
    })();
  }, [reference, load, refreshUser, router, pathname]);

  // First load. (A subscription to an external system: the setState happens in the callback.)
  useEffect(() => {
    let alive = true;
    fetchSubscriptionOverview()
      .then((d) => alive && setData(d))
      .catch((err) => alive && setLoadError(err instanceof Error ? err.message : "Couldn’t load your plan."));
    return () => {
      alive = false;
    };
  }, []);

  const run = async (name: string, fn: () => Promise<void>) => {
    setBusy(name);
    setActionError(null);
    setNotice(null);
    try {
      await fn();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Something went wrong. Please try again.");
    } finally {
      setBusy(null);
    }
  };

  const buy = (plan: PlanKey) =>
    run(`buy-${plan}`, async () => {
      const c = await startCheckout(plan);
      window.location.assign(c.authorizationUrl); // Paystack's hosted page; it sends the customer back here
    });

  const doCancel = () =>
    run("cancel", async () => {
      setConfirmCancel(false);
      const r = await cancelSubscription();
      setNotice(r.message);
      await refreshUser();
      await load();
    });

  const doDowngrade = () =>
    run("downgrade", async () => {
      setConfirmDowngrade(false);
      const r = await scheduleDowngradeToFree();
      setNotice(r.message);
      await load();
    });

  if (!data) {
    return (
      <div className="max-w-2xl">
        <h1 className="text-2xl font-bold tracking-tight text-[var(--color-text-primary)]">Upgrade your plan</h1>
        {loadError ? <StatusBanner className="mt-5" kind="rejected" title="Couldn’t load your plan" description={loadError} action={<Button size="dense" variant="secondary" onClick={() => void load()}>Try again</Button>} /> : <Loader />}
      </div>
    );
  }

  const { allowance, cancellation: c } = data;
  const onPaidPlan = data.status === "active";
  const comp = data.access.source === "admin";
  const verified = landlord?.state === "role-verified";
  const currentLabel = comp && !onPaidPlan ? "Included by our team" : onPaidPlan ? `${data.planLabel} plan` : "Free plan";
  const usedPct = allowance.slots > 0 ? Math.min(100, Math.round((allowance.used / allowance.slots) * 100)) : 100;

  return (
    <div className="max-w-2xl">
      <h1 className="text-2xl font-bold tracking-tight text-[var(--color-text-primary)]">Upgrade your plan</h1>
      <p className="mt-1.5 text-[var(--color-text-secondary)]">
        Browsing and searching are always free. A plan decides how many listings you can post in any {allowance.windowDays} days.
      </p>

      {back?.state === "checking" && <Loader className="mt-4" label="Confirming your payment…" />}
      {back?.state === "confirmed" && <StatusBanner className="mt-5" kind="subscription-inactive" title="Payment received" description="Thank you. Your plan is active, and a confirmation email is on its way." />}
      {back?.state === "pending" && <StatusBanner className="mt-5" kind="pending" title="We’re still waiting for the payment to be confirmed" description="This can take a minute. Refresh this page shortly; your plan appears here as soon as it’s confirmed." />}
      {back?.state === "failed" && <StatusBanner className="mt-5" kind="rejected" title="The payment didn’t go through" description="You haven’t been charged for a plan. You can try again below." />}
      {notice && <StatusBanner className="mt-5" kind="subscription-inactive" title={notice} />}
      {actionError && <StatusBanner className="mt-5" kind="rejected" title="That didn’t work" description={actionError} />}

      {/* Where you are now */}
      <section aria-labelledby="current-plan" className="mt-6 rounded-[var(--radius-card)] border border-[var(--color-border-hairline)] bg-[var(--color-surface-raised)] p-5 shadow-[var(--elevation-xs)]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="current-plan" className="text-xs font-bold uppercase tracking-wide text-[var(--color-text-secondary)]">Your plan</h2>
          {data.access.active ? <StatusBadge kind="live" label="Active" dense /> : <StatusBadge kind="unavailable" label="Free" dense />}
        </div>
        <p className="mt-1 text-xl font-bold tracking-tight text-[var(--color-text-primary)]">{currentLabel}</p>
        {onPaidPlan && <p className="mt-1 text-sm text-[var(--color-text-secondary)]">Runs until {formatDate(data.currentPeriodEnd)}. It won’t renew by itself; after that you’re back on the free plan unless you pay again.</p>}
        {comp && <p className="mt-1 text-sm text-[var(--color-text-secondary)]">Your account was set up with paid access by our team, with no end date.</p>}
        {data.status === "cancelled" && <p className="mt-1 text-sm text-[var(--color-text-secondary)]">Your last subscription was cancelled.</p>}
        {data.scheduledPlan && onPaidPlan && <p className="mt-2 text-sm font-semibold text-[var(--color-text-primary)]">You’ll move to the Free plan on {formatDate(data.currentPeriodEnd)}.</p>}

        <div className="mt-4">
          <div className="flex items-baseline justify-between text-sm">
            <span className="font-semibold text-[var(--color-text-primary)]">Listings in the last {allowance.windowDays} days</span>
            <span className="text-[var(--color-text-secondary)]">{allowance.used} of {allowance.slots} used</span>
          </div>
          <div className="mt-2 h-2 overflow-hidden rounded-full bg-[var(--color-surface-dense)]" role="img" aria-label={`${allowance.used} of ${allowance.slots} listing slots used`}>
            <div className="h-full rounded-full bg-[var(--color-brand-primary)]" style={{ width: `${usedPct}%` }} />
          </div>
          <p className="mt-2 text-xs text-[var(--color-text-secondary)]">
            {allowance.remaining > 0 ? `${allowance.remaining} more ${allowance.remaining === 1 ? "listing" : "listings"} available.` : "No slots left. A slot frees up 28 days after its listing was posted."}
            {allowance.used > allowance.slots && " You have more listings than this plan allows. They stay live; you just can’t add more."}
          </p>
        </div>
      </section>

      {!verified && (
        <StatusBanner className="mt-5" kind="blocked" title="Verification comes first" description="Your landlord account needs to be verified before you can publish a listing, whichever plan you’re on." />
      )}

      {/* Plans */}
      <h2 className="mt-8 text-xs font-bold uppercase tracking-wide text-[var(--color-text-secondary)]">Plans</h2>
      <div className="mt-3 grid gap-3 sm:grid-cols-3">
        <PlanCard name="Free" price="₦0" note="Post 1 listing every 28 days." slotLine={`${data.freeSlots} listing ${data.freeSlots === 1 ? "slot" : "slots"}`} current={!onPaidPlan && !comp} />
        {data.plans.map((p) => (
          <PaidPlanCard key={p.key} plan={p} busy={busy === `buy-${p.key}`} disabled={busy !== null} onBuy={() => void buy(p.key)} />
        ))}
      </div>
      <p className="mt-3 text-xs text-[var(--color-text-secondary)]">
        Annual is 10 months’ price for 12. When you upgrade, you only pay for the part of your current plan you haven’t used. Prices are in naira and charged securely by Paystack; we never see your card.
      </p>

      {/* Downgrade + cancel */}
      {onPaidPlan && c && (
        <section aria-labelledby="manage" className="mt-8 rounded-[var(--radius-card)] border border-[var(--color-border-hairline)] bg-[var(--color-surface-raised)] p-5 shadow-[var(--elevation-xs)]">
          <h2 id="manage" className="text-lg font-bold text-[var(--color-text-primary)]">Cancel or downgrade</h2>

          {c.reason === "annual_not_cancellable" ? (
            <p className="mt-2 text-sm text-[var(--color-text-secondary)]">
              Annual plans can’t be cancelled or downgraded, and there’s no refund. Yours ends on {formatDate(data.currentPeriodEnd)} and won’t renew.
            </p>
          ) : (
            <>
              {c.inWindow ? (
                <div className="mt-2 text-sm text-[var(--color-text-secondary)]">
                  <p>
                    You can cancel until <strong className="text-[var(--color-text-primary)]">{formatDate(c.windowEndsAt, true)}</strong> (3 days after your payment was confirmed). If you cancel now:
                  </p>
                  <dl className="mt-3 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1.5 rounded-[var(--radius-control)] bg-[var(--color-surface-dense)] p-3">
                    <dt>Days used ({c.daysCharged})</dt>
                    <dd className="text-right font-semibold text-[var(--color-text-primary)]">{formatKobo(c.chargedKobo ?? 0)}</dd>
                    <dt>Cancellation fee</dt>
                    <dd className="text-right font-semibold text-[var(--color-text-primary)]">{formatKobo(c.feeKobo)}</dd>
                    <dt className="font-bold text-[var(--color-text-primary)]">Refunded to you</dt>
                    <dd className="text-right font-bold text-[var(--color-text-primary)]">{formatKobo(c.refundKobo)}</dd>
                  </dl>
                  <p className="mt-2 text-xs">Your access ends as soon as you cancel. A day is a full 24 hours from your payment confirmation.</p>
                  <Button className="mt-3" variant="destructive" size="dense" loading={busy === "cancel"} disabled={busy !== null} onClick={() => setConfirmCancel(true)}>
                    Cancel my subscription
                  </Button>
                </div>
              ) : (
                <p className="mt-2 text-sm text-[var(--color-text-secondary)]">
                  The 3-day cancellation window has closed, so there’s no refund. Nothing renews automatically: your plan simply ends on {formatDate(data.currentPeriodEnd)}.
                </p>
              )}

              {!data.scheduledPlan && (
                <div className="mt-5 border-t border-[var(--color-border-hairline)] pt-4 text-sm text-[var(--color-text-secondary)]">
                  <p>
                    <strong className="text-[var(--color-text-primary)]">Downgrade to Free.</strong> No refund for the rest of this period; you keep your plan until {formatDate(data.currentPeriodEnd)}, then move to the Free plan.
                  </p>
                  <Button className="mt-2" variant="secondary" size="dense" loading={busy === "downgrade"} disabled={busy !== null} onClick={() => setConfirmDowngrade(true)}>
                    Downgrade at the end of this period
                  </Button>
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* Refunds */}
      {data.refunds.length > 0 && (
        <section aria-labelledby="refunds" className="mt-8">
          <h2 id="refunds" className="text-xs font-bold uppercase tracking-wide text-[var(--color-text-secondary)]">Your refunds</h2>
          <ul className="mt-3 flex flex-col gap-2">
            {data.refunds.map((r) => (
              <li key={r.id} className="flex items-center justify-between gap-3 rounded-[var(--radius-card)] border border-[var(--color-border-hairline)] bg-[var(--color-surface-raised)] p-3.5 text-sm shadow-[var(--elevation-xs)]">
                <div>
                  <p className="font-bold text-[var(--color-text-primary)]">{formatKobo(r.amountKobo)}</p>
                  <p className="text-xs text-[var(--color-text-secondary)]">
                    Requested {formatDate(r.requestedAt)}
                    {r.status === "pending" && r.expectedAt ? ` · expected by ${formatDate(r.expectedAt)}` : ""}
                    {r.status === "processed" && r.processedAt ? ` · paid ${formatDate(r.processedAt)}` : ""}
                    {r.status === "failed" ? " · our team will retry it, or contact us" : ""}
                  </p>
                </div>
                <StatusBadge kind={r.status === "processed" ? "success" : r.status === "failed" ? "rejected" : "pending"} label={r.status === "processed" ? "Refunded" : r.status === "failed" ? "Problem" : "On its way"} dense />
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Not a purchase flow */}
      <section aria-labelledby="more" className="mt-8 rounded-[var(--radius-card)] border border-[var(--color-border-hairline)] p-5">
        <h2 id="more" className="text-lg font-bold text-[var(--color-text-primary)]">Branded Ads and Managed Service</h2>
        <p className="mt-1.5 text-sm text-[var(--color-text-secondary)]">These are arranged with our team rather than bought here.</p>
        <a className="mt-3 inline-block text-sm font-bold text-[var(--color-brand-primary)] hover:underline" href={`mailto:${data.contactEmail}?subject=${encodeURIComponent("Branded Ads / Managed Service")}`}>
          Contact us at {data.contactEmail}
        </a>
      </section>

      <p className="mt-6 text-xs text-[var(--color-text-secondary)]">
        See the <Link href="/terms" className="font-semibold text-[var(--color-brand-primary)] hover:underline">Terms and Conditions</Link> (sections 4 and 5) for how plans, cancellation and refunds work.
      </p>

      <ConfirmationDialog
        open={confirmCancel}
        title="Cancel your subscription?"
        description={`Your access ends now and you’ll be refunded ${formatKobo(c?.refundKobo ?? 0)} (${formatKobo(c?.chargedKobo ?? 0)} for the days used and a ${formatKobo(c?.feeKobo ?? 0)} cancellation fee are kept). Listings you’ve already posted stay, but you can’t add more than the Free plan allows.`}
        confirmLabel="Yes, cancel"
        cancelLabel="Keep my plan"
        onConfirm={() => void doCancel()}
        onCancel={() => setConfirmCancel(false)}
      />
      <ConfirmationDialog
        open={confirmDowngrade}
        title="Downgrade to the Free plan?"
        description={`You keep your current plan until ${formatDate(data.currentPeriodEnd)}, with no refund for the rest of this period. After that you can post 1 listing every 28 days. Listings you already have stay live.`}
        confirmLabel="Downgrade at period end"
        cancelLabel="Not now"
        destructive={false}
        onConfirm={() => void doDowngrade()}
        onCancel={() => setConfirmDowngrade(false)}
      />
    </div>
  );
}

function PlanCard({ name, price, note, slotLine, current }: { name: string; price: string; note: string; slotLine: string; current: boolean }) {
  return (
    <div className={`rounded-[var(--radius-card)] border bg-[var(--color-surface-raised)] p-4 shadow-[var(--elevation-xs)] ${current ? "border-[var(--color-brand-primary)]" : "border-[var(--color-border-hairline)]"}`}>
      <p className="text-xs font-bold uppercase tracking-wide text-[var(--color-text-secondary)]">{name}</p>
      <p className="mt-1.5 text-xl font-bold tracking-tight text-[var(--color-brand-primary)]">{price}</p>
      <p className="mt-1 text-sm font-semibold text-[var(--color-text-primary)]">{slotLine}</p>
      <p className="mt-1 text-xs text-[var(--color-text-secondary)]">{note}</p>
      {current && <p className="mt-3 text-xs font-bold text-[var(--color-brand-primary)]">Your current plan</p>}
    </div>
  );
}

function PaidPlanCard({ plan, busy, disabled, onBuy }: { plan: PlanInfo; busy: boolean; disabled: boolean; onBuy: () => void }) {
  const q = plan.quote;
  const upgrade = q.ok && q.intent === "upgrade";
  const label = plan.isCurrent ? "Your current plan" : upgrade ? `Upgrade for ${formatKobo(q.amountKobo ?? 0)}` : `Subscribe for ${formatKobo(plan.amountKobo)}`;
  return (
    <div className={`flex flex-col rounded-[var(--radius-card)] border bg-[var(--color-surface-raised)] p-4 shadow-[var(--elevation-xs)] ${plan.isCurrent ? "border-[var(--color-brand-primary)]" : "border-[var(--color-border-hairline)]"}`}>
      <p className="text-xs font-bold uppercase tracking-wide text-[var(--color-text-secondary)]">{plan.label}</p>
      <p className="mt-1.5 text-xl font-bold tracking-tight text-[var(--color-brand-primary)]">{formatKobo(plan.amountKobo)}</p>
      <p className="mt-1 text-sm font-semibold text-[var(--color-text-primary)]">{plan.slots} listing slots</p>
      <p className="mt-1 text-xs text-[var(--color-text-secondary)]">{planNote[plan.key]}</p>
      {upgrade && (q.creditKobo ?? 0) > 0 && (
        <p className="mt-2 text-xs text-[var(--color-text-secondary)]">You pay {formatKobo(q.amountKobo ?? 0)} today: {formatKobo(plan.amountKobo)} less {formatKobo(q.creditKobo ?? 0)} for the days left on your current plan.</p>
      )}
      <div className="mt-auto pt-3">
        {plan.isCurrent ? (
          <p className="text-xs font-bold text-[var(--color-brand-primary)]">{label}</p>
        ) : q.ok ? (
          <Button size="dense" className="w-full" loading={busy} disabled={disabled} onClick={onBuy}>
            {label}
          </Button>
        ) : (
          <p className="text-xs text-[var(--color-text-secondary)]">{q.message}</p>
        )}
      </div>
    </div>
  );
}
