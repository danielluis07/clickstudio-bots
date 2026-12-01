// A response with a status and no body.
export const emptyResponse = (status: number, headers?: HeadersInit) =>
  new Response(null, { status, headers });

// Null for malformed input, which is the caller's to refuse, not a failure.
export const parseJson = (body: string): unknown => {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
};
