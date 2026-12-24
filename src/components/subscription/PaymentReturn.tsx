"use client";

import { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Loader } from "@/components/ui/Loader";
import { StatusBanner } from "@/components/ui/StatusBanner";
import { useAuth } from "@/lib/auth-context";
import { ApiError } from "@/lib/backend-client";
import {
  clearPendingPayment,
  fetchPaymentStatus,
  fetchSubscriptionOverview,
  formatDate,
  formatKobo,
  PaymentStatus,
  SubscriptionOverview,
} from "@/lib/subscription-client";

// The page Paystack sends the customer back to. The payment reference is in the address, so
// refreshing, or closing the tab and opening the link again, simply resumes.
//
// WHAT IT DOES: asks OUR server about the payment (GET /payments/:reference, which itself asks
// Paystack, so it is right even when the webhook is late) until it reaches a final answer, then
// shows what happened. Nothing on this page decides that a payment worked: the server's answer does.
//
// HOW OFTEN: the API allows 60 payment requests per 15 minutes per address, so the checks back
// off (every 2 to 5 seconds at first, then every 6) and stop after about two minutes. Then it
// says so plainly and offers "Check again"; the payment, if made, is applied whenever Paystack
// tells us, and the plan appears in the account on its own.
const DELAYS_MS = [2000, 2000, 3000, 3000, 4000, 5000];
const LATER_DELAY_MS = 6000;
const RATE_LIMITED_DELAY_MS = 20000;
const MAX_CHECKS = 22;

type View =
  | { phase: "checking" }
  | { phase: "done"; payment: PaymentStatus }
  | { phase: "waiting" } // gave up polling for now; the payment is still unconfirmed
  | { phase: "unreachable" } // couldn't reach the server for every check
  | { phase: "unknown" } // not one of this account's payments
  | { phase: "missing" }; // no reference in the address

export function PaymentReturn() {
  const params = useSearchParams();
  const router = useRouter();
  const { refreshUser } = useAuth();
  const reference = params.get("reference") ?? params.get("trxref");

  const [view, setView] = useState<View>(reference ? { phase: "checking" } : { phase: "missing" });
  const [overview, setOverview] = useState<SubscriptionOverview | null>(null);
  const [round, setRound] = useState(0); // "Check again" starts a new round of checks

  useEffect(() => {
    if (!reference) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let checks = 0;
    let failures = 0;

    const later = (ms: number) => {
      if (cancelled) return;
      if (checks >= MAX_CHECKS) {
        setView(failures === checks ? { phase: "unreachable" } : { phase: "waiting" });
        return;
      }
      timer = setTimeout(check, ms);
    };
    const check = () => {
      checks += 1;
      fetchPaymentStatus(reference)
        .then((payment) => {
          if (cancelled) return;
          if (payment.status === "pending") return later(DELAYS_MS[checks - 1] ?? LATER_DELAY_MS);
          clearPendingPayment(reference);
          setView({ phase: "done", payment });
          // The plan or the Bold Ad is now part of the account: bring the rest of the app up to date.
          void refreshUser();
          if (payment.intent !== "addon") fetchSubscriptionOverview().then((o) => !cancelled && setOverview(o)).catch(() => undefined);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          if (err instanceof ApiError && err.status === 404) return setView({ phase: "unknown" });
          failures += 1;
          // Rate limited or a hiccup: slow down rather than hammer.
          later(err instanceof ApiError && err.status === 429 ? RATE_LIMITED_DELAY_MS : DELAYS_MS[checks - 1] ?? LATER_DELAY_MS);
        });
    };

    // Coming back to this tab after wandering off: check straight away instead of waiting out the timer.
    const onVisible = () => {
      if (document.visibilityState === "visible" && timer !== undefined && !cancelled) {
        clearTimeout(timer);
        check();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    check();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [reference, round, refreshUser]);

  const checkAgain = () => {
    setView({ phase: "checking" });
    setRound((n) => n + 1);
  };

  return (
    <div className="max-w-2xl" data-testid="payment-return">
      <h1 className="text-2xl font-bold tracking-tight text-[var(--color-text-primary)]">Your payment</h1>
      <div className="mt-5" aria-live="polite">
        {view.phase === "checking" && (
          <div className="rounded-[var(--radius-card)] border border-[var(--color-border-hairline)] bg-[var(--color-surface-raised)] p-5 shadow-[var(--elevation-xs)]">
            <Loader label="Confirming your payment with Paystack…" className="py-1" />
            <p className="mt-2 text-sm text-[var(--color-text-secondary)]">This usually takes a few seconds. You can refresh this page or come back to it; it carries on from where it was.</p>
          </div>
        )}

        {view.phase === "done" && <Outcome payment={view.payment} overview={overview} onTryAgain={() => router.push(view.payment.intent === "addon" && view.payment.listingId ? `/dashboard/listings/${view.payment.listingId}` : "/dashboard/subscription")} onDashboard={() => router.push("/dashboard")} onListing={(id) => router.push(`/dashboard/listings/${id}`)} onPlan={() => router.push("/dashboard/subscription")} />}

        {view.phase === "waiting" && (
          <StatusBanner
            kind="pending"
            title="We’re still waiting to hear from Paystack"
            description="Your payment hasn’t been confirmed yet. If you completed it, it will be applied as soon as Paystack tells us, and it will show up in your account without you doing anything. If you didn’t finish paying, nothing was charged."
            action={
              <div className="flex flex-wrap gap-2">
                <Button size="dense" onClick={checkAgain}>Check again</Button>
                <Button size="dense" variant="secondary" onClick={() => router.push("/dashboard")}>Back to my dashboard</Button>
              </div>
            }
          />
        )}

        {view.phase === "unreachable" && (
          <StatusBanner
            kind="rejected"
            title="We couldn’t reach our server"
            description="Check your connection, then try again. Your payment is not affected: if you paid, it will be applied once we can hear from Paystack."
            action={<Button size="dense" onClick={checkAgain}>Try again</Button>}
          />
        )}

        {view.phase === "unknown" && (
          <StatusBanner
            kind="blocked"
            title="We can’t find that payment on your account"
            description="Make sure you’re signed in with the account that made it. If you were charged and can’t see the result, contact us and quote your payment reference."
            action={<Button size="dense" variant="secondary" onClick={() => router.push("/dashboard/subscription")}>Go to Plans</Button>}
          />
        )}

        {view.phase === "missing" && (
          <StatusBanner
            kind="blocked"
            title="There’s no payment to show"
            description="This page is where Paystack sends you after you pay. To buy or manage a plan, go to Plans."
            action={<Button size="dense" onClick={() => router.push("/dashboard/subscription")}>Go to Plans</Button>}
          />
        )}
      </div>
    </div>
  );
}

function Outcome({
  payment,
  overview,
  onTryAgain,
  onDashboard,
  onListing,
  onPlan,
}: {
  payment: PaymentStatus;
  overview: SubscriptionOverview | null;
  onTryAgain: () => void;
  onDashboard: () => void;
  onListing: (id: string) => void;
  onPlan: () => void;
}) {
  const bold = payment.intent === "addon";

  if (payment.status === "failed") {
    return (
      <StatusBanner
        kind="rejected"
        title="The payment didn’t go through"
        description="You haven’t been charged for it. You can try again."
        action={
          <div className="flex flex-wrap gap-2">
            <Button size="dense" onClick={onTryAgain}>Try again</Button>
            <Button size="dense" variant="secondary" onClick={onDashboard}>Back to my dashboard</Button>
          </div>
        }
      />
    );
  }

  // Paid, but it could no longer be applied (the plan changed, or the ad was removed, meanwhile): refunded in full.
  if (payment.refund) {
    return (
      <StatusBanner
        kind="blocked"
        title="We couldn’t apply this payment, so it’s being refunded"
        description={`${formatKobo(payment.amount)} is on its way back to you in full. ${bold ? "The ad was no longer eligible for a Bold Ad (it was removed, or your plan ended) by the time the payment arrived." : "Your account had changed since you started paying, so the plan couldn’t be applied."} Refunds are usually processed within 7 working days.`}
        action={<Button size="dense" variant="secondary" onClick={onDashboard}>Back to my dashboard</Button>}
      />
    );
  }

  if (bold) {
    return (
      <StatusBanner
        kind="subscription-inactive"
        title="Your ad is now a Bold Ad"
        description={`Thank you. We received ${formatKobo(payment.amount)}. It’s highlighted and listed above ordinary ads on the same page from now on. A confirmation email is on its way.`}
        action={
          <div className="flex flex-wrap gap-2">
            {payment.listingId && <Button size="dense" onClick={() => onListing(payment.listingId as string)}>See my ad</Button>}
            <Button size="dense" variant="secondary" onClick={onDashboard}>Back to my dashboard</Button>
          </div>
        }
      />
    );
  }

  const slots = overview?.allowance;
  return (
    <div className="flex flex-col gap-4">
      <StatusBanner
        kind="subscription-inactive"
        title={`Payment received${overview?.planLabel ? `: your ${overview.planLabel} plan is active` : ""}`}
        description={`Thank you. We received ${formatKobo(payment.amount)}.${overview?.currentPeriodEnd ? ` Your plan runs until ${formatDate(overview.currentPeriodEnd)}; it doesn’t renew by itself.` : ""} A confirmation email is on its way.`}
      />
      {slots && (
        <p className="rounded-[var(--radius-card)] border border-[var(--color-border-hairline)] bg-[var(--color-surface-raised)] p-4 text-sm text-[var(--color-text-secondary)] shadow-[var(--elevation-xs)]">
          <strong className="text-[var(--color-text-primary)]">{slots.remaining} of {slots.slots} listing {slots.slots === 1 ? "slot" : "slots"} available</strong> in the last {slots.windowDays} days.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => onListing("new")}>Post a listing</Button>
        <Button variant="secondary" onClick={onPlan}>See my plan</Button>
        <Button variant="text" onClick={onDashboard}>Back to my dashboard</Button>
      </div>
    </div>
  );
}
