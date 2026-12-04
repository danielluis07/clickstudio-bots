import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { messageAlertChoice } from "@/modules/conversations/hooks";
import type { MessageAlertLevel } from "@/modules/conversations";

// Which new Contact messages raise an Alert. Saves on change, like the switches.
export function MessageAlertChoice({
  id,
  value,
  disabled,
  onValueChange,
}: {
  id: string;
  value: MessageAlertLevel | undefined;
  disabled: boolean;
  onValueChange: (level: MessageAlertLevel) => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <span id={id} className="text-sm">
        {messageAlertChoice.label}
      </span>
      <RadioGroup
        aria-labelledby={id}
        value={value ?? null}
        disabled={disabled}
        onValueChange={(level) => onValueChange(level as MessageAlertLevel)}
      >
        {messageAlertChoice.options.map((option) => (
          <label key={option.value} className="flex items-center gap-2 text-sm">
            <RadioGroupItem value={option.value} />
            {option.label}
          </label>
        ))}
      </RadioGroup>
    </div>
  );
}
