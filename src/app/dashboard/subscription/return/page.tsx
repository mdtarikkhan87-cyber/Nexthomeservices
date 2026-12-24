"use client";

import { Suspense } from "react";
import { PaymentReturn } from "@/components/subscription/PaymentReturn";
import { Loader } from "@/components/ui/Loader";

// Where Paystack sends the customer after paying (its callback URL). useSearchParams (the payment
// reference) needs a Suspense boundary to prerender.
export default function PaymentReturnPage() {
  return (
    <Suspense fallback={<Loader />}>
      <PaymentReturn />
    </Suspense>
  );
}
