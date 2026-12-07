import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/db.js';
import { SyncService } from '../src/sync.js';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sampleUrl = 'https://example.feishu.cn/docx/doxcnAbCdEfGhIjKlMnOpQrStUv';

function fixture(t) {
  mkdirSync(resolve(rootDir, '.temp'), { recursive: true });
  const directory = mkdtempSync(resolve(rootDir, '.temp', 'sync-test-'));
  const store = new Store(resolve(directory, 'test.db'));
  const snapshot = {
    documentId: 'doxcnAbCdEfGhIjKlMnOpQrStUv', title: '项目周报', content: '第一周正文', revisionId: 1, sourceEditedAt: null,
  };
  const notifications = [];
  const client = { fetchDocument: async () => ({ ...snapshot }) };
  const notifier = { notifyUpdate: async (document) => { notifications.push(document); return [{ ok: true }]; } };
  const service = new SyncService({ store, client, notifier, baseUrl: 'http://127.0.0.1:3000' });
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { store, snapshot, notifications, service };
}

test('首次收录不推送，内容未变不新增版本', async (t) => {
  const { store, snapshot, notifications, service } = fixture(t);
  const added = await service.addDocument(sampleUrl);
  assert.equal(added.result.status, 'added');
  assert.equal(added.document.title, '项目周报');
  assert.equal(store.listVersions(added.document.id).length, 1);
  assert.equal(notifications.length, 0);

  const unchanged = await service.syncDocument(added.document.id);
  assert.equal(unchanged.status, 'unchanged');
  assert.equal(store.listVersions(added.document.id).length, 1);

  snapshot.content = '第二周正文';
  snapshot.revisionId = 2;
  const updated = await service.syncDocument(added.document.id);
  assert.equal(updated.status, 'updated');
  assert.equal(store.listVersions(added.document.id).length, 2);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].content, '第二周正文');

  await service.syncDocument(added.document.id);
  assert.equal(store.listVersions(added.document.id).length, 2);
  assert.equal(notifications.length, 1);
});

test('标题变化也会生成版本，历史正文仍可读取', async (t) => {
  const { store, snapshot, service } = fixture(t);
  const { document } = await service.addDocument(sampleUrl);
  const originalVersion = store.listVersions(document.id)[0];
  snapshot.title = '项目周报（新标题）';
  snapshot.content = '新的正文';
  const result = await service.syncDocument(document.id);
  assert.equal(result.status, 'updated');
  assert.equal(store.getDocument(document.id).title, '项目周报（新标题）');
  assert.equal(store.getVersion(document.id, originalVersion.id).content, '第一周正文');
  assert.equal(store.listFeedItems({ documentId: document.id }).length, 2);
});

test('首次收录可配置为推送，抓取异常保留订阅并记录错误', async (t) => {
  const { store, snapshot, notifications, service } = fixture(t);
  service.notifyOnFirstSync = true;
  const { document } = await service.addDocument(sampleUrl);
  assert.equal(notifications.length, 1);
  snapshot.title = '不会读取到的标题';
  service.client.fetchDocument = async () => { throw new Error('模拟权限不足'); };
  const failed = await service.syncDocument(document.id);
  assert.equal(failed.status, 'error');
  assert.match(store.getDocument(document.id).last_error, /模拟权限不足/);
  assert.equal(store.getDocument(document.id).title, '项目周报');
});

test('重复链接返回冲突，暂停后不进入全量同步', async (t) => {
  const { store, service } = fixture(t);
  const { document } = await service.addDocument(sampleUrl);
  await assert.rejects(service.addDocument(`${sampleUrl}?from=copy`), (error) => error.status === 409);
  store.setActive(document.id, false);
  const result = await service.syncAll();
  assert.equal(result.results.length, 0);
});
