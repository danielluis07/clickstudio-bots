import type { ReactNode } from "react";

type MessagePageProps = {
  title: string;
  description: ReactNode;
  // Sits under the description, e.g. the error's code.
  detail?: ReactNode;
  actions: ReactNode;
};

// A page that only tells the person something, centred outside any shell.
export function MessagePage({ title, description, detail, actions }: MessagePageProps) {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-6 px-6 py-14 text-center text-balance">
      <div className="flex max-w-md flex-col gap-2">
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        <div className="text-sm text-muted-foreground">{description}</div>
        {detail}
      </div>
      <div className="flex flex-wrap justify-center gap-2">{actions}</div>
    </main>
  );
}
