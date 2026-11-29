"use client";

// Next gives this page neither the root layout nor its styles.
import "./globals.css";
import { GlobalErrorPage } from "@/components/error-pages/global-error-page";
import { inter } from "@/fonts";
import { cn } from "@/lib/utils";

export default function GlobalError({ error }: { error: unknown }) {
  return (
    <html lang="pt-BR" className={cn("h-full font-sans antialiased", inter.variable)}>
      <body className="flex min-h-full flex-col">
        <GlobalErrorPage error={error} />
      </body>
    </html>
  );
}
