"use client";

import { AlertPreferenceGroup } from "@/components/alerts/alert-preference-group";
import { AlertPreferenceSwitches } from "@/components/alerts/alert-preference-switches";
import { MessageAlertChoice } from "@/components/alerts/message-alert-choice";
import { ErrorText } from "@/components/forms/error-text";
import {
  alertSignalSwitches,
  alertTriggerSwitches,
  useAlertPreferences,
} from "@/modules/conversations/hooks";

// The signed-in Member's own Alert preferences: what raises an Alert, then how
// they are told. Each control saves at once.
export function AlertPreferences() {
  const { query, update, isOn, change, messageAlerts, changeMessageAlerts, notificationsBlocked } =
    useAlertPreferences();

  if (query.isError) return <ErrorText>Não foi possível carregar suas notificações.</ErrorText>;

  return (
    <div className="flex flex-col gap-6">
      <AlertPreferenceGroup id="alertas-quando" title="Avisar quando">
        <AlertPreferenceSwitches
          options={alertTriggerSwitches}
          isOn={isOn}
          disabled={!query.data}
          onChange={(key, checked) => void change(key, checked)}
        />
        <MessageAlertChoice
          id="alerta-mensagens"
          value={messageAlerts}
          disabled={!query.data}
          onValueChange={changeMessageAlerts}
        />
      </AlertPreferenceGroup>
      <AlertPreferenceGroup id="alertas-como" title="Como avisar">
        <AlertPreferenceSwitches
          options={alertSignalSwitches}
          isOn={isOn}
          disabled={!query.data}
          onChange={(key, checked) => void change(key, checked)}
        />
      </AlertPreferenceGroup>
      {notificationsBlocked && (
        <ErrorText>
          O navegador não permitiu notificações. Libere nas configurações do site e tente de novo.
        </ErrorText>
      )}
      {update.isError && <ErrorText>Não foi possível salvar. Tente de novo.</ErrorText>}
    </div>
  );
}
