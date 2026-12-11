import { appendFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { SummaryService, VisionService } from '../shared/ai.js';
import { EdgeTtsService } from '../hosted/edge-tts.js';
import { FeishuCookieClient } from '../hosted/feishu-cookie.js';
import { FeishuClient } from '../src/feishu.js';
import { buildHostedSite } from '../hosted/hosted-site.js';
import { parseSubmittedUrl } from '../hosted/hosted-state.js';
import { readHostedState, syncHostedDocuments, writeHostedState } from '../hosted/hosted-sync.js';
import { DocumentProcessor } from '../shared/processor.js';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function boolean(value, fallback = false) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function defaultPagesUrl(env) {
  const repository = env.GITHUB_REPOSITORY || '';
  const [owner, name] = repository.split('/');
  if (!owner || !name) return 'http://127.0.0.1:8080';
  return name.toLowerCase() === `${owner.toLowerCase()}.github.io`
    ? `https://${owner}.github.io`
    : `https://${owner}.github.io/${name}`;
}

async function writeSummary(result, site) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  const failed = result.results.filter((item) => item.status === 'error').length;
  const updated = result.results.filter((item) => ['added', 'updated'].includes(item.status)).length;
  await appendFile(process.env.GITHUB_STEP_SUMMARY, [
    '## 飞书听读托管任务',
    '',
    `- 检查文档：${result.results.length}`,
    `- 新增或更新：${updated}`,
    `- 读取失败：${failed}`,
    `- 站点文档：${site.documents}`,
    `- 音频清单：${site.audioManifests}`,
    '',
  ].join('\n'));
}

export async function main() {
  const args = parseArgs({
    options: {
      url: { type: 'string' },
      state: { type: 'string' },
      output: { type: 'string' },
      'no-tts': { type: 'boolean' },
    },
  }).values;
  const issueBody = process.env.ISSUE_BODY || '';
  const submittedInput = args.url || process.env.SUBMITTED_URL || (issueBody ? parseSubmittedUrl(issueBody) : '');
  const submittedUrl = submittedInput ? parseSubmittedUrl(submittedInput) : '';
  const statePath = resolve(args.state || process.env.HOSTED_STATE_PATH || resolve(rootDir, 'state', 'hosted.json'));
  const outputDir = resolve(args.output || process.env.HOSTED_OUTPUT_DIR || resolve(rootDir, '_site'));
  const state = await readHostedState(statePath);

  const hasOfficialCredentials = Boolean(process.env.FEISHU_APP_ID && process.env.FEISHU_APP_SECRET);
  const client = hasOfficialCredentials ? new FeishuClient({
    appId: process.env.FEISHU_APP_ID,
    appSecret: process.env.FEISHU_APP_SECRET,
    apiBase: (process.env.FEISHU_API_BASE || 'https://open.feishu.cn').replace(/\/+$/, ''),
    authUrl: process.env.FEISHU_AUTH_URL || 'https://accounts.feishu.cn/oauth/v3/token',
    timeoutMs: Number(process.env.REQUEST_TIMEOUT_MS || 15000),
  }) : null;
  let cookieClient = null;
  if (process.env.FEISHU_COOKIES_JSON) {
    try {
      cookieClient = new FeishuCookieClient({
        cookies: process.env.FEISHU_COOKIES_JSON,
        timeoutMs: Number(process.env.FEISHU_BROWSER_TIMEOUT_MS || 60000),
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
      });
    } catch (error) {
      console.warn(`[飞书] Cookie 配置不可用：${error.message}`);
    }
  }

  const summarizer = new SummaryService({
    baseUrl: process.env.AI_BASE_URL || '',
    apiKey: process.env.AI_API_KEY || '',
    model: process.env.AI_MODEL || '',
    timeoutMs: Number(process.env.AI_TIMEOUT_MS || 60000),
  });
  const vision = new VisionService({
    baseUrl: process.env.VISION_BASE_URL || '',
    apiKey: process.env.VISION_API_KEY || '',
    model: process.env.VISION_MODEL || '',
    timeoutMs: Number(process.env.VISION_TIMEOUT_MS || 90000),
  });
  const processor = new DocumentProcessor({
    summarizer,
    vision,
    filterEnabled: boolean(process.env.CONTENT_FILTER_ENABLED, true),
    defaultCustomRules: process.env.CONTENT_FILTER_RULES || '',
    maxImages: Number(process.env.VISION_MAX_IMAGES || 6),
  });
  const result = await syncHostedDocuments(state, {
    submittedUrl,
    client,
    cookieClient,
    processor,
  });
  await writeHostedState(statePath, state);

  const ttsEnabled = !args['no-tts'] && boolean(process.env.EDGE_TTS_ENABLED, true);
  const tts = ttsEnabled ? new EdgeTtsService({
    defaultVoice: process.env.EDGE_TTS_VOICE || 'zh-CN-XiaoxiaoNeural',
    rate: Number(process.env.EDGE_TTS_RATE || 1),
    cacheDir: process.env.EDGE_TTS_CACHE_DIR || resolve(rootDir, '.cache', 'hosted-audio'),
    pythonPath: process.env.EDGE_TTS_PYTHON || 'python',
  }) : null;
  const repositoryUrl = process.env.REPOSITORY_URL
    || (process.env.GITHUB_REPOSITORY ? `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${process.env.GITHUB_REPOSITORY}` : '');
  const site = await buildHostedSite(state, {
    outputDir,
    publicDir: resolve(rootDir, 'public'),
    publicBaseUrl: process.env.PUBLIC_BASE_URL || defaultPagesUrl(process.env),
    repositoryUrl,
    pollMinutes: Number(process.env.POLL_INTERVAL_MINUTES || 15),
    feishuConfigured: Boolean(client || cookieClient),
    aiSummaryConfigured: summarizer.enabled,
    visionConfigured: vision.enabled,
    contentFilterEnabled: processor.filterEnabled,
    tts,
    submitProxyUrl: process.env.SUBMIT_PROXY_URL || '',
    submitToken: process.env.SUBMIT_TOKEN || '',
  });
  await writeSummary(result, site);
  console.log(`[托管] 已生成 ${site.documents} 篇文档、${site.audioManifests} 份音频清单：${outputDir}`);
  return { result, site };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(`[托管任务失败] ${error.message}`);
    process.exitCode = 1;
  });
}
