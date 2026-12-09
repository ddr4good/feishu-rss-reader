import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/db.js';
import { DocumentProcessor } from '../src/processor.js';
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

test('相同正文的 AI 临时失败会重试，成功后不新增重复版本', async (t) => {
  const { store, service } = fixture(t);
  let attempts = 0;
  service.processor = new DocumentProcessor({
    filterEnabled: false,
    summarizer: {
      enabled: true,
      model: 'summary-test',
      endpoint: 'http://127.0.0.1/summary',
      summarize: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('模拟临时失败');
        return { text: '- AI 摘要成功', mode: 'ai' };
      },
    },
  });
  const { document } = await service.addDocument(sampleUrl);
  assert.equal(store.getDocument(document.id).summary_mode, 'local');
  assert.ok(store.getDocument(document.id).processing_warnings.some((warning) => /AI 摘要失败/.test(warning)));

  const retried = await service.syncDocument(document.id);
  assert.equal(retried.status, 'unchanged');
  assert.equal(attempts, 2);
  assert.equal(store.getDocument(document.id).summary_mode, 'ai');
  assert.equal(store.getDocument(document.id).summary, '- AI 摘要成功');
  assert.deepEqual(store.getDocument(document.id).processing_warnings, []);
  assert.equal(store.listVersions(document.id).length, 1);
  assert.equal(store.listVersions(document.id)[0].summary, '- AI 摘要成功');

  await service.syncDocument(document.id);
  assert.equal(attempts, 2);
});

test('正文从 A 到 B 再恢复 A 时保留三个独立版本', async (t) => {
  const { store, snapshot, notifications, service } = fixture(t);
  const originalContent = snapshot.content;
  const { document } = await service.addDocument(sampleUrl);
  snapshot.content = '第二周正文';
  snapshot.revisionId = 2;
  await service.syncDocument(document.id);
  snapshot.content = originalContent;
  snapshot.revisionId = 3;
  const restored = await service.syncDocument(document.id);

  assert.equal(restored.status, 'updated');
  const versions = store.listVersions(document.id, { includeContent: true });
  assert.equal(versions.length, 3);
  assert.deepEqual(versions.map((version) => version.content), [originalContent, '第二周正文', originalContent]);
  assert.equal(new Set(versions.map((version) => version.id)).size, 3);
  assert.equal(notifications.length, 2);
  assert.equal(store.listFeedItems({ documentId: document.id }).length, 3);
});

test('设置批量保存失败时回滚全部修改', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.setSettings({ pollMinutes: 5, contentFilterRules: '旧规则' });
  const setSetting = store.setSetting.bind(store);
  store.setSetting = (key, value) => {
    if (key === 'contentFilterRules') throw new Error('模拟第二条设置写入失败');
    setSetting(key, value);
  };
  assert.throws(() => store.setSettings({ pollMinutes: 20, contentFilterRules: '新规则' }), /模拟第二条/);
  assert.equal(store.getSetting('pollMinutes'), '5');
  assert.equal(store.getSetting('contentFilterRules'), '旧规则');
});

test('旧版唯一约束数据库迁移后保留历史并允许相同正文的新版本', (t) => {
  mkdirSync(resolve(rootDir, '.temp'), { recursive: true });
  const directory = mkdtempSync(resolve(rootDir, '.temp', 'migration-test-'));
  const databasePath = resolve(directory, 'old.db');
  const database = new DatabaseSync(databasePath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE documents (id TEXT PRIMARY KEY);
    CREATE TABLE versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      revision_id INTEGER NOT NULL DEFAULT 0,
      source_edited_at TEXT,
      detected_at TEXT NOT NULL,
      UNIQUE(document_id, content_hash)
    );
    INSERT INTO documents (id) VALUES ('doc-old');
    INSERT INTO versions (document_id, title, content, content_hash, revision_id, detected_at)
    VALUES ('doc-old', '旧标题', '旧正文', 'same-hash', 1, '2026-01-01T00:00:00.000Z');
  `);
  database.close();

  const store = new Store(databasePath);
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const table = store.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'versions'").get();
  assert.doesNotMatch(table.sql, /UNIQUE\s*\(\s*document_id\s*,\s*content_hash\s*\)/i);
  const insert = store.db.prepare(`
    INSERT INTO versions (document_id, title, content, content_hash, revision_id, detected_at)
    VALUES ('doc-old', '标题', '正文', 'same-hash', ?, ?)
  `);
  insert.run(2, '2026-01-02T00:00:00.000Z');
  insert.run(3, '2026-01-03T00:00:00.000Z');
  const rows = store.db.prepare('SELECT id, revision_id FROM versions ORDER BY id').all();
  assert.deepEqual(rows.map((row) => row.id), [1, 2, 3]);
  assert.deepEqual(rows.map((row) => row.revision_id), [1, 2, 3]);
});

test('重复链接返回冲突，暂停后不进入全量同步', async (t) => {
  const { store, service } = fixture(t);
  const { document } = await service.addDocument(sampleUrl);
  await assert.rejects(service.addDocument(`${sampleUrl}?from=copy`), (error) => error.status === 409);
  store.setActive(document.id, false);
  const result = await service.syncAll();
  assert.equal(result.results.length, 0);
});
