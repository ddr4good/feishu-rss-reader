import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { buildAudioSegments, buildChapters } from '../shared/audio.js';
import { buildRss } from '../shared/rss.js';
import { hostedDocument, hostedFeedItems, hostedReading, hostedVersionList } from './hosted-state.js';

const EDGE_TTS_VOICES = [
  { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓（中文女声）', gender: 'Female', locale: 'zh-CN' },
  { id: 'zh-CN-XiaoyiNeural', name: '晓伊（中文女声）', gender: 'Female', locale: 'zh-CN' },
  { id: 'zh-CN-YunjianNeural', name: '云健（中文男声）', gender: 'Male', locale: 'zh-CN' },
  { id: 'zh-CN-YunxiNeural', name: '云希（中文男声）', gender: 'Male', locale: 'zh-CN' },
  { id: 'zh-CN-YunxiaNeural', name: '云夏（中文男声）', gender: 'Male', locale: 'zh-CN' },
  { id: 'zh-CN-YunyangNeural', name: '云扬（中文男声）', gender: 'Male', locale: 'zh-CN' },
  { id: 'zh-CN-liaoning-XiaobeiNeural', name: '晓北（东北话女声）', gender: 'Female', locale: 'zh-CN-liaoning' },
  { id: 'zh-CN-shaanxi-XiaoniNeural', name: '晓妮（陕西方言女声）', gender: 'Female', locale: 'zh-CN-shaanxi' },
  { id: 'zh-TW-HsiaoChenNeural', name: '曉臻（台灣女聲）', gender: 'Female', locale: 'zh-TW' },
  { id: 'zh-TW-YunJheNeural', name: '雲哲（台灣男聲）', gender: 'Male', locale: 'zh-TW' },
  { id: 'zh-TW-HsiaoYuNeural', name: '曉渝（台灣女聲）', gender: 'Female', locale: 'zh-TW' },
  { id: 'zh-HK-HiuGaaiNeural', name: '曉佳（香港女聲）', gender: 'Female', locale: 'zh-HK' },
  { id: 'zh-HK-HiuMaanNeural', name: '曉曼（香港女聲）', gender: 'Female', locale: 'zh-HK' },
  { id: 'zh-HK-WanLungNeural', name: '雲龍（香港男聲）', gender: 'Male', locale: 'zh-HK' },
  { id: 'en-US-JennyNeural', name: 'Jenny (English Female)', gender: 'Female', locale: 'en-US' },
  { id: 'en-US-GuyNeural', name: 'Guy (English Male)', gender: 'Male', locale: 'en-US' },
  { id: 'en-US-AriaNeural', name: 'Aria (English Female)', gender: 'Female', locale: 'en-US' },
  { id: 'en-US-DavisNeural', name: 'Davis (English Male)', gender: 'Male', locale: 'en-US' },
];

async function writeJson(outputDir, relativePath, payload) {
  await writeText(outputDir, relativePath, JSON.stringify(payload, null, 2));
}

async function writeText(outputDir, relativePath, content) {
  const filePath = resolve(outputDir, relativePath);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content);
}

function pendingReading(document) {
  return {
    id: null,
    title: document.title || '等待同步',
    content: '',
    detected_at: document.updatedAt || document.createdAt,
    revision_id: 0,
    summary: '',
    summary_mode: 'local',
    image_count: 0,
    image_understood_count: 0,
    filtered_line_count: 0,
    processing_warnings: [],
  };
}

async function createManifest(document, version, mode, tts, outputDir) {
  const reading = hostedReading(version);
  const text = mode === 'summary' ? reading.summary : reading.content;
  const segments = buildAudioSegments(text);
  if (!segments.length) return null;
  const BATCH = 4;
  const rendered = [];
  let offset = 0;
  for (let i = 0; i < segments.length; i += BATCH) {
    const batch = segments.slice(i, i + BATCH);
    const audios = await Promise.all(batch.map((segment) => tts.synthesize({
      text: segment.text, outputDir, voice: tts.defaultVoice, rate: tts.rate || 1,
    })));
    for (let j = 0; j < batch.length; j++) {
      const segment = batch[j];
      const audio = audios[j];
      rendered.push({
        index: segment.index,
        paragraphIndex: segment.paragraphIndex,
        text: segment.text,
        url: audio.url,
        subtitlesUrl: audio.subtitlesUrl || null,
        duration: audio.duration,
        start: offset,
        end: offset + audio.duration,
      });
      offset += audio.duration;
    }
  }
  const chapters = buildChapters(segments, mode).map((chapter) => ({
    ...chapter,
    start: rendered[chapter.segmentIndex]?.start || 0,
  }));
  return {
    mode,
    voice: tts.defaultVoice || 'zh-CN-XiaoxiaoNeural',
    rate: tts.rate || 1,
    engine: tts.engine || 'edge-tts',
    segments: rendered,
    chapters,
    totalDuration: offset,
  };
}

export async function buildHostedSite(state, options) {
  const outputDir = resolve(options.outputDir);
  const publicDir = resolve(options.publicDir);
  const baseUrl = String(options.publicBaseUrl || 'http://127.0.0.1:8080').replace(/\/+$/, '');
  const repositoryUrl = String(options.repositoryUrl || '').replace(/\/+$/, '');
  await rm(outputDir, { recursive: true, force: true });
  await mkdir(outputDir, { recursive: true });
  await cp(publicDir, outputDir, { recursive: true });
  const newIssueUrl = repositoryUrl ? `${repositoryUrl}/issues/new?template=document.md&labels=feishu-document` : '';
  await writeText(outputDir, '.nojekyll', '');
  await writeText(outputDir, 'runtime-config.js', `window.FEISHU_RSS_RUNTIME = ${JSON.stringify({
    hosted: true,
    baseUrl: './',
    repositoryUrl,
    newIssueUrl,
    submitProxyUrl: options.submitProxyUrl || '',
    submitToken: options.submitToken || '',
  }, null, 2)};\n`);

  const documents = [...state.documents].sort((left, right) => new Date(right.updatedAt) - new Date(left.updatedAt));
  let audioManifests = 0;
  for (const document of documents) {
    const latest = document.versions.at(-1);
    if (latest && options.tts) {
      document.audioError = null;
      const manifestResults = await Promise.allSettled(['content', 'summary'].map(async (mode) => {
          const manifest = await createManifest(document, latest, mode, options.tts, outputDir);
          if (manifest) await writeJson(outputDir, `data/audio/${document.id}/${latest.id}/${mode}.json`, manifest);
          return { mode, manifest };
        }));
      for (const result of manifestResults) {
        if (result.status === 'fulfilled' && result.value.manifest) audioManifests += 1;
        else if (result.status === 'rejected') {
          document.audioError = '语音生成失败，将在下次运行时自动重试';
          console.error(`[托管语音] ${document.id} ${result.reason?.message || 'unknown'}`);
        }
      }
    }

    const versions = hostedVersionList(document);
    const reading = hostedReading(latest) || pendingReading(document);
    const documentSummary = hostedDocument(document);
    await writeJson(outputDir, `data/documents/${document.id}.json`, {
      document: documentSummary, versions, reading,
    });
    for (const version of document.versions) {
      await writeJson(outputDir, `data/documents/${document.id}/versions/${version.id}.json`, {
        document: documentSummary, versions, reading: hostedReading(version),
      });
    }
    const feedUrl = `${baseUrl}/rss/${document.id}.xml`;
    await writeText(outputDir, `rss/${document.id}.xml`, buildRss({
      items: hostedFeedItems([document]), baseUrl, feedUrl,
      title: `${documentSummary.title} · 飞书听读`,
      description: `${documentSummary.title} 的更新订阅`,
    }));
  }
  await writeJson(outputDir, 'data/documents.json', { documents: documents.map(hostedDocument) });
  await writeText(outputDir, 'rss.xml', buildRss({
    items: hostedFeedItems(documents), baseUrl, feedUrl: `${baseUrl}/rss.xml`,
  }));
  await writeJson(outputDir, 'data/status.json', {
    hosted: true,
    feishuConfigured: Boolean(options.feishuConfigured),
    pushChannels: { feishuBot: false, genericWebhook: false },
    pollMinutes: Number(options.pollMinutes || 15),
    nextRunAt: null,
    syncing: false,
    publicBaseUrl: baseUrl,
    feedTokenProtected: false,
    allRssUrl: `${baseUrl}/rss.xml`,
    documentCount: documents.length,
    aiSummaryConfigured: Boolean(options.aiSummaryConfigured),
    visionConfigured: Boolean(options.visionConfigured),
    contentFilterEnabled: options.contentFilterEnabled !== false,
    ttsConfigured: Boolean(options.tts),
    tts: {
      enabled: Boolean(options.tts),
      configured: Boolean(options.tts),
      engine: options.tts?.engine || 'edge-tts',
      voices: EDGE_TTS_VOICES,
      defaultVoice: options.tts?.defaultVoice || 'zh-CN-XiaoxiaoNeural',
      autoGenerate: true,
    },
    repositoryUrl,
    newIssueUrl,
    workflowUrl: repositoryUrl ? `${repositoryUrl}/actions/workflows/hosted.yml` : '',
    generatedAt: new Date().toISOString(),
  });
  return { documents: documents.length, audioManifests, outputDir };
}
