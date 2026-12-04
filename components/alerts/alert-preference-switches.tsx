import { AlertPreferenceSwitch } from "@/components/alerts/alert-preference-switch";
import type { AlertSwitchOption } from "@/modules/conversations/hooks";

// A list of Alert preference switches, each saving on change.
export function AlertPreferenceSwitches({
  options,
  isOn,
  disabled,
  onChange,
}: {
  options: readonly AlertSwitchOption[];
  isOn: (key: AlertSwitchOption["key"]) => boolean;
  disabled: boolean;
  onChange: (key: AlertSwitchOption["key"], checked: boolean) => void;
}) {
  return options.map(({ key, label, description }) => (
    <AlertPreferenceSwitch
      key={key}
      id={`alerta-${key}`}
      label={label}
      description={description}
      checked={isOn(key)}
      disabled={disabled}
      onCheckedChange={(checked) => onChange(key, checked)}
    />
  ));
}
