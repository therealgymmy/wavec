export interface Env {
  ACCOUNT: DurableObjectNamespace;
  MEDIA_BUCKET: R2Bucket;
  OWNER_BOOTSTRAP_SECRET?: string;
  MEDIA_SIGNING_SECRET?: string;
  ALLOW_BOOTSTRAP_RECLAIM?: string;
  EXPO_PUSH_ACCESS_TOKEN?: string;
  /** Household display name shown at pairing (not a secret). */
  INSTANCE_NAME?: string;
  /** Telemetry ingestion is ON unless explicitly "false" (own backend only). */
  TELEMETRY_ENABLED?: string;
  /** Comma-separated browser origins allowed via CORS; empty = none. */
  CORS_ALLOWED_ORIGINS?: string;
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

/** Read a JSON body with a hard byte cap enforced WHILE streaming, so a
 *  chunked/undeclared body cannot balloon Worker memory before the
 *  size check runs. Throws 'too-large' past the cap. */
export async function readJson(request: Request, maxBytes: number): Promise<unknown> {
  const declared = Number(request.headers.get('Content-Length') ?? 0);
  if (declared > maxBytes) throw new Error('too-large');
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error('too-large');
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { buf.set(chunk, offset); offset += chunk.byteLength; }
  const text = new TextDecoder().decode(buf);
  return text ? JSON.parse(text) : null;
}
