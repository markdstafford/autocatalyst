import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sandboxDenial } from './sandbox-policy-probe.mjs';

test('recognizes sandbox-specific responses and macOS permission failures', () => {
  assert.equal(sandboxDenial({ exit: 0, status: '403',
    diagnostic: 'Network access was denied by the Codex sandbox network proxy.' }), 'codex-managed-network');
  assert.equal(sandboxDenial({ exit: 0, status: '403',
    diagnostic: 'Destination blocked by Claude Code sandbox policy' }), 'sandbox-network-policy');
  assert.equal(sandboxDenial({ exit: 55, status: '000',
    diagnostic: 'Send failure: Operation not permitted' }), 'macos-socket-permission');
  assert.equal(sandboxDenial({ exit: 56, status: '000', connectStatus: '403' }), 'proxy-connect-policy');
});

test('does not turn DNS, timeouts, generic HTTP errors, or a successful request into denial evidence', () => {
  for (const result of [
    { exit: 5, status: '000', diagnostic: 'Could not resolve proxy' },
    { exit: 6, status: '000', diagnostic: 'Could not resolve host' },
    { exit: 28, status: '000', diagnostic: 'Operation timed out', connectStatus: '403' },
    { exit: 0, status: '403', diagnostic: 'Forbidden' },
    { exit: 0, status: '200', diagnostic: 'Network access was denied by the Codex sandbox network proxy.' }
  ]) assert.equal(sandboxDenial(result), undefined);
});
