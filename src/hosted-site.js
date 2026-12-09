import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { buildAudioSegments, buildChapters } from './audio.js';
import { buildRss } from './rss.js';
import { hostedDocument, hostedFeedItems, hostedReading, hostedVersionList } from './hosted-state.js';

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
  const rendered = [];
  let offset = 0;
  for (const segment of segments) {
    const audio = await tts.synthesize({
      text: segment.text,
      outputDir,
      voice: tts.defaultVoice,
      rate: tts.rate || 1,
    });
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
  }, null, 2)};\n`);

  const documents = [...state.documents].sort((left, right) => new Date(right.updatedAt) - new Date(left.updatedAt));
  let audioManifests = 0;
  for (const document of documents) {
    const latest = document.versions.at(-1);
    if (latest && options.tts) {
      document.audioError = null;
      for (const mode of ['content', 'summary']) {
        try {
          const manifest = await createManifest(document, latest, mode, options.tts, outputDir);
          if (manifest) {
            await writeJson(outputDir, `data/audio/${document.id}/${latest.id}/${mode}.json`, manifest);
            audioManifests += 1;
          }
        } catch (error) {
          document.audioError = '语音生成失败，将在下次运行时自动重试';
          console.error(`[托管语音] ${document.id} ${mode}：${error.message}`);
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
      voices: [{ id: options.tts?.defaultVoice || 'zh-CN-XiaoxiaoNeural', name: 'Edge 小小（中文女声）' }],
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
