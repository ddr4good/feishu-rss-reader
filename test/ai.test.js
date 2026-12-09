import test from 'node:test';
import assert from 'node:assert/strict';
import { extractiveSummary, SummaryService, VisionService } from '../src/ai.js';

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const aiOptions = {
  baseUrl: 'https://ai.example/v1/',
  apiKey: 'very-secret-key',
  model: 'test-model',
  timeoutMs: 1000,
};

test('本地摘要限制要点数与长度，未启用服务时不发起请求', async () => {
  const content = '第一条要点。第二条要点！第三条要点？第四条要点；第五条要点。';
  const summary = extractiveSummary(content, { maxPoints: 3, maxChars: 100 });
  assert.equal(summary.split('\n').length, 3);
  assert.ok(summary.length <= 100);
  assert.ok(summary.includes('第一条要点'));
  assert.equal(extractiveSummary('一段很长的正文', { maxChars: 5 }).length, 5);
  assert.equal(extractiveSummary(''), '');

  let called = false;
  const service = new SummaryService({}, async () => {
    called = true;
    throw new Error('不应访问网络');
  });
  assert.equal(service.enabled, false);
  assert.deepEqual(await service.summarize('标题', content), {
    text: extractiveSummary(content),
    mode: 'local',
  });
  assert.equal(called, false);
});

test('AI 摘要使用兼容地址、鉴权头和中文约束提示', async () => {
  const calls = [];
  const service = new SummaryService(aiOptions, async (url, options) => {
    calls.push({ url: String(url), options });
    return jsonResponse({ choices: [{ message: { content: '- 要点一\n- 要点二\n- 要点三' } }] });
  });
  assert.equal(service.enabled, true);
  const result = await service.summarize('项目标题', '项目正文');
  assert.deepEqual(result, { text: '- 要点一\n- 要点二\n- 要点三', mode: 'ai' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://ai.example/v1/chat/completions');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer very-secret-key');
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.model, 'test-model');
  assert.match(body.messages[0].content, /3 至 5 条/);
  assert.match(body.messages[0].content, /不得补充/);
  assert.ok(body.messages[1].content.includes('项目标题'));
  assert.ok(body.messages[1].content.includes('项目正文'));
});

test('摘要请求处理非 2xx、空响应和网络错误且不泄露敏感输入', async () => {
  const secret = 'very-secret-key';
  const content = '不应出现在错误中的正文';
  const responses = [
    new Response(`失败 ${secret} ${content}`, { status: 502 }),
    new Response('', { status: 200 }),
    jsonResponse({ choices: [] }),
  ];
  for (const response of responses) {
    const service = new SummaryService(aiOptions, async () => response);
    await assert.rejects(service.summarize('标题', content), (error) => {
      assert.ok(!error.message.includes(secret));
      assert.ok(!error.message.includes(content));
      return true;
    });
  }

  const service = new SummaryService(aiOptions, async () => {
    throw new Error(`网络失败 ${secret} ${content}`);
  });
  await assert.rejects(service.summarize('标题', content), (error) => {
    assert.ok(!error.message.includes(secret));
    assert.ok(!error.message.includes(content));
    return true;
  });
});

test('baseUrl 仅接受 HTTP/HTTPS，超长正文在请求前被拒绝', async () => {
  assert.throws(() => new SummaryService({ baseUrl: 'file:///tmp/api', model: 'm' }), /HTTP/);
  assert.throws(() => new VisionService({ baseUrl: 'not-a-url', model: 'm' }), /HTTP/);

  let called = false;
  const service = new SummaryService(aiOptions, async () => {
    called = true;
    return jsonResponse({});
  });
  await assert.rejects(service.summarize('标题', '正'.repeat(60001)), /大小限制/);
  assert.equal(called, false);
});

test('视觉描述发送 data URL 多模态消息并返回简洁文本', async () => {
  let request;
  const service = new VisionService(aiOptions, async (url, options) => {
    request = { url: String(url), options };
    return jsonResponse({ choices: [{ message: { content: ' 一张系统架构图。 ' } }] });
  });
  const description = await service.describeImage({
    dataBase64: 'aGVsbG8=',
    mimeType: 'image/png',
    caption: '架构示意',
  });
  assert.equal(description, '一张系统架构图。');
  assert.equal(request.url, 'https://ai.example/v1/chat/completions');
  const body = JSON.parse(request.options.body);
  assert.equal(body.model, 'test-model');
  const parts = body.messages[1].content;
  assert.equal(parts[0].type, 'text');
  assert.ok(parts[0].text.includes('架构示意'));
  assert.deepEqual(parts[1], {
    type: 'image_url',
    image_url: { url: 'data:image/png;base64,aGVsbG8=' },
  });
  assert.match(body.messages[0].content, /简洁中文/);
});

test('视觉请求处理非 2xx、空响应与图片大小限制且不泄露图片数据', async () => {
  const dataBase64 = 'c2Vuc2l0aXZlLWltYWdl';
  for (const response of [new Response('失败', { status: 400 }), jsonResponse({})]) {
    const service = new VisionService(aiOptions, async () => response);
    await assert.rejects(service.describeImage({ dataBase64, mimeType: 'image/png' }), (error) => {
      assert.ok(!error.message.includes(dataBase64));
      assert.ok(!error.message.includes(aiOptions.apiKey));
      return true;
    });
  }

  let called = false;
  const service = new VisionService(aiOptions, async () => {
    called = true;
    return jsonResponse({});
  });
  await assert.rejects(service.describeImage({
    dataBase64: 'A'.repeat(7 * 1024 * 1024),
    mimeType: 'image/jpeg',
  }), /大小限制/);
  assert.equal(called, false);
});
