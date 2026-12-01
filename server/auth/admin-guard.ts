// What the administration actions need of `requireAdmin`, so tests can pass
// their own.
export type AdminGuard = () => Promise<{ user: { id: string } }>;
