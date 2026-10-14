import test from 'node:test';
import assert from 'node:assert/strict';
import { api, bootstrapSession } from '../apps/web/src/api.ts';

const expired = () => Response.json({ code: 'UNAUTHORIZED', error: '本地会话尚未建立' }, { status: 401 });
function browser(t, href) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousHistory = Object.getOwnPropertyDescriptor(globalThis, 'history');
  let replaced;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { href } } });
  Object.defineProperty(globalThis, 'history', { configurable: true, value: { replaceState: (_state, _unused, url) => { replaced = url; } } });
  t.after(() => {
    for (const [key, original] of [['window', previousWindow], ['history', previousHistory]]) {
      if (original) Object.defineProperty(globalThis, key, original); else delete globalThis[key];
    }
  });
  return () => replaced;
}

test('plain settings URL establishes a session automatically', async t => {
  browser(t, 'http://127.0.0.1:46321/settings');
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls++;
    if(url === '/api/health')return Response.json({mode:'local'});
    assert.equal(url, '/api/session'); assert.equal(init.method, 'POST');
    assert.equal(init.credentials, 'same-origin'); assert.equal(init.headers['X-Workbench-Session'], 'recover');
    return Response.json({ ok: true });
  });
  await bootstrapSession(); assert.equal(calls, 2);
});

test('expired startup links recover and remove only the bootstrap query parameter', async t => {
  const replaced = browser(t, 'http://127.0.0.1:46321/settings?bootstrap=old&tab=tools#paths');
  const urls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url);
    return url === '/api/bootstrap' ? Response.json({ error: 'expired' }, { status: 401 }) : Response.json({ ok: true });
  });
  await bootstrapSession();
  assert.deepEqual(urls, ['/api/health', '/api/bootstrap', '/api/session']);
  assert.equal(replaced(), '/settings?tab=tools#paths');
});

test('concurrent expired reads and writes share one recovery and replay each request once', async t => {
  let recovered = false, recoveries = 0, writes = 0;
  const attempts = new Map();
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === '/api/session') {
      recoveries++;
      await new Promise(resolve => setTimeout(resolve, 5));
      recovered = true; return Response.json({ ok: true });
    }
    attempts.set(url, (attempts.get(url) || 0) + 1);
    if (!recovered) return expired();
    if (init.method === 'POST') { writes++; assert.equal(init.body, '{"title":"new"}'); }
    return Response.json({ ok: true });
  });
  const results = await Promise.all([
    api('/settings'), api('/workspaces'), api('/requirements', { method: 'POST', body: '{"title":"new"}' }),
  ]);
  assert.equal(recoveries, 1); assert.equal(writes, 1);
  assert.deepEqual([...attempts.values()], [2, 2, 2]);
  assert.deepEqual(results, [{ ok: true }, { ok: true }, { ok: true }]);
});

test('late unauthorized response uses the session already recovered by another request', async t => {
  let recoveries = 0, releaseLate;
  const late = new Promise(resolve => { releaseLate = resolve; });
  const attempts = new Map();
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === '/api/session') { recoveries++; return Response.json({ ok: true }); }
    const count = (attempts.get(url) || 0) + 1; attempts.set(url, count);
    if (count === 1) { if (url === '/api/slow') await late; return expired(); }
    return Response.json({ ok: true });
  });
  const slow = api('/slow'); await api('/fast'); releaseLate(); await slow;
  assert.equal(recoveries, 1);
});

test('failed recovery does not replay writes and later requests can try recovery again', async t => {
  let recoveries = 0, writes = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === '/api/session') { recoveries++; return Response.json({}, { status: 403 }); }
    writes++; return expired();
  });
  await assert.rejects(api('/requirements', { method: 'POST', body: '{}' }), /无法恢复本地连接/);
  await assert.rejects(api('/requirements', { method: 'POST', body: '{}' }), /无法恢复本地连接/);
  assert.equal(recoveries, 2); assert.equal(writes, 2);
});

test('a repeated 401 stops after one replay; unrelated errors do not trigger recovery', async t => {
  let recoveries = 0, requests = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === '/api/session') { recoveries++; return Response.json({ ok: true }); }
    requests++; return expired();
  });
  await assert.rejects(api('/settings'), /本地会话尚未建立/);
  assert.equal(recoveries, 1); assert.equal(requests, 2);
  for (const status of [400, 403, 500]) {
    t.mock.method(globalThis, 'fetch', async url => {
      assert.equal(url, '/api/settings');
      return Response.json({ error: 'original error' }, { status });
    });
    await assert.rejects(api('/settings'), /original error/);
  }
});


test('shared mode uses account authentication and never recovers a global local session',async t=>{
  browser(t,'https://work.example/workspaces');
  const urls=[];
  let events=0;window.dispatchEvent=()=>{events++;};
  t.mock.method(globalThis,'fetch',async url=>{urls.push(url);return url==='/api/health'?Response.json({mode:'shared'}):Response.json({code:'LOGIN_REQUIRED',error:'请登录'},{status:401});});
  await bootstrapSession();await assert.rejects(api('/settings'),/请登录/);
  assert.deepEqual(urls,['/api/health','/api/settings']);assert.equal(events,1);
});
