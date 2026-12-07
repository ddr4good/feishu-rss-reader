import test from 'node:test';
import assert from 'node:assert/strict';
import { Notifier } from '../src/notifier.js';

const document = {
  id: 'doc-1', title: '产品更新', content: '正文内容', revision_id: 3,
  source_url: 'https://example.feishu.cn/docx/doxcnAbCdEfGhIjKlMnOpQrStUv',
};

test('更新同时推送飞书机器人与通用 Webhook，机器人携带签名', async () => {
  const calls = [];
  const notifier = new Notifier({
    feishuBotWebhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
    feishuBotSecret: 'signing-secret', genericWebhookUrl: 'https://hooks.example.test/update', requestTimeoutMs: 1000,
  }, async (url, options) => {
    calls.push({ url: String(url), body: JSON.parse(options.body) });
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  });
  const results = await notifier.notifyUpdate(document, 'http://localhost:3000');
  assert.equal(results.length, 2);
  assert.ok(results.every((result) => result.ok));
  assert.equal(calls[0].body.msg_type, 'text');
  assert.ok(calls[0].body.content.text.includes('产品更新'));
  assert.ok(calls[0].body.timestamp);
  assert.ok(calls[0].body.sign);
  assert.equal(calls[1].body.event, 'document.updated');
  assert.equal(calls[1].body.document.id, 'doc-1');
  assert.equal(calls[1].body.read_url, 'http://localhost:3000/?doc=doc-1');
});

test('未配置通道时返回可读错误，不发起网络请求', async () => {
  let called = false;
  const notifier = new Notifier({}, async () => { called = true; });
  const result = await notifier.sendTest('feishuBot', 'http://localhost:3000');
  assert.equal(result.ok, false);
  assert.match(result.error, /尚未配置/);
  assert.equal(called, false);
});

test('外部推送失败返回通道错误而不暴露 Webhook 地址', async () => {
  const secretUrl = 'https://hooks.example.test/private-token';
  const notifier = new Notifier({ genericWebhookUrl: secretUrl }, async () => new Response('failed', { status: 500 }));
  const [result] = await notifier.notifyUpdate(document, 'http://localhost:3000');
  assert.equal(result.ok, false);
  assert.ok(!result.error.includes(secretUrl));
});
