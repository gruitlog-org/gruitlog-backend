// Always no-store: these are a brewery's records. No CORS headers: the only
// caller is gruitlog-bff, on the screens' own origin.
export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

// A JSON object from a request, or {} for anything else.
export async function readBody(request: Request): Promise<Record<string, unknown>> {
  const body = await request.json().catch(() => null);
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}
