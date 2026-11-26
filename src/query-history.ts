/** Inspect raw text so comments, alternate quoting and statement boundaries cannot hide a marker. */
export function containsCredentialSql(text: string): boolean {
  return /password|passwd|pwd|passphrase|passfile|credential|secret|token|sslkey|authentication_string|_auth\b/i.test(text) ||
    /\b(?:identified|authorization|dsn|prepare|execute|call|do|dblink(?:_connect(?:_u)?)?)\b/i.test(text) ||
    /\b(?:private|access|api)[_\s-]*key\b|:\/\//i.test(text) ||
    (/\b(?:create|alter)\b/i.test(text) && /\b(?:user|role|server|subscription)\b/i.test(text)) ||
    (/\bchange\b/i.test(text) && /\b(?:master|replication)\b/i.test(text));
}

export const historyCount = 200;
export const historyBytes = 256 * 1024;

export function historyText(text: string) {
  const maxLength = 4_096;
  return text.length <= maxLength ? text : text.slice(0, maxLength).replace(/[\uD800-\uDBFF]$/, '') + '…';
}
