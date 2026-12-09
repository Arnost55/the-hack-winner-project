const REDACTED = '[REDACTED]';

/**
 * Mask likely secrets in text before it is shown to users or written to logs.
 *
 * Covers: Authorization header values (raw and JSON-quoted), Bearer tokens,
 * JSON values for apiKey/token/secret/password keys, and `KEY=value` lines
 * whose key looks secret-bearing (TOKEN, SECRET, PASSWORD, API_KEY,
 * PRIVATE_KEY, AUTH). Key names are kept; only values are masked.
 */
export function redactSecrets(text: string): string {
  let out = text;

  // Authorization header: "Authorization: <value>" at line start (allow indent / JSON quote).
  out = out.replace(/^([ \t]*"?)Authorization("?\s*:\s*).*$/gim, `$1Authorization$2${REDACTED}`);

  // Bearer tokens anywhere.
  out = out.replace(/Bearer\s+\S+/gi, `Bearer ${REDACTED}`);

  // JSON string values for sensitive keys: "apiKey": "..."
  out = out.replace(
    /("(?:apiKey|token|secret|password)"\s*:\s*")[^"]*(")/gi,
    `$1${REDACTED}$2`,
  );
  out = out.replace(
    /('(?:apiKey|token|secret|password)'\s*:\s*')[^']*(')/gi,
    `$1${REDACTED}$2`,
  );

  // Env-style KEY=value lines (optionally `export`ed or indented, optionally quoted value).
  out = out.replace(
    /^([ \t]*(?:export\s+)?[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|AUTH)[A-Za-z0-9_]*\s*=\s*).*$/gim,
    `$1${REDACTED}`,
  );

  return out;
}
