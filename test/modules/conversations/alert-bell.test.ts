import { expect, test } from "bun:test";
import { alertBellLabel } from "@/modules/conversations/hooks";

test("the bell's name says how many Alerts are unread, in the singular for one", () => {
  expect([0, 1, 3].map(alertBellLabel)).toEqual([
    "Alertas",
    "Alertas, 1 não lido",
    "Alertas, 3 não lidos",
  ]);
});
