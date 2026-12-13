import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const page = '<button onclick="document.querySelector(\'output\').textContent=\'Done\'">Run test</button><output>Waiting</output>';
const server = createServer((request, response) => {
  if (request.url === '/health') {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"status":"ok"}');
  } else {
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end(page);
  }
});
server.listen(0, '127.0.0.1');
try {
  await once(server, 'listening');
  const address = 'http://127.0.0.1:' + server.address().port;
  if (process.argv[2] === 'http') {
    const response = await fetch(address + '/health');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ok' });
  } else if (process.argv[2] === 'browser') {
    const stage = process.env.VERIFICATION_STAGED_INPUTS;
    const { chromium } = createRequire(join(stage, 'fixture.cjs'))('playwright-core');
    const browser = await chromium.launch({ executablePath: join(stage, 'chromium', 'chrome'), headless: true,
      args: ['--disable-dev-shm-usage'], chromiumSandbox: false });
    try {
      const tab = await browser.newPage();
      await tab.goto(address);
      await tab.getByRole('button', { name: 'Run test' }).click();
      assert.equal(await tab.locator('output').innerText(), 'Done');
    } finally { await browser.close(); }
  } else throw new Error('Select http or browser.');
  console.log('Loopback fixture passed:', process.argv[2]);
} finally { server.close(); }
