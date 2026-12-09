import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addHostedSubscription,
  hostedDocument,
  hostedFeedItems,
  hostedVersionList,
  parseSubmittedUrl,
  recordHostedSnapshot,
} from '../src/hosted-state.js';

const url = 'https://example.feishu.cn/docx/doxcnAbCdEfGhIjKlMnOpQrStUv';

test('Issue 文本只接受一个有效飞书链接，并忽略标点和重复链接', () => {
  assert.equal(parseSubmittedUrl(`说明\n${url}?from=issue。\n`), url);
  assert.throws(() => parseSubmittedUrl('没有链接'), /必须且只能包含一个/);
  assert.throws(() => parseSubmittedUrl(`${url}\nhttps://example.feishu.cn/wiki/anotherToken123`), /必须且只能包含一个/);
});

test('托管订阅去重并保留正文回滚与历史版本', () => {
  const state = { schemaVersion: 1, documents: [] };
  const first = addHostedSubscription(state, url, '2026-01-01T00:00:00Z');
  const duplicate = addHostedSubscription(state, `${url}?from=again`, '2026-01-02T00:00:00Z');
  assert.equal(first.added, true);
  assert.equal(duplicate.added, false);
  assert.equal(state.documents.length, 1);

  const document = first.document;
  const v1 = recordHostedSnapshot(document, { title: '标题', content: '第一版', summary: '要点一' }, '2026-01-01T00:00:00Z');
  const same = recordHostedSnapshot(document, { title: '标题', content: '第一版', summary: '要点一' }, '2026-01-02T00:00:00Z');
  const v2 = recordHostedSnapshot(document, { title: '标题', content: '第二版', summary: '要点二' }, '2026-01-03T00:00:00Z');
  const rollback = recordHostedSnapshot(document, { title: '标题', content: '第一版', summary: '要点一' }, '2026-01-04T00:00:00Z');
  assert.equal(v1.version.id, 1);
  assert.equal(same.changed, false);
  assert.equal(v2.version.id, 2);
  assert.equal(rollback.version.id, 3);
  assert.equal(document.title, '标题');
  assert.equal(hostedDocument(document).version_count, 3);
  assert.equal(hostedVersionList(document)[0].content, undefined);
  assert.equal(hostedFeedItems([document]).length, 3);
});

test('重复成功检查保持状态稳定，处理结果变化仍更新当前版本', () => {
  const state = { schemaVersion: 1, documents: [] };
  const { document } = addHostedSubscription(state, url, '2026-01-01T00:00:00Z');
  const snapshot = { title: '标题', content: '正文', summary: '要点', revisionId: 1 };
  recordHostedSnapshot(document, snapshot, '2026-01-01T00:00:00Z');
  const original = JSON.stringify(document);

  const unchanged = recordHostedSnapshot(document, snapshot, '2026-01-02T00:00:00Z');
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.reprocessed, false);
  assert.equal(unchanged.stateChanged, false);
  assert.equal(JSON.stringify(document), original);

  document.lastError = 'temporary failure';
  const recovered = recordHostedSnapshot(document, snapshot, '2026-01-03T00:00:00Z');
  assert.equal(recovered.stateChanged, true);
  assert.equal(document.lastError, null);
  assert.equal(document.lastCheckedAt, '2026-01-03T00:00:00.000Z');

  const reprocessed = recordHostedSnapshot(document, { ...snapshot, summary: '新要点' }, '2026-01-04T00:00:00Z');
  assert.equal(reprocessed.changed, false);
  assert.equal(reprocessed.reprocessed, true);
  assert.equal(reprocessed.stateChanged, true);
  assert.equal(reprocessed.version.id, 1);
  assert.equal(reprocessed.version.summary, '新要点');
  assert.equal(reprocessed.version.detectedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(document.versions.length, 1);
});
