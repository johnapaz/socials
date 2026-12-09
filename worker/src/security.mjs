// Security headers for HTML pages served from ASSETS.
// The hash covers the inline appearance script in web/socials/index.html; a test
// recomputes it so an edit to that script cannot silently break the page.
export const INLINE_SCRIPT_HASH = 'sha256-17VCvPXZpGZ998uzajaIgXeruCGXytAbIKi5ie9eisA=';

export const CSP = [
  "default-src 'self'",
  `script-src 'self' https://www.threads.com '${INLINE_SCRIPT_HASH}'`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https: data:",
  "connect-src 'self'",
  'frame-src https://www.threads.com https://www.threads.net https://threads.com https://threads.net',
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

export function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), interest-cohort=()');
  if ((headers.get('content-type') ?? '').includes('text/html')) {
    headers.set('Content-Security-Policy', CSP);
    headers.set('X-Frame-Options', 'DENY');
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
