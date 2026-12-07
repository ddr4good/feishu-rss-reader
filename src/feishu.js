import { createHmac, timingSafeEqual } from 'node:crypto';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export class FeishuError extends Error {
  constructor(message, { code = null, status = null, logId = null } = {}) {
    super(message);
    this.name = 'FeishuError';
    this.code = code;
    this.status = status;
    this.logId = logId;
  }
}

export function parseDocumentUrl(input) {
  let url;
  try {
    url = new URL(String(input || '').trim());
  } catch {
    throw new FeishuError('请输入完整、有效的飞书文档链接');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new FeishuError('文档链接必须使用 HTTP 或 HTTPS');
  }
  const host = url.hostname.toLowerCase();
  if (!(host === 'feishu.cn' || host.endsWith('.feishu.cn') || host === 'larksuite.com' || host.endsWith('.larksuite.com'))) {
    throw new FeishuError('仅支持飞书或 Lark 文档链接');
  }
  const match = url.pathname.match(/\/(docx|wiki)\/([^/]+)/i);
  if (!match || !TOKEN_PATTERN.test(match[2])) {
    throw new FeishuError('目前支持新版文档 /docx/ 和知识库 /wiki/ 链接');
  }
  return {
    sourceUrl: `${url.origin}${url.pathname}`,
    sourceToken: match[2],
    sourceKind: match[1].toLowerCase(),
  };
}

function responseError(payload, response) {
  const code = payload?.code ?? null;
  const detail = payload?.msg || payload?.error_description || payload?.error || `HTTP ${response.status}`;
  return new FeishuError(`飞书接口返回错误：${detail}${code !== null ? `（${code}）` : ''}`, {
    code,
    status: response.status,
    logId: response.headers.get('x-tt-logid'),
  });
}

export class FeishuClient {
  constructor(options, fetchImpl = globalThis.fetch) {
    this.appId = options.appId;
    this.appSecret = options.appSecret;
    this.apiBase = options.apiBase;
    this.authUrl = options.authUrl;
    this.timeoutMs = options.timeoutMs || 15000;
    this.fetch = fetchImpl;
    this.cachedToken = null;
    this.tokenExpiresAt = 0;
    this.tokenPromise = null;
  }

  async getAccessToken(forceRefresh = false) {
    if (!this.appId || !this.appSecret) {
      throw new FeishuError('尚未配置 FEISHU_APP_ID 和 FEISHU_APP_SECRET');
    }
    if (!forceRefresh && this.cachedToken && Date.now() < this.tokenExpiresAt) {
      return this.cachedToken;
    }
    if (!forceRefresh && this.tokenPromise) return this.tokenPromise;
    this.tokenPromise = this.requestAccessToken().finally(() => {
      this.tokenPromise = null;
    });
    return this.tokenPromise;
  }

  async requestAccessToken() {
    const legacy = this.authUrl.includes('/tenant_access_token/internal');
    const body = legacy
      ? { app_id: this.appId, app_secret: this.appSecret }
      : { grant_type: 'client_credentials', client_id: this.appId, client_secret: this.appSecret };
    let response;
    let payload;
    try {
      response = await this.fetch(this.authUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      payload = await response.json();
    } catch (error) {
      throw new FeishuError(`无法获取飞书访问凭证：${error.message}`);
    }
    const token = payload?.access_token || payload?.tenant_access_token;
    const expires = payload?.expires_in ?? payload?.expire;
    if (!response.ok || payload?.code !== 0 || !token) {
      throw responseError(payload || {}, response);
    }
    this.cachedToken = token;
    this.tokenExpiresAt = Date.now() + Math.max(60, Number(expires || 7200) - 300) * 1000;
    return token;
  }

  async apiRequest(path, { query = {}, retryAuth = true } = {}) {
    let lastError;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const token = await this.getAccessToken(attempt > 0 && lastError?.status === 401);
        const url = new URL(`${this.apiBase}${path}`);
        for (const [key, value] of Object.entries(query)) {
          if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
        }
        const response = await this.fetch(url, {
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const payload = await response.json();
        if (response.ok && payload?.code === 0) return payload.data;
        const error = responseError(payload || {}, response);
        if (error.status === 401 && retryAuth) {
          this.cachedToken = null;
          this.tokenExpiresAt = 0;
          lastError = error;
          continue;
        }
        if (error.code === 99991400 || error.status === 429 || error.status >= 500) {
          lastError = error;
          await new Promise((resolve) => setTimeout(resolve, 300 * 2 ** attempt));
          continue;
        }
        throw error;
      } catch (error) {
        if (error instanceof FeishuError && !(error.code === 99991400 || error.status === 429 || error.status >= 500)) {
          throw error;
        }
        lastError = error instanceof FeishuError ? error : new FeishuError(`飞书请求失败：${error.message}`);
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 300 * 2 ** attempt));
      }
    }
    throw lastError || new FeishuError('飞书请求失败');
  }

  async resolveWiki(token) {
    const data = await this.apiRequest('/open-apis/wiki/v2/spaces/get_node', {
      query: { token, obj_type: 'wiki' },
    });
    if (!data?.node) throw new FeishuError('未找到知识库节点');
    return data.node;
  }

  async fetchDocument(source) {
    let documentId = source.sourceToken;
    let wikiNode = null;
    if (source.sourceKind === 'wiki') {
      wikiNode = await this.resolveWiki(source.sourceToken);
      if (wikiNode.obj_type !== 'docx') {
        throw new FeishuError(`知识库节点类型为 ${wikiNode.obj_type}，目前仅支持其中的新版文档 docx`);
      }
      documentId = wikiNode.obj_token;
    }
    const [meta, raw] = await Promise.all([
      this.apiRequest(`/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}`),
      this.apiRequest(`/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/raw_content`, { query: { lang: 0 } }),
    ]);
    return {
      documentId,
      title: meta?.document?.title || wikiNode?.title || '未命名文档',
      revisionId: Number(meta?.document?.revision_id || 0),
      content: String(raw?.content || '').replace(/\r\n/g, '\n').trim(),
      sourceEditedAt: wikiNode?.obj_edit_time ? new Date(Number(wikiNode.obj_edit_time) * 1000).toISOString() : null,
    };
  }
}

export function createBotSignature(secret, timestamp) {
  return createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64');
}

export function safeSecretEqual(actual, expected) {
  const left = Buffer.from(String(actual || ''));
  const right = Buffer.from(String(expected || ''));
  return left.length === right.length && timingSafeEqual(left, right);
}
