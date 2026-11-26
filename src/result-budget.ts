export const resultBudgetBytes = 8 * 1024 * 1024;
export const resultBudgetLabel = '8 MiB';

function valueBytes(value: unknown): number {
  if (typeof value === 'string') return 24 + Math.max(value.length * 2, Buffer.byteLength(value));
  if (Buffer.isBuffer(value)) return 128 + value.byteLength;
  if (Array.isArray(value)) return value.reduce((bytes, item) => bytes + 16 + valueBytes(item), 32);
  if (value && typeof value === 'object') {
    return Object.entries(value).reduce((bytes, [key, item]) => bytes + valueBytes(key) + valueBytes(item), 64);
  }
  return 32;
}

/** Keep a prefix of whole rows, accounting for values, column metadata and per-cell storage. */
export class ResultBuffer {
  rows: unknown[][] = [];
  retainedBytes = 0;
  truncated = false;
  byteLimitReached = false;
  omitFields = false;
  private readonly maxRows: number;
  private readonly maxBytes: number;
  constructor(maxRows: number, maxBytes: number) {
    this.maxRows = maxRows;
    this.maxBytes = maxBytes;
  }

  start(fields: unknown[]) {
    this.rows = [];
    this.retainedBytes = this.maxBytes === Infinity ? 0 : 512 + valueBytes(fields);
    this.omitFields = this.truncated = this.byteLimitReached = this.retainedBytes > this.maxBytes;
    if (this.omitFields) this.retainedBytes = 0;
  }

  add(row: unknown[]) {
    if (this.byteLimitReached || this.rows.length >= this.maxRows) {
      this.truncated = true;
      return;
    }
    if (this.maxBytes === Infinity) {
      this.rows.push(row);
      return;
    }
    const bytes = valueBytes(row);
    if (bytes > this.maxBytes - this.retainedBytes) {
      this.byteLimitReached = this.truncated = true;
      return;
    }
    this.retainedBytes += bytes;
    // mysql2 BLOB values can share a network buffer with other, discarded rows.
    this.rows.push(row.some(Buffer.isBuffer) ? row.map(value => Buffer.isBuffer(value) ? Buffer.from(value) : value) : row);
  }
}
