import { botJobRoute } from "@/server/services";

// Longer than the slowest turn's Model and Meta calls, and shorter than the Bot
// lease, so a turn never outlives it. Next.js reads it statically, so it must be
// a literal: test/modules/bot/turn-time.test.ts checks it against both (#305).
export const maxDuration = 110;

export const POST = (request: Request) => botJobRoute.POST(request);
