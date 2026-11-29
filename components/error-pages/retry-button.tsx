"use client";

import { useTransition } from "react";
import { Button } from "@/components/ui/button";

// Pending while the page loads again: a database that is waking up can take
// several seconds to answer.
export function RetryButton({ retry }: { retry: () => void }) {
  const [pending, startTransition] = useTransition();

  return (
    <Button type="button" disabled={pending} onClick={() => startTransition(retry)}>
      {pending ? "Carregando…" : "Tentar de novo"}
    </Button>
  );
}
