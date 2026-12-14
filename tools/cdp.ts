import type { ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

interface CdpEvent {
  method: string;
  sessionId?: string;
  params: Record<string, any>;
}

interface CdpReply {
  id: number;
  result?: Record<string, any>;
  error?: { message: string };
}

interface PendingCommand {
  method: string;
  timer?: ReturnType<typeof setTimeout>;
  resolve(value: Record<string, any>): void;
  reject(error: Error): void;
}

export class Cdp {
  private socket: WebSocket;
  private nextId = 0;
  private pending = new Map<number, PendingCommand>();
  private listeners = new Set<(event: CdpEvent) => void>();

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.onmessage = event => {
      const message = JSON.parse(String(event.data)) as CdpReply | CdpEvent;
      if ('id' in message) {
        const request = this.pending.get(message.id);
        if (!request) return;
        this.pending.delete(message.id);
        clearTimeout(request.timer);
        if (message.error) request.reject(new Error(`${request.method}: ${message.error.message}`));
        else request.resolve(message.result ?? {});
      } else {
        for (const listener of this.listeners) listener(message);
      }
    };
    socket.onclose = () => {
      for (const request of this.pending.values()) {
        clearTimeout(request.timer);
        request.reject(new Error(`${request.method}: DevTools connection closed`));
      }
      this.pending.clear();
      this.listeners.clear();
    };
  }

  static connect(url: string, signal?: AbortSignal): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const socket = new WebSocket(url);
      function abort(): void {
        socket.close();
        reject(signal?.reason);
      }
      function failed(): void {
        signal?.removeEventListener('abort', abort);
        reject(new Error(`cannot connect to DevTools at ${url}`));
      }
      signal?.addEventListener('abort', abort, { once: true });
      socket.onopen = () => {
        signal?.removeEventListener('abort', abort);
        resolve(new Cdp(socket));
      };
      socket.onerror = failed;
      socket.onclose = failed;
    });
  }

  async send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs?: number): Promise<Record<string, any>> {
    if (this.socket.readyState !== WebSocket.OPEN) throw new Error(`${method}: DevTools connection closed`);
    const id = ++this.nextId;
    this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => {
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no DevTools reply within ${timeoutMs} ms`));
      }, timeoutMs).unref();
      this.pending.set(id, { method, timer, resolve, reject });
    });
  }

  on(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Closes the connection only: a browser this process did not start keeps running. */
  close(): void {
    this.socket.close();
  }
}

/** Chrome writes its debugger port and browser WebSocket path into the new profile. */
export async function connectToChrome(proc: ChildProcess, profile: string): Promise<{ cdp: Cdp; stderr: () => string }> {
  let spawnError: Error | undefined;
  proc.once('error', error => { spawnError = error; });
  let stderr = '';
  proc.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-20000); });
  const portFile = join(profile, 'DevToolsActivePort');
  for (let attempt = 0; attempt < 300; attempt++) {
    if (spawnError || proc.exitCode !== null || proc.signalCode !== null) break;
    const endpoint = await readFile(portFile, 'utf8').catch(() => '');
    const [port, path] = endpoint.trim().split('\n');
    if (port && path) return { cdp: await Cdp.connect(`ws://127.0.0.1:${port}${path}`), stderr: () => stderr };
    await sleep(50);
  }
  throw new Error(`Chrome did not start (${proc.spawnfile})\n${spawnError?.message ?? stderr}`);
}
