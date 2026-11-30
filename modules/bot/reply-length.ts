// WhatsApp refuses a longer text. Meta says "4096 characters" without defining
// one, so this counts UTF-16 units, as the inbox composer does. They are never
// fewer than code points or visible characters: most emoji count as two or
// more, and a decomposed accent as two.
export const whatsAppTextLimit = 4_096;

export const fitsWhatsApp = (text: string) => text.length <= whatsAppTextLimit;

// Asks for the one new reply. A user message at the end keeps the cached prefix.
export const shorterReplyRequest =
  "[Automatic note from the system, not from the Contact] Your last reply was not sent: " +
  "it was too long. Answer the Contact's message again from the start, complete and much " +
  "shorter, in under 1,500 characters. Call again any tool that must still run. " +
  "Do not mention this note.";
