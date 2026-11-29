import type { Metadata } from "next";
import { HomeLink } from "@/components/error-pages/home-link";
import { MessagePage } from "@/components/error-pages/message-page";

export const metadata: Metadata = {
  title: "Página não encontrada",
};

export default function NotFound() {
  return (
    <MessagePage
      title="Página não encontrada"
      description="O endereço pode estar incorreto, ou a página não existe mais."
      actions={<HomeLink />}
    />
  );
}
