import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseEnvLine(line) {
  const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
  if (!match) return null;
  let value = match[2];
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1);
  } else {
    value = value.replace(/\s+#.*$/, '').trim();
  }
  return [match[1], value.replace(/\\n/g, '\n')];
}

export function loadEnv(filePath = resolve(rootDir, '.env')) {
  if (!existsSync(filePath)) return;
  for (const line of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const parsed = parseEnvLine(line);
    if (parsed && process.env[parsed[0]] === undefined) {
      process.env[parsed[0]] = parsed[1];
    }
  }
}

loadEnv();

function integer(value, fallback, min, max) {
  const number = Number.parseInt(value ?? '', 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function boolean(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value ?? '').toLowerCase());
}

export const config = {
  rootDir,
  host: process.env.HOST || '127.0.0.1',
  port: integer(process.env.PORT, 3000, 1, 65535),
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || `http://127.0.0.1:${integer(process.env.PORT, 3000, 1, 65535)}`).replace(/\/+$/, ''),
  databasePath: process.env.DATABASE_PATH || resolve(rootDir, 'data', 'feishu-rss.db'),
  pollMinutes: integer(process.env.POLL_INTERVAL_MINUTES, 5, 1, 1440),
  feedToken: process.env.FEED_TOKEN || '',
  feishu: {
    appId: process.env.FEISHU_APP_ID || '',
    appSecret: process.env.FEISHU_APP_SECRET || '',
    apiBase: (process.env.FEISHU_API_BASE || 'https://open.feishu.cn').replace(/\/+$/, ''),
    authUrl: process.env.FEISHU_AUTH_URL || 'https://accounts.feishu.cn/oauth/v3/token',
  },
  notifyOnFirstSync: boolean(process.env.NOTIFY_ON_FIRST_SYNC),
  feishuBotWebhook: process.env.FEISHU_BOT_WEBHOOK || '',
  feishuBotSecret: process.env.FEISHU_BOT_SECRET || '',
  genericWebhookUrl: process.env.GENERIC_WEBHOOK_URL || '',
  requestTimeoutMs: integer(process.env.REQUEST_TIMEOUT_MS, 15000, 1000, 120000),
};

export function isFeishuConfigured() {
  return Boolean(config.feishu.appId && config.feishu.appSecret);
}
