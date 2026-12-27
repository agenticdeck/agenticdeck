import type { Readable, Writable } from 'node:stream';

/**
 * JSON-RPC 2.0 with the `Content-Length` framing of the Language Server Protocol,
 * over any pair of streams (a server's stdio, or one TCP socket for Godot).
 */

export interface RpcMessage {
  jsonrpc?: '2.0';
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

export function encodeMessage(message: RpcMessage): Buffer {
  const body = Buffer.from(JSON.stringify({ ...message, jsonrpc: '2.0' }), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]);
}

/** Splits a byte stream back into messages; chunks may cut headers or bodies anywhere. */
export class MessageDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): RpcMessage[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const out: RpcMessage[] = [];
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) break;
      const match = /content-length:\s*(\d+)/i.exec(this.buffer.subarray(0, headerEnd).toString('ascii'));
      if (!match) {
        // Stray output on stdout (a banner or log line): skip past it
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const start = headerEnd + 4;
      const end = start + Number(match[1]);
      if (this.buffer.length < end) break;
      const body = this.buffer.subarray(start, end).toString('utf8');
      this.buffer = this.buffer.subarray(end);
      try {
        out.push(JSON.parse(body) as RpcMessage);
      } catch {
        // Ignore a malformed body; the framing stays in sync
      }
    }
    return out;
  }
}

export class JsonRpcConnection {
  private readonly decoder = new MessageDecoder();
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private nextId = 1;
  private closed = false;

  onNotification: (method: string, params: unknown) => void = () => {};
  /** Answers a request from the server; `undefined` replies "method not found". */
  onRequest: (method: string, params: unknown) => unknown = () => undefined;

  constructor(
    input: Readable,
    private readonly output: Writable
  ) {
    input.on('data', (chunk: Buffer) => {
      for (const message of this.decoder.push(chunk)) this.handle(message);
    });
    input.on('error', () => this.close());
    input.on('close', () => this.close());
    output.on('error', () => this.close());
  }

  get isClosed(): boolean {
    return this.closed;
  }

  request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('language server connection closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`language server did not answer "${method}" in ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ method, params });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error('language server connection closed'));
    }
    this.pending.clear();
  }

  private send(message: RpcMessage): void {
    if (this.closed || this.output.destroyed) return;
    this.output.write(encodeMessage(message));
  }

  private handle(message: RpcMessage): void {
    if (message.method) {
      if (message.id === undefined || message.id === null) {
        this.onNotification(message.method, message.params);
        return;
      }
      const result = this.onRequest(message.method, message.params);
      this.send(
        result === undefined
          ? { id: message.id, error: { code: -32601, message: 'Method not found' } }
          : { id: message.id, result }
      );
      return;
    }
    const waiting = this.pending.get(Number(message.id));
    if (!waiting) return;
    this.pending.delete(Number(message.id));
    clearTimeout(waiting.timer);
    if (message.error) waiting.reject(new Error(message.error.message));
    else waiting.resolve(message.result);
  }
}
