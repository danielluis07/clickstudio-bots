import { expect, test } from "bun:test";
import type { ChannelRestrictions } from "@/modules/channels";
import { createLiftRestrictionAction } from "@/server/channel-administration";
import { idleFormState } from "@/server/actions/form-state";

type Lifted = Awaited<ReturnType<ChannelRestrictions["lift"]>>;

const setup = (result: Lifted) => {
  const calls: string[][] = [];
  const restrictions: ChannelRestrictions = {
    list: async () => ({ ok: true, channels: [] }),
    lift: async (...args) => {
      calls.push(args);
      return result;
    },
  };
  return { calls, restrictions };
};

const form = () => {
  const data = new FormData();
  data.set("tenantId", "tenant");
  return data;
};

test("the action authenticates before anything is lifted", async () => {
  const { calls, restrictions } = setup({ ok: true, tenantName: "Clínica Sorriso" });
  const action = createLiftRestrictionAction({
    restrictions,
    requireAdmin: async () => {
      throw new Error("Unauthorized");
    },
  });
  await expect(action(idleFormState, form())).rejects.toThrow("Unauthorized");
  expect(calls).toEqual([]);
});

test("the action lifts as the signed-in administrator and answers in pt-BR", async () => {
  const cases: [Lifted, string, string][] = [
    [
      { ok: true, tenantName: "Clínica Sorriso" },
      "success",
      "A restrição do Canal de Clínica Sorriso foi encerrada.",
    ],
    [
      { ok: false, error: "not_restricted" },
      "error",
      "Este Canal não tem mais uma restrição sem data de término.",
    ],
    [
      { ok: false, error: "forbidden" },
      "error",
      "Você não tem permissão para encerrar restrições.",
    ],
  ];
  for (const [result, status, message] of cases) {
    const { calls, restrictions } = setup(result);
    const action = createLiftRestrictionAction({
      restrictions,
      requireAdmin: async () => ({ user: { id: "admin" } }),
    });
    expect(await action(idleFormState, form())).toEqual({ status, message } as never);
    expect(calls).toEqual([["admin", "tenant"]]);
  }
});
