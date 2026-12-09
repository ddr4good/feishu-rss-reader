import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApplication } from '../src/server.js';
import { Store } from '../src/db.js';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const documentUrl = 'https://example.feishu.cn/docx/doxcnAbCdEfGhIjKlMnOpQrStUv';

test('HTTP 端到端：收录、详情、更新、RSS、SSE、设置与删除', async (t) => {
  const snapshot = {
    documentId: 'doxcnAbCdEfGhIjKlMnOpQrStUv', title: '集成测试文档', content: '初始正文', revisionId: 1, sourceEditedAt: null,
  };
  const pushed = [];
  const app = createApplication({
    store: new Store(':memory:'),
    config: {
      rootDir,
      host: '127.0.0.1', port: 0, publicBaseUrl: 'http://127.0.0.1:3000', pollMinutes: 5,
      feedToken: 'feed-secret', notifyOnFirstSync: false, requestTimeoutMs: 1000,
      feishu: { appId: 'cli_test', appSecret: 'secret', apiBase: 'https://open.feishu.cn', authUrl: 'https://accounts.feishu.cn/oauth/v3/token' },
    },
    client: { fetchDocument: async () => ({ ...snapshot }) },
    notifier: {
      status: () => ({ feishuBot: false, genericWebhook: false }),
      notifyUpdate: async (document) => { pushed.push(document); return []; },
      sendTest: async (channel) => ({ channel, ok: true }),
    },
  });
  await new Promise((resolveListen) => app.server.listen(0, '127.0.0.1', resolveListen));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    app.stopScheduler();
    app.server.closeAllConnections();
    await new Promise((resolveClose) => app.server.close(resolveClose));
    app.store.close();
  });

  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /飞书听读/);

  const unauthorizedFeed = await fetch(`${base}/rss.xml`);
  assert.equal(unauthorizedFeed.status, 401);

  const addResponse = await fetch(`${base}/api/documents`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: `${documentUrl}?from=test` }),
  });
  assert.equal(addResponse.status, 201);
  const added = await addResponse.json();
  const id = added.document.id;
  assert.equal(added.result.status, 'added');
  assert.equal(added.document.title, '集成测试文档');
  assert.equal(pushed.length, 0);

  const detailResponse = await fetch(`${base}/api/documents/${id}`);
  const detail = await detailResponse.json();
  assert.equal(detail.reading.content, '初始正文');
  assert.equal(detail.versions.length, 1);
  assert.equal(detail.document.content, undefined);

  const sseResponse = await fetch(`${base}/api/events`);
  assert.equal(sseResponse.status, 200);
  const reader = sseResponse.body.getReader();
  const decoder = new TextDecoder();
  const connected = await reader.read();
  assert.match(decoder.decode(connected.value), /connected/);

  snapshot.content = '更新后的正文';
  snapshot.revisionId = 2;
  const refreshResponse = await fetch(`${base}/api/documents/${id}/refresh`, { method: 'POST' });
  assert.equal(refreshResponse.status, 200);
  assert.equal((await refreshResponse.json()).status, 'updated');
  const eventChunk = await reader.read();
  assert.match(decoder.decode(eventChunk.value), /document.updated/);
  await reader.cancel();
  assert.equal(pushed.length, 1);

  const feedResponse = await fetch(`${base}/rss.xml?key=feed-secret`);
  const feed = await feedResponse.text();
  assert.equal(feedResponse.status, 200);
  assert.match(feedResponse.headers.get('content-type'), /application\/rss\+xml/);
  assert.equal((feed.match(/<item>/g) || []).length, 2);
  assert.match(feed, /更新后的正文/);

  const singleFeed = await fetch(`${base}/rss/${id}.xml?key=feed-secret`);
  assert.match(await singleFeed.text(), /集成测试文档 · 飞书听读/);

  const historyResponse = await fetch(`${base}/api/documents/${id}?version=${detail.versions[0].id}`);
  assert.equal((await historyResponse.json()).reading.content, '初始正文');

  const settingsResponse = await fetch(`${base}/api/settings`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pollMinutes: 10 }),
  });
  assert.equal((await settingsResponse.json()).pollMinutes, 10);
  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.pollMinutes, 10);
  assert.equal(status.feishuConfigured, true);
  assert.match(status.allRssUrl, /key=feed-secret/);

  const invalidSettings = await fetch(`${base}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pollMinutes: 20, contentFilterRules: '/[/' }),
  });
  assert.equal(invalidSettings.status, 400);
  assert.match((await invalidSettings.json()).error, /过滤规则第 1 条无效/);
  assert.equal((await (await fetch(`${base}/api/status`)).json()).pollMinutes, 10);

  const pauseResponse = await fetch(`${base}/api/documents/${id}/active`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ active: false }),
  });
  assert.equal((await pauseResponse.json()).document.is_active, false);

  const deleteResponse = await fetch(`${base}/api/documents/${id}`, { method: 'DELETE' });
  assert.equal(deleteResponse.status, 200);
  assert.equal((await fetch(`${base}/api/documents/${id}`)).status, 404);
});
