import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildHostedSite } from '../src/hosted-site.js';
import { addHostedSubscription, recordHostedSnapshot } from '../src/hosted-state.js';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const url = 'https://example.feishu.cn/docx/doxcnAbCdEfGhIjKlMnOpQrStUv';

function fixture() {
  const state = { schemaVersion: 1, documents: [] };
  const { document } = addHostedSubscription(state, url, '2026-01-01T00:00:00Z');
  recordHostedSnapshot(document, {
    title: '托管文档', content: '引言\n第一章 方法\n这是正文。', summary: '- 核心要点', revisionId: 3,
  }, '2026-01-01T00:00:00Z');
  return { state, document };
}

test('静态站点生成文档、历史版本、单篇 RSS 和音频清单', async (t) => {
  const temporary = await mkdtemp(resolve(tmpdir(), 'feishu-hosted-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const { state, document } = fixture();
  let calls = 0;
  const result = await buildHostedSite(state, {
    outputDir: resolve(temporary, '_site'),
    publicDir: resolve(rootDir, 'public'),
    publicBaseUrl: 'https://owner.github.io/repository',
    repositoryUrl: 'https://github.com/owner/repository',
    tts: {
      defaultVoice: 'zh-CN-XiaoxiaoNeural',
      synthesize: async ({ text }) => {
        calls += 1;
        return { url: `audio/${calls}.mp3`, subtitlesUrl: `audio/${calls}.vtt`, duration: text.length };
      },
    },
  });
  assert.equal(result.documents, 1);
  assert.equal(result.audioManifests, 2);
  const list = JSON.parse(await readFile(resolve(temporary, '_site', 'data', 'documents.json'), 'utf8'));
  assert.equal(list.documents[0].title, '托管文档');
  assert.equal(list.documents[0].audio_error, null);
  const detail = JSON.parse(await readFile(resolve(temporary, '_site', 'data', 'documents', `${document.id}.json`), 'utf8'));
  assert.equal(detail.reading.content, '引言\n第一章 方法\n这是正文。');
  const manifest = JSON.parse(await readFile(resolve(temporary, '_site', 'data', 'audio', document.id, '1', 'content.json'), 'utf8'));
  assert.equal(manifest.chapters.length, 2);
  assert.equal(manifest.segments.length, 3);
  const feed = await readFile(resolve(temporary, '_site', 'rss', `${document.id}.xml`), 'utf8');
  assert.match(feed, /https:\/\/owner.github.io\/repository\/\?doc=/);
  const runtime = await readFile(resolve(temporary, '_site', 'runtime-config.js'), 'utf8');
  assert.match(runtime, /template=document.md/);
});

test('语音失败状态会写入已生成详情，等待同步文档也有安全空阅读对象', async (t) => {
  const temporary = await mkdtemp(resolve(tmpdir(), 'feishu-hosted-error-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const { state, document } = fixture();
  addHostedSubscription(state, 'https://example.feishu.cn/wiki/anotherToken123', '2026-01-02T00:00:00Z');
  await buildHostedSite(state, {
    outputDir: resolve(temporary, '_site'),
    publicDir: resolve(rootDir, 'public'),
    publicBaseUrl: 'https://owner.github.io/repository',
    tts: { synthesize: async () => { throw new Error('mock TTS failure'); } },
  });
  const detail = JSON.parse(await readFile(resolve(temporary, '_site', 'data', 'documents', `${document.id}.json`), 'utf8'));
  assert.match(detail.document.audio_error, /下次运行时自动重试/);
  const list = JSON.parse(await readFile(resolve(temporary, '_site', 'data', 'documents.json'), 'utf8'));
  assert.ok(list.documents.some((item) => item.audio_error));
  const pending = list.documents.find((item) => item.source_kind === 'wiki');
  const pendingDetail = JSON.parse(await readFile(resolve(temporary, '_site', 'data', 'documents', `${pending.id}.json`), 'utf8'));
  assert.equal(pendingDetail.reading.id, null);
  assert.equal(pendingDetail.reading.content, '');
});
