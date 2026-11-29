import type { Metadata } from "next";
import { HomeLink } from "@/components/error-pages/home-link";
import { MessagePage } from "@/components/error-pages/message-page";
import { NotFoundGuidance } from "@/components/error-pages/not-found-guidance";

export const metadata: Metadata = {
  title: "Página não encontrada",
};

export default function NotFound() {
  return (
    <MessagePage
      title="Página não encontrada"
      description={<NotFoundGuidance />}
      actions={<HomeLink />}
    />
  );
}
