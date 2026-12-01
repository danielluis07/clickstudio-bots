"use client";

import { AlertPreferenceSwitch } from "@/components/alerts/alert-preference-switch";
import { ErrorText } from "@/components/forms/error-text";
import { alertPreferenceOptions, useAlertPreferences } from "@/modules/conversations/hooks";

// The signed-in Member's own Alert preferences. Each switch saves at once.
export function AlertPreferences() {
  const { query, update, isOn, change, notificationsBlocked } = useAlertPreferences();

  if (query.isError) return <ErrorText>Não foi possível carregar suas notificações.</ErrorText>;

  return (
    <div className="flex flex-col gap-4">
      {alertPreferenceOptions.map(({ key, label, description }) => (
        <AlertPreferenceSwitch
          key={key}
          id={`alerta-${key}`}
          label={label}
          description={description}
          checked={isOn(key)}
          disabled={!query.data}
          onCheckedChange={(checked) => void change(key, checked)}
        />
      ))}
      {notificationsBlocked && (
        <ErrorText>
          O navegador não permitiu notificações. Libere nas configurações do site e tente de novo.
        </ErrorText>
      )}
      {update.isError && <ErrorText>Não foi possível salvar. Tente de novo.</ErrorText>}
    </div>
  );
}
