import { EventEmitter } from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApplication } from '../src/server.js';
import { Store } from '../src/db.js';
import { TtsService } from '../src/tts.js';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const documentUrl = 'https://example.feishu.cn/docx/doxcnAbCdEfGhIjKlMnOpQrStUv';

test('音频 API 生成章节清单、保护访问密钥并支持 Range 请求', async (t) => {
  const audioDir = await mkdtemp(resolve(rootDir, '.temp', 'audio-http-'));
  const store = new Store(':memory:');
  const document = store.createDocument({
    sourceUrl: documentUrl,
    sourceToken: 'doxcnAbCdEfGhIjKlMnOpQrStUv',
    sourceKind: 'docx',
  });
  store.saveSnapshot(document.id, {
    documentId: 'doxcnAbCdEfGhIjKlMnOpQrStUv',
    title: '音频测试',
    content: '引言\n第一章 正文\n这是用于测试的真实音频数据。',
    summary: '测试要点',
    summaryMode: 'local',
    revisionId: 1,
    sourceEditedAt: null,
  });
  const tts = new TtsService({
    enabled: true,
    modelPath: resolve(rootDir, 'package.json'),
    tokensPath: resolve(rootDir, 'package.json'),
    lexiconPath: resolve(rootDir, 'package.json'),
    audioDir,
  });
  tts.enginePromise = Promise.resolve({
    generateAsync: async ({ text }) => ({
      samples: new Float32Array(Math.max(6, text.length * 6)).map((_, index) => Math.sin(index / 4) * 0.2),
      sampleRate: 8000,
    }),
  });
  const app = createApplication({
    store,
    tts,
    config: {
      rootDir,
      publicBaseUrl: 'http://127.0.0.1:3000',
      pollMinutes: 5,
      feedToken: 'feed-secret',
      requestTimeoutMs: 1000,
      feishu: { appId: '', appSecret: '', apiBase: 'https://open.feishu.cn', authUrl: 'https://accounts.feishu.cn/oauth/v3/token' },
      tts: { autoGenerate: false },
    },
  });
  await new Promise((resolveListen) => app.server.listen(0, '127.0.0.1', resolveListen));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    app.server.closeAllConnections();
    await new Promise((resolveClose) => app.server.close(resolveClose));
    store.close();
    await rm(audioDir, { recursive: true, force: true });
  });

  const response = await fetch(`${base}/api/documents/${document.id}/audio`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'content', voice: '0', rate: 1 }),
  });
  assert.equal(response.status, 200);
  const manifest = await response.json();
  assert.equal(manifest.segments.length, 3);
  assert.equal(manifest.chapters.length, 2);
  assert.ok(manifest.totalDuration > 0);
  assert.ok(manifest.segments.every((segment) => segment.url.includes('key=feed-secret')));

  const audioUrl = new URL(manifest.segments[0].url, base);
  const unauthorized = await fetch(audioUrl);
  audioUrl.searchParams.delete('key');
  assert.equal((await fetch(audioUrl)).status, 401);
  audioUrl.searchParams.set('key', 'feed-secret');
  const range = await fetch(audioUrl, { headers: { Range: 'bytes=0-9' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-range')?.startsWith('bytes 0-9/'), true);
  const bytes = Buffer.from(await range.arrayBuffer());
  assert.equal(bytes.length, 10);
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');

  const summaryResponse = await fetch(`${base}/api/documents/${document.id}/audio`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'summary', rate: 1 }),
  });
  assert.equal(summaryResponse.status, 200);
  assert.equal((await summaryResponse.json()).segments[0].text, '测试要点');
});

test('文档变化后自动预生成音频并通过 SSE 广播就绪状态', async (t) => {
  const store = new Store(':memory:');
  const document = store.createDocument({
    sourceUrl: documentUrl,
    sourceToken: 'doxcnAbCdEfGhIjKlMnOpQrStUv',
    sourceKind: 'docx',
  });
  store.saveSnapshot(document.id, {
    documentId: 'doxcnAbCdEfGhIjKlMnOpQrStUv',
    title: '自动音频测试',
    content: '更新后的正文',
    summary: '更新后的要点',
    summaryMode: 'local',
    revisionId: 2,
    sourceEditedAt: null,
  });
  const current = store.getDocument(document.id);
  const syncService = new EventEmitter();
  syncService.syncingAll = false;
  const tts = new TtsService({
    enabled: true,
    modelPath: resolve(rootDir, 'package.json'),
    tokensPath: resolve(rootDir, 'package.json'),
    lexiconPath: resolve(rootDir, 'package.json'),
    audioDir: resolve(rootDir, '.temp'),
  });
  const calls = [];
  const audioService = {
    prepare(reading, options) {
      calls.push({ reading, options });
      return Promise.resolve({ totalDuration: 12.5 });
    },
  };
  const app = createApplication({
    store,
    syncService,
    tts,
    audioService,
    config: {
      rootDir,
      publicBaseUrl: 'http://127.0.0.1:3000',
      pollMinutes: 5,
      feedToken: '',
      requestTimeoutMs: 1000,
      feishu: { appId: '', appSecret: '', apiBase: 'https://open.feishu.cn', authUrl: 'https://accounts.feishu.cn/oauth/v3/token' },
      tts: { autoGenerate: true },
    },
  });
  await new Promise((resolveListen) => app.server.listen(0, '127.0.0.1', resolveListen));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  let reader;
  t.after(async () => {
    if (reader) await reader.cancel().catch(() => {});
    app.server.closeAllConnections();
    await new Promise((resolveClose) => app.server.close(resolveClose));
    store.close();
  });

  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.ttsConfigured, true);
  assert.equal(status.tts.autoGenerate, true);

  const eventsResponse = await fetch(`${base}/api/events`);
  reader = eventsResponse.body.getReader();
  await reader.read();
  const decoder = new TextDecoder();
  let buffer = '';
  async function readEvent(type) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split('\n\n');
      buffer = chunks.pop();
      for (const chunk of chunks) {
        const data = chunk.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).join('\n');
        if (!data) continue;
        const event = JSON.parse(data);
        if (event.type === type) return event;
      }
    }
    throw new Error(`等待 SSE 事件超时：${type}`);
  }

  syncService.emit('change', { type: 'document.updated', document: current, notifications: [] });
  const ready = await Promise.race([
    readEvent('audio.ready'),
    new Promise((_, reject) => {
      const timeout = setTimeout(() => reject(new Error('等待 audio.ready 超时')), 2000);
      timeout.unref();
    }),
  ]);
  assert.equal(ready.documentId, document.id);
  assert.equal(ready.contentHash, current.content_hash);
  assert.equal(ready.totalDuration, 12.5);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].reading.id, document.id);
  assert.deepEqual(calls[0].options, { mode: 'content', voice: '0', rate: 1 });
});
