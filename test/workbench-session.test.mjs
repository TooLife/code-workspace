import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer } from '../apps/local-server/src/server.ts';

const headers = { host: '127.0.0.1:46321', origin: 'http://127.0.0.1:46321', 'sec-fetch-site': 'same-origin', 'x-workbench-session': 'recover' };
function fixture(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'cwm-session-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  return { parent, projectRoot: process.cwd(), settingsFile: path.join(parent, 'settings.json'), watch: false };
}

test('same-origin page establishes a session without a startup token and recovers after restart', async t => {
  const options = fixture(t);
  let app = await buildServer(options);
  try {
    assert.equal((await app.inject({ url: '/api/settings' })).statusCode, 401);
    const recovery = await app.inject({ method: 'POST', url: '/api/session', headers, payload: {} });
    assert.equal(recovery.statusCode, 200, recovery.body);
    assert.equal(recovery.headers['cache-control'], 'no-store');
    assert.match(recovery.headers['set-cookie'], /HttpOnly/);
    assert.match(recovery.headers['set-cookie'], /SameSite=Strict/i);
    const cookie = recovery.headers['set-cookie'].split(';')[0];
    assert.equal((await app.inject({ url: '/api/settings', headers: { cookie } })).statusCode, 200);
    await app.close(); app = await buildServer(options);
    assert.equal((await app.inject({ url: '/api/settings', headers: { cookie } })).statusCode, 401);
    const renewed = await app.inject({ method: 'POST', url: '/api/session', headers: { ...headers, cookie }, payload: {} });
    assert.equal(renewed.statusCode, 200);
    const nextCookie = renewed.headers['set-cookie'].split(';')[0];
    assert.notEqual(nextCookie, cookie);
    assert.equal((await app.inject({ url: '/api/settings', headers: { cookie: nextCookie } })).statusCode, 200);
  } finally { await app.close(); }
});

test('session recovery rejects cross-origin, cross-site, headerless and non-loopback requests', async t => {
  const app = await buildServer(fixture(t));
  try {
    const attempts = [
      { headers: {} },
      { headers: { ...headers, origin: 'https://evil.example' } },
      { headers: { ...headers, origin: 'http://127.0.0.1:9999' } },
      { headers: { ...headers, origin: 'http://localhost:46321' } },
      { headers: { ...headers, origin: 'null' } },
      { headers: { ...headers, 'sec-fetch-site': 'cross-site' } },
      { headers: { ...headers, 'sec-fetch-site': 'same-site' } },
      { headers: { ...headers, 'x-workbench-session': 'invalid' } },
      { headers, remoteAddress: '192.168.1.20' },
      { headers: { ...headers, host: 'evil.example', origin: 'http://evil.example' } },
    ];
    for (const attempt of attempts) {
      const result = await app.inject({ method: 'POST', url: '/api/session', payload: {}, ...attempt });
      assert.equal(result.statusCode, 403, JSON.stringify(attempt));
      assert.equal(result.headers['set-cookie'], undefined);
    }
    assert.equal((await app.inject({ method: 'GET', url: '/api/session', headers })).statusCode, 401);
    const forged = await app.inject({ method: 'POST', url: '/api/requirements', payload: { key: 'UNAUTH', title: 'must not write' } });
    assert.equal(forged.statusCode, 401);
    assert.equal(app.workbench.contexts.current().db.prepare('SELECT COUNT(*) AS count FROM requirements').get().count, 0);
  } finally { await app.close(); }
});

test('same-origin development proxy and existing bootstrap links remain supported', async t => {
  const app = await buildServer({ ...fixture(t), token: 'test-bootstrap' });
  try {
    const proxy = await app.inject({ method: 'POST', url: '/api/session', headers: { ...headers, host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173' }, payload: {} });
    assert.equal(proxy.statusCode, 200, proxy.body);
    const bootstrap = await app.inject({ method: 'POST', url: '/api/bootstrap', payload: { token: 'test-bootstrap' } });
    assert.equal(bootstrap.statusCode, 200);
    assert.ok(bootstrap.headers['set-cookie']);
  } finally { await app.close(); }
});
