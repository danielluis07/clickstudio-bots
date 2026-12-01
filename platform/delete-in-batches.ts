// Rows deleted per statement.
const batchSize = 1_000;

// Calls `deleteBatch`, which deletes at most `limit` rows and returns them,
// until none is left, so no statement outlasts the role's statement timeout
// however large the backlog (#148). Returns how many rows it deleted.
export const deleteInBatches = async (
  deleteBatch: (limit: number) => PromiseLike<readonly unknown[]>,
) => {
  let total = 0;
  for (;;) {
    const deleted = await deleteBatch(batchSize);
    total += deleted.length;
    if (deleted.length < batchSize) return total;
  }
};
