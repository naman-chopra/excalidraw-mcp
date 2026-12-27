// Structured JSON logger to stderr. Secrets (Authorization headers, bearer
// tokens, tickets, raw keys) are redacted defensively at every level.

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const SECRET_KEY_RE = /^(authorization|cookie|set-cookie|token|ticket|secret|password|hash|key|apikey|api_key)$/i;
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[deep]';
  if (typeof value === 'string') {
    let out = value.replace(BEARER_RE, 'Bearer [redacted]');
    if (out.length > 500) out = out.slice(0, 500) + '…';
    return out;
  }
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY_RE.test(k) ? '[redacted]' : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

export interface Logger {
  level: LogLevel;
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

export function createLogger(opts: { level?: LogLevel; base?: Record<string, unknown>; write?: (line: string) => void; silent?: boolean } = {}): Logger {
  const level = opts.level ?? 'info';
  const min = LEVELS[level];
  const base = opts.base ?? {};
  const write = opts.write ?? ((line: string) => process.stderr.write(line + '\n'));
  const silent = opts.silent ?? false;
  const make = (extra: Record<string, unknown>): Logger => {
    const emit = (lvl: LogLevel, msg: string, fields?: Record<string, unknown>) => {
      if (silent || LEVELS[lvl] < min) return;
      const rec = { ts: new Date().toISOString(), level: lvl, msg, ...(redact({ ...base, ...extra }) as Record<string, unknown>), ...(fields ? (redact(fields) as Record<string, unknown>) : {}) };
      try {
        write(JSON.stringify(rec));
      } catch {
        /* logging must never crash the server */
      }
    };
    return {
      level,
      debug: (m, f) => emit('debug', m, f),
      info: (m, f) => emit('info', m, f),
      warn: (m, f) => emit('warn', m, f),
      error: (m, f) => emit('error', m, f),
      child: (f) => make({ ...extra, ...f }),
    };
  };
  return make({});
}
