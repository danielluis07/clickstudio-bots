import { handleTRPCRequest } from "@/trpc/handler";

// Next.js reads it statically, so it must be a literal. No dashboard reply's
// outcome can be recorded after it; the sweep fails those left pending later
// (`replyAnswerDeadlineMs`). `reply-recovery.test.ts` compares the two.
export const maxDuration = 60;

export const GET = (request: Request) => handleTRPCRequest(request);

export const POST = (request: Request) => handleTRPCRequest(request);
