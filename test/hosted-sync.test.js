import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { DocumentProcessor } from '../src/processor.js';
import { addHostedSubscription } from '../src/hosted-state.js';
import { readHostedState, syncHostedDocuments, writeHostedState } from '../src/hosted-sync.js';

const url = 'https://example.feishu.cn/docx/doxcnAbCdEfGhIjKlMnOpQrStUv';

function processor() {
  return new DocumentProcessor({ filterEnabled: false });
}

test('托管同步支持官方接口失败后的 Cookie 降级，并持久化状态', async (t) => {
  const state = { schemaVersion: 1, documents: [] };
  let cookieCalls = 0;
  const result = await syncHostedDocuments(state, {
    submittedUrl: url,
    now: '2026-01-01T00:00:00Z',
    processor: processor(),
    client: { fetchDocument: async () => { throw new Error('official unavailable'); } },
    cookieClient: {
      fetchDocument: async () => {
        cookieCalls += 1;
        return { title: '降级读取', content: '正文。', revisionId: 0 };
      },
    },
  });
  assert.equal(cookieCalls, 1);
  assert.equal(result.results[0].status, 'added');
  assert.equal(state.documents[0].versions[0].summaryMode, 'local');

  const temporary = await mkdtemp(resolve(tmpdir(), 'hosted-state-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const filePath = resolve(temporary, 'nested', 'hosted.json');
  await writeHostedState(filePath, state);
  const restored = await readHostedState(filePath);
  assert.equal(restored.documents[0].title, '降级读取');
  assert.match(await readFile(filePath, 'utf8'), /降级读取/);
});

test('单篇失败保留可读错误并继续检查其他文档', async () => {
  const state = { schemaVersion: 1, documents: [] };
  addHostedSubscription(state, url, '2026-01-01T00:00:00Z');
  const second = addHostedSubscription(state, 'https://example.feishu.cn/wiki/anotherToken123', '2026-01-01T00:00:00Z').document;
  const result = await syncHostedDocuments(state, {
    processor: processor(),
    client: {
      fetchDocument: async (document) => {
        if (document.id !== second.id) throw new Error('mock failure');
        return { title: '成功文档', content: '成功正文。' };
      },
    },
  });
  assert.equal(result.results.filter((item) => item.status === 'error').length, 1);
  assert.equal(result.results.filter((item) => item.status === 'added').length, 1);
  assert.equal(second.versions.length, 1);
  assert.match(state.documents[0].lastError, /mock failure/);
});

test('相同错误重复出现时不因检查时间改写状态', async () => {
  const state = { schemaVersion: 1, documents: [] };
  addHostedSubscription(state, url, '2026-01-01T00:00:00Z');
  const options = {
    processor: processor(),
    client: { fetchDocument: async () => { throw new Error('persistent failure'); } },
  };
  await syncHostedDocuments(state, { ...options, now: '2026-01-02T00:00:00Z' });
  const original = JSON.stringify(state.documents[0]);
  const checkedAt = state.documents[0].lastCheckedAt;

  const repeated = await syncHostedDocuments(state, { ...options, now: '2026-01-03T00:00:00Z' });
  assert.equal(repeated.results[0].status, 'error');
  assert.equal(repeated.results[0].error, 'persistent failure');
  assert.equal(JSON.stringify(state.documents[0]), original);
  assert.equal(state.documents[0].lastCheckedAt, checkedAt);
});
