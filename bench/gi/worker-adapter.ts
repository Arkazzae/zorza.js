import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';

type ErrorEvent = { readonly error: Error; readonly message: string };
type MessageListener = (event: { readonly data: unknown }) => void;
type ErrorListener = (event: ErrorEvent) => void;
type ReleaseReply = (change?: (reply: Float64Array) => void) => void;

/** A Node adapter can delay a real worker reply without changing the order of its actual computation. */
export class NodeGiPort {
  readonly worker = new Worker(new URL('./worker-node.ts', import.meta.url));
  readonly #messages = new Set<MessageListener>();
  readonly #errors = { error: new Set<ErrorListener>(), messageerror: new Set<ErrorListener>() };
  #hold?: (release: ReleaseReply) => void;

  constructor() {
    this.worker.on('message', data => {
      const hold = this.#hold;
      if (hold === undefined) this.#deliver(data);
      else {
        this.#hold = undefined;
        hold(change => {
          if (change !== undefined) {
            assert.ok(data instanceof Float64Array);
            change(data);
          }
          this.#deliver(data);
        });
      }
    });
    this.worker.on('error', error => this.#fail('error', error));
    this.worker.on('messageerror', error => this.#fail('messageerror', error));
    this.worker.on('exit', code => this.#fail('error', new Error(`GI worker exited (code ${code})`)));
  }

  postMessage(message: unknown, transfer: ArrayBuffer[]): void {
    this.worker.postMessage(message, transfer);
  }

  addEventListener(type: 'message', listener: MessageListener): void;
  addEventListener(type: 'error' | 'messageerror', listener: ErrorListener): void;
  addEventListener(type: 'message' | 'error' | 'messageerror', listener: MessageListener | ErrorListener): void {
    if (type === 'message') this.#messages.add(listener as MessageListener);
    else this.#errors[type].add(listener as ErrorListener);
  }

  removeEventListener(type: 'message', listener: MessageListener): void;
  removeEventListener(type: 'error' | 'messageerror', listener: ErrorListener): void;
  removeEventListener(type: 'message' | 'error' | 'messageerror', listener: MessageListener | ErrorListener): void {
    if (type === 'message') this.#messages.delete(listener as MessageListener);
    else this.#errors[type].delete(listener as ErrorListener);
  }

  holdNextReply(): Promise<ReleaseReply> {
    assert.equal(this.#hold, undefined);
    return new Promise(resolve => { this.#hold = resolve; });
  }

  async close(): Promise<void> {
    this.#messages.clear();
    this.#errors.error.clear();
    this.#errors.messageerror.clear();
    await this.worker.terminate();
  }

  #deliver(data: unknown): void {
    for (const listener of this.#messages) listener({ data });
  }

  #fail(type: 'error' | 'messageerror', reason: unknown): void {
    const error = reason instanceof Error ? reason : new Error(String(reason));
    for (const listener of this.#errors[type]) listener({ message: error.message, error });
  }
}
