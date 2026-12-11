import { createBotSignature } from '../src/feishu.js';

function excerpt(content, length = 180) {
  const text = String(content || '').replace(/\s+/g, ' ').trim();
  return text.length > length ? `${text.slice(0, length)}…` : text;
}

export class Notifier {
  constructor(options, fetchImpl = globalThis.fetch) {
    this.feishuWebhook = options.feishuBotWebhook || '';
    this.feishuSecret = options.feishuBotSecret || '';
    this.genericWebhook = options.genericWebhookUrl || '';
    this.timeoutMs = options.requestTimeoutMs || 15000;
    this.fetch = fetchImpl;
  }

  status() {
    return {
      feishuBot: Boolean(this.feishuWebhook),
      genericWebhook: Boolean(this.genericWebhook),
    };
  }

  async post(url, payload, channel) {
    try {
      const response = await this.fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const text = await response.text();
      let body = null;
      try { body = text ? JSON.parse(text) : null; } catch { /* Some webhooks return plain text. */ }
      if (!response.ok || (body && body.code !== undefined && body.code !== 0)) {
        throw new Error(body?.msg || body?.error || `HTTP ${response.status}`);
      }
      return { channel, ok: true };
    } catch (error) {
      return { channel, ok: false, error: error.message };
    }
  }

  feishuPayload(text) {
    const payload = { msg_type: 'text', content: { text } };
    if (this.feishuSecret) {
      const timestamp = Math.floor(Date.now() / 1000).toString();
      payload.timestamp = timestamp;
      payload.sign = createBotSignature(this.feishuSecret, timestamp);
    }
    return payload;
  }

  async notifyUpdate(document, baseUrl) {
    const readUrl = `${baseUrl}/?doc=${encodeURIComponent(document.id)}`;
    const rssUrl = `${baseUrl}/rss/${encodeURIComponent(document.id)}.xml`;
    const summary = excerpt(document.content);
    const text = `飞书文档有更新\n\n${document.title}\n${summary}${summary ? '\n\n' : ''}阅读：${readUrl}\nRSS：${rssUrl}`;
    const jobs = [];
    if (this.feishuWebhook) jobs.push(this.post(this.feishuWebhook, this.feishuPayload(text), 'feishuBot'));
    if (this.genericWebhook) {
      jobs.push(this.post(this.genericWebhook, {
        event: 'document.updated',
        detected_at: new Date().toISOString(),
        document: {
          id: document.id,
          title: document.title,
          revision_id: document.revision_id,
          source_url: document.source_url,
          excerpt: summary,
        },
        read_url: readUrl,
        rss_url: rssUrl,
      }, 'genericWebhook'));
    }
    return Promise.all(jobs);
  }

  async sendTest(channel, baseUrl) {
    const text = `飞书听读连接正常\n${new Date().toLocaleString('zh-CN')}\n${baseUrl}`;
    if (channel === 'feishuBot' && this.feishuWebhook) {
      return this.post(this.feishuWebhook, this.feishuPayload(text), channel);
    }
    if (channel === 'genericWebhook' && this.genericWebhook) {
      return this.post(this.genericWebhook, {
        event: 'connection.test',
        sent_at: new Date().toISOString(),
        message: '飞书听读连接正常',
        service_url: baseUrl,
      }, channel);
    }
    return { channel, ok: false, error: '该推送通道尚未配置' };
  }
}
