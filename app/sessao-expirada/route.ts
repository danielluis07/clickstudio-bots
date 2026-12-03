import { auth } from "@/server/auth/auth";
import { clearExpiredSession } from "@/server/auth/expired-session";

export const GET = (request: Request) => clearExpiredSession(auth, request);
