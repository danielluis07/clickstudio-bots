import { expect, test } from "bun:test";
import { deleteInBatches } from "@/platform/delete-in-batches";

const backlog = (rows: number) => {
  let left = rows;
  let statements = 0;
  return {
    statements: () => statements,
    async deleteBatch(limit: number) {
      statements++;
      const deleted = Math.min(limit, left);
      left -= deleted;
      return Array.from({ length: deleted });
    },
  };
};

test("batches are deleted until one comes back short", async () => {
  const { deleteBatch, statements } = backlog(2_500);
  expect(await deleteInBatches(deleteBatch)).toBe(2_500);
  expect(statements()).toBe(3);
});

test("a backlog of exactly one batch takes one more statement to see it is empty", async () => {
  const { deleteBatch, statements } = backlog(1_000);
  expect(await deleteInBatches(deleteBatch)).toBe(1_000);
  expect(statements()).toBe(2);
});
