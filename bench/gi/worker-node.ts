import { parentPort } from 'node:worker_threads';
import { serveDiffuseGi } from '../../src/gi/worker.ts';

const port = parentPort!;
serveDiffuseGi({
  postMessage: (message, transfer) => port.postMessage(message, transfer),
  addEventListener: (_type, listener) => port.on('message', data => listener({ data })),
});
