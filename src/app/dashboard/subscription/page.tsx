"use client";

import { Suspense } from "react";
import { SubscriptionManager } from "@/components/subscription/SubscriptionManager";
import { Loader } from "@/components/ui/Loader";

// The Upgrade page: your plan, how many listings it allows, upgrading, and cancelling.
// useSearchParams (the return from Paystack) needs a Suspense boundary to prerender.
export default function SubscriptionPage() {
  return (
    <Suspense fallback={<Loader />}>
      <SubscriptionManager />
    </Suspense>
  );
}
