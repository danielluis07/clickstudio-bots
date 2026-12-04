import type {
  AlertPreferences,
  MessageAlertLevel,
} from "@/modules/conversations/alert-preferences";
import type { AlertKind } from "@/modules/conversations/alerts";

// What happened, with how many events the Alert merged.
export const alertKindLabel = ({ kind, count }: { kind: AlertKind; count: number }) => {
  if (kind === "handoff")
    return count > 1 ? `${count} Handoffs para a equipe` : "Handoff para a equipe";
  if (kind === "team_message")
    return count > 1
      ? `${count} novas mensagens em conversas com a equipe`
      : "Nova mensagem em conversa com a equipe";
  return count > 1 ? `${count} novas mensagens` : "Nova mensagem";
};

// The bell's count, kept short.
export const alertCountLabel = (unread: number) => (unread > 99 ? "99+" : String(unread));

// The bell's accessible name, with the unread count.
export const alertBellLabel = (unread: number) =>
  unread > 0 ? `Alertas, ${unread} ${unread === 1 ? "não lido" : "não lidos"}` : "Alertas";

export const alertChannelLabels = { whatsapp: "WhatsApp" } as const;

// A preference shown as a switch, with its label and what it covers.
export type AlertSwitchOption = {
  key: Exclude<keyof AlertPreferences, "messageAlerts">;
  label: string;
  description: string;
};

// The Notificações settings: what raises an Alert, then how the Member is told.
export const alertTriggerSwitches = [
  {
    key: "handoff",
    label: "Handoff para a equipe",
    description: "Quando o Bot não consegue seguir e passa a conversa para alguém da equipe.",
  },
] as const satisfies readonly AlertSwitchOption[];

// Which new Contact messages raise an Alert, from none to all.
export const messageAlertChoice = {
  label: "Novas mensagens de contatos",
  options: [
    { value: "none", label: "Nenhuma" },
    { value: "team", label: "Só nas conversas que a equipe atende" },
    { value: "all", label: "Em todas as conversas, inclusive as do Bot" },
  ],
} as const satisfies {
  label: string;
  options: readonly { value: MessageAlertLevel; label: string }[];
};

export const alertSignalSwitches = [
  {
    key: "sound",
    label: "Tocar som",
    description: "Um som curto a cada novo alerta.",
  },
  {
    key: "browserNotification",
    label: "Notificação do navegador",
    description: "Mostra um aviso do sistema quando o painel está aberto em outra aba ou janela.",
  },
] as const satisfies readonly AlertSwitchOption[];
