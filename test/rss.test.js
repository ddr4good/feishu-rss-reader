import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRss, escapeXml, textToHtml } from '../src/rss.js';

const baseItem = {
  version_id: 1,
  document_id: 'doc-1',
  title: '周报 <一期>',
  content: '第一段 & 内容\n第二行\n\n<script>alert(1)</script> ]]> 结尾',
  content_hash: 'hash-one',
  revision_id: 1,
  detected_at: '2026-12-06T08:00:00.000Z',
  source_url: 'https://example.feishu.cn/docx/token?a=1&b=2',
};

test('RSS 转义标题、摘要与原文链接，正文 HTML 不执行脚本', () => {
  const xml = buildRss({ items: [baseItem], baseUrl: 'http://localhost:3000', feedUrl: 'http://localhost:3000/rss.xml' });
  assert.ok(xml.includes('<title>周报 &lt;一期&gt;</title>'));
  assert.ok(xml.includes('第一段 &amp; 内容'));
  assert.ok(xml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!xml.includes('<script>alert(1)</script>'));
  assert.ok(xml.includes('urn:feishu-rss:doc-1:version-1'));
  assert.ok(xml.includes('http://localhost:3000/?doc=doc-1&amp;version=1'));
  assert.ok(xml.includes('a=1&amp;b=2'));
  assert.ok(xml.includes(']]&gt; 结尾'));
});

test('每次更新生成独立 GUID，单篇与历史版本均可进入 feed', () => {
  const updated = { ...baseItem, version_id: 2, content_hash: 'hash-two', detected_at: '2026-12-06T09:00:00.000Z' };
  const xml = buildRss({ items: [updated, baseItem], baseUrl: 'http://localhost:3000', feedUrl: 'http://localhost:3000/rss/doc-1.xml' });
  assert.ok(xml.includes('urn:feishu-rss:doc-1:version-1'));
  assert.ok(xml.includes('urn:feishu-rss:doc-1:version-2'));
  assert.equal((xml.match(/<item>/g) || []).length, 2);
  const restored = { ...baseItem, version_id: 3, detected_at: '2026-12-06T10:00:00.000Z' };
  const restoredXml = buildRss({ items: [restored, updated, baseItem], baseUrl: 'http://localhost:3000', feedUrl: 'http://localhost:3000/rss/doc-1.xml' });
  assert.ok(restoredXml.includes('urn:feishu-rss:doc-1:version-3'));
  assert.equal(new Set(restoredXml.match(/urn:feishu-rss:[^\s<]+/g)).size, 3);
  assert.ok(xml.includes('<lastBuildDate>Sun, 06 Dec 2026 09:00:00 GMT</lastBuildDate>'));
});

test('文本转 HTML 保留段落和换行并转义特殊字符', () => {
  assert.equal(escapeXml(`<>&'"`), '&lt;&gt;&amp;&apos;&quot;');
  assert.equal(textToHtml('甲\n乙\n\n丙'), '<p>甲<br>乙</p>\n<p>丙</p>');
});
