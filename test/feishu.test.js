import test from 'node:test';
import assert from 'node:assert/strict';
import { FeishuClient, FeishuError, parseDocumentUrl, safeSecretEqual } from '../src/feishu.js';

const docToken = 'doxcnAbCdEfGhIjKlMnOpQrStUv';
const wikiToken = 'wikcnAbCdEfGhIjKlMnOpQrStUv';

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
}

test('解析并规范化 docx 与 wiki 链接', () => {
  const docx = parseDocumentUrl(` https://example.feishu.cn/docx/${docToken}?from=copy#heading `);
  assert.equal(docx.sourceKind, 'docx');
  assert.equal(docx.sourceToken, docToken);
  assert.equal(docx.sourceUrl, `https://example.feishu.cn/docx/${docToken}`);
  const wiki = parseDocumentUrl(`https://example.feishu.cn/wiki/${wikiToken}?table=1`);
  assert.equal(wiki.sourceKind, 'wiki');
  assert.equal(wiki.sourceToken, wikiToken);
});

test('拒绝伪造域名和不支持的文档类型', () => {
  assert.throws(() => parseDocumentUrl(`https://feishu.cn.evil.example/docx/${docToken}`), FeishuError);
  assert.throws(() => parseDocumentUrl(`https://example.feishu.cn/docs/${docToken}`), /仅支持|目前支持/);
  assert.throws(() => parseDocumentUrl('not a url'), /完整、有效/);
});

test('解析 sheets 和 base 链接', () => {
  const sheet = parseDocumentUrl(`https://example.feishu.cn/sheets/shtcnAbCdEfGhIjKlMnOpQrStUv`);
  assert.equal(sheet.sourceKind, 'sheets');
  assert.equal(sheet.sourceToken, 'shtcnAbCdEfGhIjKlMnOpQrStUv');
  const base = parseDocumentUrl(`https://example.feishu.cn/base/bascnAbCdEfGhIjKlMnOpQrStUv?table=tbl1`);
  assert.equal(base.sourceKind, 'base');
  assert.equal(base.sourceToken, 'bascnAbCdEfGhIjKlMnOpQrStUv');
});

test('使用新版 OAuth 获取并缓存凭证，读取 docx 元数据与正文', async () => {
  const calls = [];
  const fetchMock = async (url, options = {}) => {
    const href = String(url);
    calls.push({ href, options });
    if (href === 'https://accounts.feishu.cn/oauth/v3/token') {
      const body = JSON.parse(options.body);
      assert.equal(body.grant_type, 'client_credentials');
      assert.equal(body.client_id, 'cli_test');
      return jsonResponse({ code: 0, access_token: 'tenant-token', expires_in: 7200 });
    }
    if (href.endsWith(`/open-apis/docx/v1/documents/${docToken}`)) {
      assert.equal(options.headers.Authorization, 'Bearer tenant-token');
      return jsonResponse({ code: 0, data: { document: { title: '产品周报', revision_id: 8 } } });
    }
    if (href.includes(`/open-apis/docx/v1/documents/${docToken}/raw_content`)) {
      return jsonResponse({ code: 0, data: { content: '第一段\r\n第二段' } });
    }
    throw new Error(`未预期的请求：${href}`);
  };
  const client = new FeishuClient({
    appId: 'cli_test', appSecret: 'secret', apiBase: 'https://open.feishu.cn',
    authUrl: 'https://accounts.feishu.cn/oauth/v3/token',
  }, fetchMock);
  const source = { sourceKind: 'docx', sourceToken: docToken };
  const first = await client.fetchDocument(source);
  assert.deepEqual(first, {
    documentId: docToken, title: '产品周报', revisionId: 8, content: '第一段\n第二段', sourceEditedAt: null,
  });
  await client.fetchDocument(source);
  assert.equal(calls.filter((call) => call.href.includes('/oauth/')).length, 1);
  assert.equal(calls.length, 5);
});

test('知识库链接先解析 obj_token，再读取实际文档', async () => {
  const paths = [];
  const fetchMock = async (url, options = {}) => {
    const href = String(url);
    paths.push(href);
    if (href.includes('/oauth/')) return jsonResponse({ code: 0, access_token: 'token', expires_in: 7200 });
    if (href.includes('/wiki/v2/spaces/get_node')) {
      assert.ok(href.includes(`token=${wikiToken}`));
      return jsonResponse({ code: 0, data: { node: {
        obj_token: docToken, obj_type: 'docx', title: '知识库周报', obj_edit_time: '1770000000',
      } } });
    }
    if (href.endsWith(`/documents/${docToken}`)) {
      return jsonResponse({ code: 0, data: { document: { title: '知识库周报', revision_id: 12 } } });
    }
    if (href.includes('/raw_content')) return jsonResponse({ code: 0, data: { content: '知识库正文' } });
    throw new Error(`未预期的请求：${href}`);
  };
  const client = new FeishuClient({ appId: 'id', appSecret: 'secret', apiBase: 'https://open.feishu.cn', authUrl: 'https://accounts.feishu.cn/oauth/v3/token' }, fetchMock);
  const result = await client.fetchDocument({ sourceKind: 'wiki', sourceToken: wikiToken });
  assert.equal(result.documentId, docToken);
  assert.equal(result.content, '知识库正文');
  assert.equal(result.revisionId, 12);
  assert.ok(paths.some((path) => path.includes('/wiki/v2/spaces/get_node')));
});

test('兼容旧版鉴权地址，但不把凭证写入错误信息', async () => {
  const client = new FeishuClient({
    appId: 'cli_private', appSecret: 'very-private-secret', apiBase: 'https://open.feishu.cn',
    authUrl: 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
  }, async () => jsonResponse({ code: 20002, msg: 'invalid client secret' }, 400));
  await assert.rejects(client.getAccessToken(), (error) => {
    assert.ok(error.message.includes('invalid client secret'));
    assert.ok(!error.message.includes('very-private-secret'));
    return true;
  });
});

test('访问凭证的临时网络异常会重试，成功后继续读取文档接口', async () => {
  let authAttempts = 0;
  let apiCalls = 0;
  const client = new FeishuClient({
    appId: 'cli_test', appSecret: 'secret', apiBase: 'https://open.feishu.cn',
    authUrl: 'https://accounts.feishu.cn/oauth/v3/token', timeoutMs: 1000,
  }, async (url) => {
    if (String(url).includes('/oauth/')) {
      authAttempts += 1;
      if (authAttempts === 1) throw new TypeError('模拟网络中断');
      return jsonResponse({ code: 0, access_token: 'retry-token', expires_in: 7200 });
    }
    apiCalls += 1;
    return jsonResponse({ code: 0, data: { ok: true } });
  });
  assert.deepEqual(await client.apiRequest('/open-apis/test'), { ok: true });
  assert.equal(authAttempts, 2);
  assert.equal(apiCalls, 1);
});

test('图片分页游标重复时明确失败，避免无限循环', async () => {
  const client = new FeishuClient({ appId: 'id', appSecret: 'secret', apiBase: 'https://open.feishu.cn', authUrl: 'https://accounts.feishu.cn/oauth/v3/token' });
  let calls = 0;
  client.apiRequest = async () => {
    calls += 1;
    return { items: [], has_more: true, page_token: 'repeated-cursor' };
  };
  await assert.rejects(client.listDocumentImages(docToken), /分页游标无效或重复/);
  assert.equal(calls, 2);
});

test('图片下载边读取边限制大小，超大流会及时取消', async () => {
  const client = new FeishuClient({ appId: 'id', appSecret: 'secret', apiBase: 'https://open.feishu.cn', authUrl: 'https://accounts.feishu.cn/oauth/v3/token' }, async () => {
    let reads = 0;
    const chunk = new Uint8Array(64 * 1024);
    const body = new ReadableStream({
      pull(controller) {
        reads += 1;
        if (reads <= 100) controller.enqueue(chunk);
        else controller.close();
      },
    });
    Object.assign(responseStats, { get reads() { return reads; } });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'image/png' } });
  });
  const responseStats = {};
  client.cachedToken = 'token';
  client.tokenExpiresAt = Date.now() + 60000;
  await assert.rejects(client.downloadMedia('image-token', docToken), /超过 5 MB/);
  assert.ok(responseStats.reads < 90);
});

test('RSS 密钥比较处理空值和不同长度', () => {
  assert.equal(safeSecretEqual('abc', 'abc'), true);
  assert.equal(safeSecretEqual('abc', 'abd'), false);
  assert.equal(safeSecretEqual('', 'abc'), false);
  assert.equal(safeSecretEqual(null, null), true);
});
