import type { ReactNode } from "react";

// An operation's failure, announced when it appears.
export function ErrorText({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-sm text-destructive">
      {children}
    </p>
  );
}
