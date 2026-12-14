const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const compiled = ts.transpileModule(fs.readFileSync('app/api/pilot/route.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const valid = { name: ' Amina ', email: 'AMINA@example.com', location: 'Yaba, Lagos', role: 'new', time: '30-60m', crops: 'Pepper', consent: true, website: '' };

function handler(env = {}, fetch = async () => new Response(null, { status: 204 })) {
  const context = { exports: {}, require, Buffer, URL, AbortSignal, process: { env: { NODE_ENV: 'test', ...env } }, fetch };
  vm.runInNewContext(compiled, context);
  return context.exports.POST;
}
function request(data = valid, headers = {}) {
  return new Request('https://furrow.example/api/pilot', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data),
  });
}

test('does not claim success when delivery is unconfigured', async () => {
  assert.equal((await handler()(request())).status, 503);
});
test('validates required fields, email, role, time, consent and lengths', async () => {
  for (const changes of [{ name: ' ' }, { email: 'broken' }, { location: '' }, { role: 'unknown' }, { role: 'farmer' }, { time: '' }, { time: 'forever' }, { consent: false }, { name: 'x'.repeat(101) }, { crops: 'x'.repeat(241) }]) {
    assert.equal((await handler()(request({ ...valid, ...changes }))).status, 400);
  }
});
test('circle interest is optional, and only a known answer is accepted', async () => {
  for (const circle of [undefined, '', 'join', 'host', 'maybe', 'no']) {
    assert.equal((await handler()(request({ ...valid, circle }))).status, 503, `${circle} passes validation (delivery is unconfigured here)`);
  }
  for (const circle of ['yes', 'JOIN', 'x'.repeat(40), 7, true]) {
    assert.equal((await handler()(request({ ...valid, circle }))).status, 400, `${String(circle).slice(0, 10)} is refused`);
  }
});
test('forwards the circle answer, and an empty one when it was skipped', async () => {
  const sent = [];
  const post = handler({ PILOT_WEBHOOK_URL: 'https://receiver.example/signup' }, async (url, options) => { sent.push(JSON.parse(options.body)); return new Response(null, { status: 204 }); });
  assert.equal((await post(request({ ...valid, circle: 'host' }))).status, 200);
  assert.equal((await post(request(valid))).status, 200);
  assert.equal(sent[0].circle, 'host');
  assert.equal(sent[1].circle, '');
});
test('rejects malformed JSON, oversized bodies, bots and cross-origin posts', async () => {
  const post = handler();
  assert.equal((await post(new Request('https://furrow.example/api/pilot', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' }))).status, 400);
  assert.equal((await post(request({ ...valid, crops: 'x'.repeat(9000) }))).status, 413);
  assert.equal((await post(request({ ...valid, website: 'spam.example' }))).status, 400);
  assert.equal((await post(request(valid, { origin: 'https://another.example' }))).status, 403);
  assert.equal((await post(request(valid, { 'Content-Type': 'text/plain' }))).status, 415);
});
test('forwards normalized fields and reports success only after delivery', async () => {
  let delivered;
  const post = handler({ PILOT_WEBHOOK_URL: 'https://receiver.example/signup', PILOT_WEBHOOK_TOKEN: 'test-token' }, async (url, options) => {
    delivered = JSON.parse(options.body);
    assert.equal(String(url), 'https://receiver.example/signup');
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    assert.equal(options.redirect, 'error');
    return new Response(null, { status: 204 });
  });
  const response = await post(request({ ...valid, unwanted: 'not forwarded' }, { origin: 'https://furrow.example' }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(delivered.email, 'amina@example.com');
  assert.equal(delivered.name, 'Amina');
  assert.equal(delivered.consent, true);
  assert.equal(delivered.time, '30-60m');
  assert.equal(delivered.unwanted, undefined);
  assert.ok(delivered.submittedAt);
});
test('handles rejected deliveries and network failures without false success', async () => {
  for (const send of [async () => new Response(null, { status: 500 }), async () => { throw new Error('timeout'); }]) {
    const post = handler({ PILOT_WEBHOOK_URL: 'https://receiver.example/signup' }, send);
    const response = await post(request());
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /couldn’t save/);
  }
});
