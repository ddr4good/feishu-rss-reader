import http from 'node:http';
import { createReadStream, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as defaultConfig, isFeishuConfigured } from './config.js';
import { Store } from './db.js';
import { FeishuClient, safeSecretEqual } from '../src/feishu.js';
import { Notifier } from './notifier.js';
import { buildRss } from '../shared/rss.js';
import { SyncService } from './sync.js';
import { SummaryService, VisionService } from '../shared/ai.js';
import { DocumentProcessor } from '../shared/processor.js';
import { parseCustomFilterRules } from '../src/content-filter.js';
import { TtsService } from './tts.js';
import { AudioService } from '../shared/audio.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
};

function summary(document) {
  if (!document) return null;
  const { content, ...rest } = document;
  return { ...rest, excerpt: String(rest.summary || content || '').replace(/\s+/g, ' ').trim().slice(0, 180) };
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function text(res, status, body, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) {
      const error = new Error('请求内容过大');
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const error = new Error('请求 JSON 格式不正确');
    error.status = 400;
    throw error;
  }
}

function assertDocument(store, id) {
  const document = store.getDocument(id);
  if (!document) {
    const error = new Error('文档不存在');
    error.status = 404;
    throw error;
  }
  return document;
}

function feedKey(url, appConfig) {
  return url.searchParams.get('key') ? `?key=${encodeURIComponent(url.searchParams.get('key'))}` : '';
}

export function createApplication(options = {}) {
  const appConfig = options.config || defaultConfig;
  const store = options.store || new Store(appConfig.databasePath);
  const client = options.client || new FeishuClient({
    ...appConfig.feishu,
    timeoutMs: appConfig.requestTimeoutMs,
  });
  const notifier = options.notifier || new Notifier(appConfig);
  const summarizer = options.summarizer || new SummaryService(appConfig.ai || {});
  const vision = options.vision || new VisionService(appConfig.vision || {});
  const processor = options.processor || new DocumentProcessor({
    summarizer,
    vision,
    filterEnabled: appConfig.contentFilter?.enabled ?? true,
    defaultCustomRules: appConfig.contentFilter?.customRules || '',
    maxImages: appConfig.vision?.maxImages ?? 6,
  });
  const syncService = options.syncService || new SyncService({
    store,
    client,
    notifier,
    processor,
    baseUrl: appConfig.publicBaseUrl,
    notifyOnFirstSync: appConfig.notifyOnFirstSync,
  });
  const tts = options.tts || new TtsService(appConfig.tts || {});
  tts.autoGenerate = appConfig.tts?.autoGenerate ?? false;
  const audioService = options.audioService || new AudioService({ tts });
  const events = new Set();
  let timer = null;
  let nextRunAt = null;

  function pollMinutes() {
    return Number(store.getSetting('pollMinutes', appConfig.pollMinutes));
  }

  function sendEvent(event) {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const response of events) response.write(payload);
  }

  syncService.on('change', ({ type, document, notifications = [] }) => {
    sendEvent({
      type,
      document: summary(document),
      detectedAt: new Date().toISOString(),
      pushFailures: notifications.filter((result) => !result.ok),
    });
    if (tts.autoGenerate && tts.configured) {
      audioService.prepare(document, { mode: 'content', voice: tts.defaultVoice, rate: 1 })
        .then((manifest) => sendEvent({
          type: 'audio.ready',
          documentId: document.id,
          contentHash: document.content_hash,
          totalDuration: manifest.totalDuration,
        }))
        .catch((error) => {
          console.error(`[语音] 自动生成失败：${error.message}`);
          sendEvent({ type: 'audio.error', documentId: document.id, contentHash: document.content_hash });
        });
    }
  });

  function stopScheduler() {
    if (timer) clearInterval(timer);
    timer = null;
    nextRunAt = null;
  }

  function startScheduler() {
    stopScheduler();
    const minutes = pollMinutes();
    nextRunAt = new Date(Date.now() + minutes * 60_000).toISOString();
    timer = setInterval(async () => {
      nextRunAt = new Date(Date.now() + minutes * 60_000).toISOString();
      try {
        const result = await syncService.syncAll();
        const failed = result.results?.filter((item) => item.status === 'error') || [];
        const pushFailed = result.results?.flatMap((item) => item.notifications || []).filter((item) => !item.ok) || [];
        if (failed.length) console.error(`[同步] ${failed.length} 篇文档检查失败`);
        if (pushFailed.length) console.error(`[推送] ${pushFailed.length} 个通道发送失败`);
      } catch (error) {
        console.error(`[同步] 定时任务失败：${error.message}`);
      }
    }, minutes * 60_000);
    timer.unref();
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const path = url.pathname;

      if (path === '/api/events' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(': connected\n\n');
        events.add(res);
        const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 25000);
        heartbeat.unref();
        req.on('close', () => {
          clearInterval(heartbeat);
          events.delete(res);
        });
        return;
      }

      if (path === '/api/status' && req.method === 'GET') {
        const key = appConfig.feedToken ? `?key=${encodeURIComponent(appConfig.feedToken)}` : '';
        json(res, 200, {
          feishuConfigured: Boolean(appConfig.feishu.appId && appConfig.feishu.appSecret),
          pushChannels: notifier.status(),
          pollMinutes: pollMinutes(),
          nextRunAt,
          syncing: syncService.syncingAll,
          publicBaseUrl: appConfig.publicBaseUrl,
          feedTokenProtected: Boolean(appConfig.feedToken),
          allRssUrl: `${appConfig.publicBaseUrl}/rss.xml${key}`,
          documentCount: store.listDocuments().length,
          aiSummaryConfigured: summarizer.enabled,
          visionConfigured: vision.enabled,
          contentFilterEnabled: processor.filterEnabled,
          ttsConfigured: tts.configured,
          tts: tts.status(),
        });
        return;
      }

      if (path === '/api/documents' && req.method === 'GET') {
        json(res, 200, { documents: store.listDocuments().map(summary) });
        return;
      }

      if (path === '/api/documents' && req.method === 'POST') {
        const body = await readJson(req);
        const result = await syncService.addDocument(body.url);
        json(res, 201, { document: summary(result.document), result: { ...result.result, document: undefined } });
        return;
      }

      if (path === '/api/sync' && req.method === 'POST') {
        const result = await syncService.syncAll();
        json(res, 200, {
          ...result,
          results: result.results.map((item) => ({ ...item, document: summary(item.document) })),
        });
        return;
      }

      if (path === '/api/settings' && req.method === 'GET') {
        json(res, 200, {
          pollMinutes: pollMinutes(),
          nextRunAt,
          contentFilterRules: store.getSetting('contentFilterRules', processor.defaultCustomRules),
          aiSummaryConfigured: summarizer.enabled,
          visionConfigured: vision.enabled,
          contentFilterEnabled: processor.filterEnabled,
        });
        return;
      }

      if (path === '/api/settings' && req.method === 'PUT') {
        const body = await readJson(req);
        const minutes = body.pollMinutes === undefined ? pollMinutes() : Number(body.pollMinutes);
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
          const error = new Error('检查间隔必须是 1 到 1440 之间的整数');
          error.status = 400;
          throw error;
        }
        const contentFilterRules = body.contentFilterRules === undefined
          ? store.getSetting('contentFilterRules', processor.defaultCustomRules)
          : String(body.contentFilterRules || '');
        if (contentFilterRules.length > 10000) {
          const error = new Error('自定义过滤规则总长度不能超过 10000 字');
          error.status = 400;
          throw error;
        }
        try {
          parseCustomFilterRules(contentFilterRules);
        } catch (error) {
          error.status = 400;
          throw error;
        }
        store.setSettings({ pollMinutes: minutes, contentFilterRules });
        if (timer) startScheduler();
        json(res, 200, { pollMinutes: minutes, nextRunAt, contentFilterRules });
        return;
      }

      if (path === '/api/push/test' && req.method === 'POST') {
        const body = await readJson(req);
        const result = await notifier.sendTest(body.channel, appConfig.publicBaseUrl);
        json(res, result.ok ? 200 : 400, result);
        return;
      }

      const documentMatch = path.match(/^\/api\/documents\/([^/]+)$/);
      if (documentMatch && req.method === 'GET') {
        const document = assertDocument(store, documentMatch[1]);
        const versionId = Number(url.searchParams.get('version') || 0);
        const version = versionId ? store.getVersion(document.id, versionId) : null;
        if (versionId && !version) {
          const error = new Error('该历史版本不存在');
          error.status = 404;
          throw error;
        }
        json(res, 200, {
          document: summary(document),
          versions: store.listVersions(document.id),
          reading: version || {
            id: null,
            title: document.title,
            content: document.content,
            detected_at: document.updated_at,
            revision_id: document.revision_id,
            summary: document.summary,
            summary_mode: document.summary_mode,
            image_count: document.image_count,
            image_understood_count: document.image_understood_count,
            filtered_line_count: document.filtered_line_count,
            processing_warnings: document.processing_warnings,
          },
        });
        return;
      }

      if (documentMatch && req.method === 'DELETE') {
        assertDocument(store, documentMatch[1]);
        store.deleteDocument(documentMatch[1]);
        sendEvent({ type: 'document.deleted', id: documentMatch[1] });
        json(res, 200, { deleted: true });
        return;
      }

      const refreshMatch = path.match(/^\/api\/documents\/([^/]+)\/refresh$/);
      if (refreshMatch && req.method === 'POST') {
        const result = await syncService.syncDocument(refreshMatch[1]);
        json(res, result.status === 'error' ? 502 : 200, { ...result, document: summary(result.document) });
        return;
      }

      const audioMatch = path.match(/^\/api\/documents\/([^/]+)\/audio$/);
      if (audioMatch && req.method === 'POST') {
        const document = assertDocument(store, audioMatch[1]);
        const body = await readJson(req);
        const mode = body.mode || 'content';
        if (!['content', 'summary'].includes(mode)) {
          const error = new Error('播放内容类型不正确');
          error.status = 400;
          throw error;
        }
        const rate = Number(body.rate || 1);
        if (!Number.isFinite(rate) || rate < 0.5 || rate > 2) {
          const error = new Error('语速必须在 0.5 到 2 之间');
          error.status = 400;
          throw error;
        }
        const versionId = Number(body.version || 0);
        const reading = versionId ? store.getVersion(document.id, versionId) : document;
        if (!reading) {
          const error = new Error('该历史版本不存在');
          error.status = 404;
          throw error;
        }
        const manifest = await audioService.prepare(reading, { mode, voice: String(body.voice || '0'), rate });
        const key = appConfig.feedToken ? `?key=${encodeURIComponent(appConfig.feedToken)}` : '';
        for (const segment of manifest.segments) segment.url += key;
        json(res, 200, manifest);
        return;
      }

      const audioFileMatch = path.match(/^\/api\/audio\/([a-f0-9]{64}\.wav)$/);
      if (audioFileMatch && req.method === 'GET') {
        if (appConfig.feedToken && !safeSecretEqual(url.searchParams.get('key'), appConfig.feedToken)) {
          text(res, 401, '音频访问密钥不正确');
          return;
        }
        const filePath = tts.getAudioPath(audioFileMatch[1]);
        let info;
        try {
          info = await stat(filePath);
        } catch {
          const error = new Error('音频文件不存在');
          error.status = 404;
          throw error;
        }
        let start = 0;
        let end = info.size - 1;
        let status = 200;
        const range = req.headers.range;
        if (range) {
          const match = String(range).match(/^bytes=(\d+)-(\d*)$/);
          if (!match || Number(match[1]) >= info.size) {
            res.writeHead(416, { 'Content-Range': `bytes */${info.size}` });
            res.end();
            return;
          }
          start = Number(match[1]);
          if (match[2]) end = Math.min(Number(match[2]), info.size - 1);
          if (end < start) {
            res.writeHead(416, { 'Content-Range': `bytes */${info.size}` });
            res.end();
            return;
          }
          status = 206;
        }
        res.writeHead(status, {
          'Content-Type': 'audio/wav',
          'Content-Length': end - start + 1,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'private, max-age=31536000, immutable',
          ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${info.size}` } : {}),
        });
        createReadStream(filePath, { start, end }).pipe(res);
        return;
      }

      const activeMatch = path.match(/^\/api\/documents\/([^/]+)\/active$/);
      if (activeMatch && req.method === 'PATCH') {
        assertDocument(store, activeMatch[1]);
        const body = await readJson(req);
        if (typeof body.active !== 'boolean') {
          const error = new Error('active 必须是布尔值');
          error.status = 400;
          throw error;
        }
        json(res, 200, { document: summary(store.setActive(activeMatch[1], body.active)) });
        return;
      }

      if (path === '/rss.xml' && req.method === 'GET') {
        if (appConfig.feedToken && !safeSecretEqual(url.searchParams.get('key'), appConfig.feedToken)) {
          text(res, 401, 'RSS 访问密钥不正确');
          return;
        }
        const feedUrl = `${appConfig.publicBaseUrl}/rss.xml${feedKey(url, appConfig)}`;
        text(res, 200, buildRss({
          items: store.listFeedItems(),
          baseUrl: appConfig.publicBaseUrl,
          feedUrl,
        }), 'application/rss+xml; charset=utf-8');
        return;
      }

      const feedMatch = path.match(/^\/rss\/([^/]+)\.xml$/);
      if (feedMatch && req.method === 'GET') {
        if (appConfig.feedToken && !safeSecretEqual(url.searchParams.get('key'), appConfig.feedToken)) {
          text(res, 401, 'RSS 访问密钥不正确');
          return;
        }
        const document = assertDocument(store, feedMatch[1]);
        const feedUrl = `${appConfig.publicBaseUrl}/rss/${document.id}.xml${feedKey(url, appConfig)}`;
        text(res, 200, buildRss({
          items: store.listFeedItems({ documentId: document.id }),
          baseUrl: appConfig.publicBaseUrl,
          feedUrl,
          title: `${document.title} · 飞书听读`,
          description: `${document.title} 的更新订阅`,
        }), 'application/rss+xml; charset=utf-8');
        return;
      }

      const staticFiles = {
        '/': ['index.html', '.html'],
        '/index.html': ['index.html', '.html'],
        '/styles.css': ['styles.css', '.css'],
        '/app.js': ['app.js', '.js'],
        '/runtime-config.js': ['runtime-config.js', '.js'],
        '/favicon.svg': ['favicon.svg', '.svg'],
      };
      if (staticFiles[path] && req.method === 'GET') {
        const [file, extension] = staticFiles[path];
        const body = readFileSync(resolve(appConfig.rootDir, 'public', file));
        res.writeHead(200, {
          'Content-Type': MIME[extension],
          'Cache-Control': 'no-cache',
          'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        });
        res.end(body);
        return;
      }

      if (path === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      json(res, 404, { error: '未找到请求的资源' });
    } catch (error) {
      console.error(`[请求失败] ${req.method} ${String(req.url || '').split('?')[0]}: ${error.message}`);
      json(res, error.status || 500, { error: error.message || '服务内部错误' });
    }
  });

  return { server, store, client, notifier, syncService, processor, summarizer, vision, tts, audioService, startScheduler, stopScheduler };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const app = createApplication();
  app.server.listen(defaultConfig.port, defaultConfig.host, () => {
    console.log(`飞书听读已启动：${defaultConfig.publicBaseUrl}`);
    console.log(`RSS 订阅：${defaultConfig.publicBaseUrl}/rss.xml`);
    if (!isFeishuConfigured()) console.log('提示：尚未配置飞书应用凭证，请先复制 .env.example 为 .env 并填写。');
    app.startScheduler();
  });
  const shutdown = () => {
    app.stopScheduler();
    app.server.close(() => {
      app.store.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
