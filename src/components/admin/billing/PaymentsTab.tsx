"use client";

import { BillingTabShell } from "./BillingTabShell";
import { PaymentsList } from "./PaymentsList";

export function PaymentsTab() {
  return <BillingTabShell tab="payments" what="payments" noun="payment" renderItems={(items) => <PaymentsList items={items} />} />;
}
