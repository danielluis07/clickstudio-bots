import type { KeyboardEvent } from "react";

// A composer's key handler: Enter sends and Shift+Enter starts a new line, as
// in WhatsApp Web. The Enter that confirms an IME composition does not send.
export const submitOnEnter =
  (submit: () => void) => (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit();
  };
