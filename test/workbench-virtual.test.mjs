import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer } from '../apps/local-server/src/server.ts';

test('virtual workspaces preserve database bindings across indexing and restart without local resources', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'cwm-virtual-'));
  const options = { parent, projectRoot: process.cwd(), settingsFile: path.join(parent, 'settings.json'), auth: false, watch: false };
  let app = await buildServer(options);
  const request = async (method, url, payload) => app.inject({ method, url: '/api' + url, payload });
  try {
    const req = (await request('POST', '/requirements', { key: 'REQ-VIRTUAL', title: 'Team work' })).json();
    const beforeFiles = fs.readdirSync(parent);
    const body = { name: 'Team Workspace', repositories: [{ alias: 'dayhandle-ms', branch: 'prod_zhh_20260904' }, { alias: 'supply-goods-ms', branch: 'prod_zhh_20260907' }] };
    const result = await request('POST', '/requirements/' + req.id + '/virtual-workspace', body);
    assert.equal(result.statusCode, 201, result.body);
    const ws = result.json().workspace;
    assert.equal(ws.kind, 'virtual'); assert.equal(ws.filePath, ''); assert.equal(ws.repositories.length, 2);
    assert.deepEqual(fs.readdirSync(parent), beforeFiles);
    app.workbench.contexts.current().reindex();
    assert.equal((await request('GET', '/requirements')).json()[0].repositoryCount, 2);
    assert.equal((await request('POST', '/launches', { workspaceId: ws.id, ide: 'vscode', agent: 'none' })).statusCode, 409);
    const version = (await request('POST', '/versions', { name: 'Virtual version', requirementIds: [req.id] })).json();
    assert.equal(version.repositories.length, 2);
    assert.deepEqual(version.repositories.find((r) => r.alias === 'dayhandle-ms').branches, ['prod_zhh_20260904']);
    const repo = (await request('GET', '/repositories/' + version.repositories[0].id)).json();
    assert.equal(repo.requirements[0].id, req.id);
    const audit = (await request('POST', '/versions/' + version.id + '/audits', {})).json();
    await app.workbench.contexts.current().queue.whenIdle();
    const job = (await request('GET', '/jobs/' + audit.jobId)).json();
    assert.equal(job.state, 'succeeded');
    assert.ok(job.result.findings.some((f) => f.kind === 'virtual_workspace'));
    assert.ok(!job.result.findings.some((f) => f.kind === 'missing_path'));
    const update = await request('POST', '/requirements/' + req.id + '/virtual-workspace', { ...body, repositories: [body.repositories[0], { ...body.repositories[0], branch: 'feature/second' }] });
    assert.equal(update.statusCode, 200); assert.equal(update.json().workspace.id, ws.id);
    assert.equal((await request('GET', '/requirements')).json()[0].repositoryCount, 1);
    assert.deepEqual((await request('GET', '/versions/' + version.id)).json().repositories[0].branches, ['feature/second', 'prod_zhh_20260904']);
    await app.close(); app = await buildServer(options);
    assert.equal((await request('GET', '/workspaces/' + ws.id)).json().kind, 'virtual');
    assert.equal((await request('GET', '/requirements/' + req.id)).json().workspace.repositories.length, 2);
    assert.deepEqual(app.workbench.contexts.current().db.pragma('foreign_key_check'), []);
  } finally { await app.close(); fs.rmSync(parent, { recursive: true, force: true }); }
});
