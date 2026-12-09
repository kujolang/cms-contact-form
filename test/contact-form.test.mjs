import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

test('browser submit bounds the request and restores the button after a timeout', async () => {
  let Component;
  let submit;
  let requestSignal;
  let duration;
  const controller = new AbortController();
  const button = { disabled: false };
  const status = { textContent: '' };
  const form = {
    reportValidity: () => true,
    addEventListener: (event, listener) => { submit = listener; },
    reset: () => assert.fail('A timed-out submission must preserve the form'),
  };
  class HTMLElement {
    getAttribute() { return null; }
    querySelector(selector) {
      return { form, button, '[role="status"]': status }[selector];
    }
  }
  const source = readFileSync(new URL('../src/contact-form.js', import.meta.url), 'utf8');
  runInNewContext(source, {
    HTMLElement,
    customElements: { get: () => undefined, define: (name, constructor) => { Component = constructor; } },
    FormData: class { entries() { return []; } },
    AbortSignal: { timeout: (milliseconds) => { duration = milliseconds; return controller.signal; } },
    fetch: async (url, options) => {
      requestSignal = options.signal;
      controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
      options.signal?.throwIfAborted();
    },
    Error,
  });
  new Component().connectedCallback();
  await submit({ preventDefault() {} });
  assert.equal(duration, 30_000);
  assert.equal(requestSignal, controller.signal);
  assert.equal(status.textContent, 'The request timed out. Your message may have been received.');
  assert.equal(button.disabled, false);
});
