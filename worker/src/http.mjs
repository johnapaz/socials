// Response helpers and the one error type routes throw.

export class HttpError extends Error {
  constructor(status, code, detail) {
    super(detail ?? code);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

const BASE_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
};

// Public JSON can be cached briefly at the edge; anything owner-specific is no-store.
export function json(body, { status = 200, cache = 'no-store', headers = {} } = {}) {
  return new Response(JSON.stringify(body), { status, headers: { ...BASE_HEADERS, 'cache-control': cache, ...headers } });
}

export function errorResponse(error) {
  if (error instanceof HttpError) {
    return json({ error: error.code, ...(error.detail && error.detail !== error.code ? { detail: error.detail } : {}) }, { status: error.status });
  }
  console.error('internal_error', error?.stack ?? String(error));
  return json({ error: 'internal_error' }, { status: 500 });
}

export async function readJson(request, maxBytes = 2_000_000) {
  const type = request.headers.get('content-type') ?? '';
  if (!type.toLowerCase().startsWith('application/json')) throw new HttpError(415, 'json_required');
  const text = await request.text();
  if (text.length > maxBytes) throw new HttpError(413, 'payload_too_large');
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid_json');
  }
}

export const nowIso = (clock = Date.now) => new Date(clock()).toISOString();
