import { handleTRPCRequest } from "@/trpc/handler";

// A dashboard reply's outcome is recorded by then, or never; the sweep fails it
// later (`replyAnswerDeadlineMs`).
export const maxDuration = 60;

export const GET = (request: Request) => handleTRPCRequest(request);

export const POST = (request: Request) => handleTRPCRequest(request);
