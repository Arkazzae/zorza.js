import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { Cdp } from '../../tools/cdp.ts';
import { watchSizeStart } from '../../tools/size.ts';

test('size counts requests through frame 30 and excludes later callbacks and timers', async () => {
  let listener: Parameters<Cdp['on']>[0];
  const pending: FrameRequestCallback[] = [];
  const page = {
    requestAnimationFrame(callback: FrameRequestCallback) { return pending.push(callback); },
    __size: { frames: 0 },
  };
  const request = (url: string, sessionId = 'app') => listener({ sessionId, method: 'Network.requestWillBeSent', params: { request: { url } } });
  const start = await watchSizeStart({
    on(fn) { listener = fn; return () => {}; },
    async send(method, params, sessionId) {
      assert.equal(sessionId, 'app');
      if (method === 'Runtime.addBinding') {
        const name = params!.name as string;
        Object.assign(page, { [name]() { listener({ method: 'Runtime.bindingCalled', sessionId, params: { name } }); } });
      } else if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        runInNewContext(params!.source as string, page);
      }
      return {};
    },
  }, 'app', 30);
  request('other.js', 'other');
  request('app.js');
  const draw = () => {
    page.requestAnimationFrame(draw); // Some engines queue the following frame before drawing this one.
    if (++page.__size.frames === 30) request('during30.js');
    if (page.__size.frames > 30) request('frame31.js');
  };
  page.requestAnimationFrame(draw);
  for (let i = 1; i <= 30; i++) {
    assert.equal(start.complete, false);
    pending.shift()!(i);
  }
  assert.equal(start.complete, true);
  request('timerAfter30.js');
  pending.shift()!(31);
  assert.equal(page.__size.frames, 30);
  assert.deepEqual(start.urls, ['app.js', 'during30.js']);
});

test('size rejects invalid frame counts before installing page code', async () => {
  for (const frames of [0, -1, 0.1, NaN, Infinity]) {
    const unused = () => assert.fail('invalid frame count reached DevTools');
    await assert.rejects(watchSizeStart({ on: unused, send: unused }, 'app', frames), /positive integer/);
  }
});
