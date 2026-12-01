import { expect, test } from "bun:test";
import { canConnectChannel } from "@/modules/channels";

test.each([
  ["owner", null, true],
  ["owner", { canReconnect: true }, true],
  ["owner", { canReconnect: false }, false],
  ["member", null, false],
  ["member", { canReconnect: true }, false],
] as const)("a Member with role %s and Channel %j may connect: %p", (role, channel, expected) => {
  expect(canConnectChannel({ role }, channel)).toBe(expected);
});
