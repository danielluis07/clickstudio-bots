"use client";

import { BotChannelStep } from "@/components/bot/bot-channel-step";
import { SetupStepLink } from "@/components/bot/setup-step-link";
import { DashboardRailSection } from "@/components/dashboard/dashboard-rail-section";
import { ErrorText } from "@/components/forms/error-text";
import { FirstStep } from "@/components/overview/first-step";
import { Button } from "@/components/ui/button";
import { useBotActivation } from "@/modules/bot/hooks";

// "Primeiros passos": while the Bot is not live, the owner's way through the
// same checks as "Ativar Bot". An attendant only learns it is not live yet.
export function FirstSteps({ isOwner }: { isOwner: boolean }) {
  const bot = useBotActivation();
  const status = bot.status.data;
  if (!status || status.enabled) return null;

  if (!isOwner)
    return (
      <DashboardRailSection title="Bot">
        <p role="status" className="text-sm text-muted-foreground">
          O responsável ainda está configurando o Bot.
        </p>
      </DashboardRailSection>
    );

  const ready = status.connected && status.profile && status.knowledge && status.tested;
  const done = [status.connected, status.profile, status.knowledge, status.tested].filter(
    Boolean,
  ).length;
  return (
    <DashboardRailSection title="Primeiros passos" aside={`${done} de 5`} tour="first-steps">
      <ol className="flex flex-col">
        <FirstStep label="WhatsApp" done={status.connected}>
          <span className="text-sm">
            <BotChannelStep connected={status.connected} />
          </span>
        </FirstStep>
        <FirstStep label="Perfil do negócio" done={status.profile}>
          <SetupStepLink step="profile" />
        </FirstStep>
        <FirstStep label="Base de conhecimento" done={status.knowledge}>
          <SetupStepLink step="knowledge" />
        </FirstStep>
        <FirstStep label="Testar o Bot" done={status.tested}>
          <SetupStepLink step="tested" />
        </FirstStep>
        <FirstStep label="Ativar o Bot" done={false}>
          <Button type="button" size="sm" disabled={!ready || bot.pending} onClick={bot.activate}>
            Ativar Bot
          </Button>
        </FirstStep>
      </ol>
      {bot.error && <ErrorText>{bot.error}</ErrorText>}
    </DashboardRailSection>
  );
}
