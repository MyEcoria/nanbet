import type { CorsOptions } from 'cors';

/**
 * Parses the ORIGIN environment variable into a validated allowlist.
 * Supports comma-separated origins (e.g. "https://nanbet.io,https://www.nanbet.io").
 * Throws at startup in production if ORIGIN is unset or contains a wildcard "*".
 */
export function getAllowedOrigins(): string[] | '*' {
  const raw = (process.env.ORIGIN || '').trim();
  const isProduction = process.env.NODE_ENV === 'production';

  if (!raw || raw === '*') {
    if (isProduction) {
      throw new Error(
        'CORS misconfiguration: ORIGIN must be set to explicit origin(s) in production (wildcard "*" is forbidden).'
      );
    }
    return '*';
  }

  const origins = raw
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  if (origins.includes('*')) {
    if (isProduction) {
      throw new Error(
        'CORS misconfiguration: wildcard "*" cannot be included in ORIGIN in production.'
      );
    }
    return '*';
  }

  if (origins.length === 0) {
    if (isProduction) {
      throw new Error('CORS misconfiguration: ORIGIN list is empty in production.');
    }
    return '*';
  }

  return origins;
}

/**
 * Extracts hostnames from ORIGIN (and TURNSTILE_ALLOWED_HOSTNAMES if set)
 * for validating Cloudflare Turnstile responses.
 */
export function getAllowedHostnames(): string[] {
  const explicit = (process.env.TURNSTILE_ALLOWED_HOSTNAMES || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);

  if (explicit.length > 0) {
    return explicit;
  }

  const raw = (process.env.ORIGIN || '').trim();
  if (!raw || raw === '*') {
    return [];
  }

  const hostnames: string[] = [];
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed || trimmed === '*') continue;
    try {
      const parsed = new URL(trimmed);
      hostnames.push(parsed.hostname.toLowerCase());
    } catch {
      // Ignore malformed origin entries when extracting hostnames
    }
  }
  return hostnames;
}

/**
 * Builds a unified CORS origin callback shared by Express and Socket.IO.
 */
export function buildCorsOriginValidator(): CorsOptions['origin'] {
  const allowed = getAllowedOrigins();

  if (allowed === '*') {
    return true;
  }

  const allowedSet = new Set(allowed);

  return (origin, callback) => {
    // Allow non-browser / server-to-server requests with no Origin header
    if (!origin) {
      callback(null, true);
      return;
    }

    const normalized = origin.replace(/\/+$/, '');
    if (allowedSet.has(normalized)) {
      callback(null, true);
    } else {
      callback(new Error(`Origin ${origin} not allowed by CORS`));
    }
  };
}
