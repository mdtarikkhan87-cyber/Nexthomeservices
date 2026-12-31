import { Suspense } from "react";
import { BillingView } from "@/components/admin/billing/BillingView";
import { Loader } from "@/components/ui/Loader";

// useSearchParams (?tab=, filters, page) needs a Suspense boundary to prerender.
export default function AdminBillingPage() {
  return (
    <Suspense fallback={<Loader />}>
      <BillingView />
    </Suspense>
  );
}
