const DEFAULT_TIMEOUT_MS = 15000;
const MAX_CONTENT_CHARS = 60000;
const MAX_TITLE_CHARS = 2000;
const MAX_CAPTION_CHARS = 2000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

function stringValue(value) {
  return value === undefined || value === null ? '' : String(value);
}

function limitedString(value, maximum, label) {
  const text = stringValue(value);
  if (text.length > maximum) throw new Error(`${label}超过输入大小限制`);
  return text;
}

function completionUrl(baseUrl) {
  let url;
  try {
    url = new URL(stringValue(baseUrl).trim());
  } catch {
    throw new TypeError('baseUrl 必须是有效的 HTTP 或 HTTPS 地址');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new TypeError('baseUrl 仅支持 HTTP 或 HTTPS');
  }
  url.search = '';
  url.hash = '';
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/chat/completions') ? path : `${path}/chat/completions`;
  return url.toString();
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

function messageText(payload) {
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content.map((part) => {
    if (typeof part === 'string') return part;
    return typeof part?.text === 'string' ? part.text : '';
  }).join('').trim();
}

function summaryLimit(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : fallback;
}

export function extractiveSummary(content, { maxPoints = 4, maxChars = 500 } = {}) {
  const text = stringValue(content).replace(/\r\n?/g, '\n').trim();
  const pointLimit = summaryLimit(maxPoints, 4);
  const charLimit = summaryLimit(maxChars, 500);
  if (!text || pointLimit === 0 || charLimit === 0) return '';

  const points = text.split(/\n+|(?<=[。！？!?；;])/)
    .map((point) => point.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, pointLimit);
  let summary = '';
  for (const point of points) {
    const line = `- ${point}`;
    if (!summary && line.length > charLimit) return line.slice(0, charLimit);
    const separator = summary ? '\n' : '';
    if (summary.length + separator.length + line.length > charLimit) break;
    summary += `${separator}${line}`;
  }
  return summary;
}

class OpenAICompatibleService {
  constructor(options = {}, fetchImpl = globalThis.fetch) {
    const settings = options && typeof options === 'object' ? options : {};
    this.enabled = Boolean(settings.baseUrl && settings.model);
    this.endpoint = settings.baseUrl ? completionUrl(settings.baseUrl) : '';
    this.apiKey = stringValue(settings.apiKey);
    this.model = stringValue(settings.model);
    this.timeoutMs = positiveInteger(settings.timeoutMs ?? DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
    this.fetch = fetchImpl;
  }

  async request(messages, operation) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    let response;
    try {
      if (typeof this.fetch !== 'function') throw new TypeError('fetch unavailable');
      response = await this.fetch(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: this.model, messages }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new Error(`${operation}请求失败，请检查网络或超时设置`);
    }

    const status = Number(response?.status || 0);
    const ok = Boolean(response) && (typeof response.ok === 'boolean'
      ? response.ok
      : status >= 200 && status < 300);
    if (!ok) throw new Error(`${operation}请求失败（HTTP ${status || '未知'}）`);

    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new Error(`${operation}返回为空或格式无效`);
    }
    const text = messageText(payload);
    if (!text) throw new Error(`${operation}返回为空`);
    return text;
  }
}

export class SummaryService extends OpenAICompatibleService {
  async summarize(title, content) {
    if (!this.enabled) return { text: extractiveSummary(content), mode: 'local' };

    const safeTitle = limitedString(title, MAX_TITLE_CHARS, '标题');
    const safeContent = limitedString(content, MAX_CONTENT_CHARS, '正文');
    const text = await this.request([
      {
        role: 'system',
        content: '你是文档摘要助手。只能依据用户提供的标题和正文，用中文提炼 3 至 5 条核心要点，每条单独一行并以“- ”开头。不得补充、推测或编造原文没有的信息；信息不足时可以减少要点数量。',
      },
      {
        role: 'user',
        content: `标题：${safeTitle}\n正文：\n${safeContent}`,
      },
    ], 'AI 摘要');
    return { text, mode: 'ai' };
  }
}

export class VisionService extends OpenAICompatibleService {
  async describeImage({ dataBase64, mimeType, caption = '' } = {}) {
    if (!this.enabled) throw new Error('视觉服务未启用');

    const base64 = limitedString(dataBase64, MAX_IMAGE_BYTES * 2, '图片');
    if (!base64) throw new Error('图片数据为空');
    const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
    const estimatedBytes = Math.floor(base64.length * 3 / 4) - padding;
    if (estimatedBytes > MAX_IMAGE_BYTES) throw new Error('图片超过输入大小限制');

    const safeMimeType = limitedString(mimeType || 'image/jpeg', 100, '图片类型').trim();
    if (!/^image\/[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$/.test(safeMimeType)) {
      throw new Error('图片类型无效');
    }
    const safeCaption = limitedString(caption, MAX_CAPTION_CHARS, '图注').trim();
    const instruction = safeCaption
      ? `请用简洁中文描述图片的主要内容。已有图注仅供参考：${safeCaption}`
      : '请用简洁中文描述图片的主要内容。';

    return this.request([
      {
        role: 'system',
        content: '你是图片理解助手。只能描述图片中可见的主要内容和用户提供的图注，使用简洁中文，不得补充、推测或编造无法确认的信息。',
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: instruction },
          { type: 'image_url', image_url: { url: `data:${safeMimeType};base64,${base64}` } },
        ],
      },
    ], '图片理解');
  }
}
