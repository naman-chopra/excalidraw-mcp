// `excalidraw-mcp stdio`: line-delimited JSON-RPC over stdin/stdout bridged to
// the shared HTTPS daemon's /mcp endpoint. Lets stdio-only MCP hosts share one
// pooled server. Re-initializes transparently when the daemon session expired.
import readline from 'node:readline';

export interface StdioOptions {
  url: string;
  token: string;
  /** Do not print anything to stdout except JSON-RPC lines. */
  onLog?: (msg: string) => void;
}

interface ForwardResult {
  status: number;
  sessionId?: string;
  messages: string[];
}

async function postOnce(url: string, token: string, body: string, sessionId: string | undefined): Promise<ForwardResult> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const res = await fetch(url, { method: 'POST', headers, body });
  const sid = res.headers.get('mcp-session-id') ?? undefined;
  const ctype = res.headers.get('content-type') ?? '';
  const text = await res.text();
  const messages: string[] = [];
  if (res.status === 202 || res.status === 204 || text.length === 0) return { status: res.status, sessionId: sid, messages };
  if (ctype.includes('text/event-stream')) {
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n');
      if (data) messages.push(data);
    }
  } else {
    messages.push(text);
  }
  return { status: res.status, sessionId: sid, messages };
}

export async function runStdio(opts: StdioOptions): Promise<void> {
  const log = opts.onLog ?? (() => undefined);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let sessionId: string | undefined;
  let initRequest: string | undefined;
  let chain: Promise<void> = Promise.resolve();

  const writeLine = (line: string) => {
    process.stdout.write(line.endsWith('\n') ? line : line + '\n');
  };

  const rpcError = (id: unknown, code: number, message: string) =>
    JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

  const forward = async (line: string): Promise<void> => {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      writeLine(rpcError(null, -32700, 'Parse error'));
      return;
    }
    const method = typeof msg?.method === 'string' ? msg.method : undefined;
    const isInit = method === 'initialize';
    if (isInit) initRequest = line;
    try {
      let out = await postOnce(opts.url, opts.token, line, sessionId);
      if (isInit && out.sessionId) sessionId = out.sessionId;
      if (out.status === 404 && !isInit && sessionId && initRequest) {
        // Session expired server-side: re-initialize, then retry once.
        log('daemon session expired; re-initializing');
        sessionId = undefined;
        const initOut = await postOnce(opts.url, opts.token, initRequest, undefined);
        if (initOut.sessionId && initOut.status === 200) {
          sessionId = initOut.sessionId;
          out = await postOnce(opts.url, opts.token, line, sessionId);
        } else {
          log(`re-initialize failed with HTTP ${initOut.status}`);
          if (msg && typeof msg === 'object' && 'id' in msg) writeLine(rpcError(msg.id, -32001, 'MCP session expired and re-initialize failed'));
          return;
        }
      }
      if (out.messages.length > 0) {
        // Pass JSON-RPC responses through unchanged; plain HTTP error bodies
        // (auth failures, proxy errors) become JSON-RPC errors instead of
        // leaking non-RPC objects onto stdout.
        const rpcMessages: string[] = [];
        let errDetail: string | undefined;
        for (const m of out.messages) {
          try {
            const parsed = JSON.parse(m);
            if (parsed && parsed.jsonrpc === '2.0') {
              rpcMessages.push(m);
              continue;
            }
            errDetail = typeof parsed?.error?.message === 'string' ? parsed.error.message : typeof parsed?.message === 'string' ? parsed.message : m.slice(0, 200);
          } catch {
            errDetail = m.slice(0, 200);
          }
        }
        if (rpcMessages.length > 0) {
          for (const m of rpcMessages) writeLine(m);
          return;
        }
        if (msg && typeof msg === 'object' && 'id' in msg) {
          writeLine(rpcError(msg.id, -32000, `Daemon returned HTTP ${out.status}${errDetail ? `: ${errDetail}` : ''}`));
        }
        return;
      }
      if (out.status >= 400 && msg && typeof msg === 'object' && 'id' in msg) {
        writeLine(rpcError(msg.id, -32000, `Daemon returned HTTP ${out.status}`));
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(`request failed: ${message}`);
      if (msg && typeof msg === 'object' && 'id' in msg) {
        writeLine(rpcError(msg.id, -32000, `Cannot reach daemon at ${opts.url}: ${message}`));
      }
    }
  };

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    chain = chain.then(() => forward(trimmed));
  });
  await new Promise<void>((resolve) => {
    rl.on('close', () => {
      chain.then(() => resolve(), () => resolve());
    });
  });
}
