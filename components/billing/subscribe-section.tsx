"use client";

import { useState } from "react";
import { SubscribeForm } from "@/components/billing/subscribe-form";
import { SubscriptionConfirmedDialog } from "@/components/billing/subscription-confirmed-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";

// The card form, while the Tenant can subscribe. Subscribing refreshes the
// page, which removes the form, so the confirmation is kept here: this stays
// mounted whether or not the Tenant can subscribe.
export function SubscribeSection({
  canSubscribe,
  publicKey,
  amountCents,
  defaultEmail,
}: {
  canSubscribe: boolean;
  // Null where billing isn't configured.
  publicKey: string | null;
  amountCents: number;
  defaultEmail: string;
}) {
  const [confirmation, setConfirmation] = useState({ open: false, message: "" });

  return (
    <>
      {canSubscribe && publicKey && (
        <SubscribeForm
          publicKey={publicKey}
          amountCents={amountCents}
          defaultEmail={defaultEmail}
          onSubscribed={(message) => setConfirmation({ open: true, message })}
        />
      )}
      {canSubscribe && !publicKey && (
        <Alert>
          <AlertDescription>A cobrança ainda não está configurada neste ambiente.</AlertDescription>
        </Alert>
      )}
      <SubscriptionConfirmedDialog
        {...confirmation}
        onOpenChange={(open) => setConfirmation((current) => ({ ...current, open }))}
      />
    </>
  );
}
