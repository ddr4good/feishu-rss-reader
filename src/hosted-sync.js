import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { addHostedSubscription, normalizeHostedState, recordHostedSnapshot } from './hosted-state.js';

export function emptyHostedState() {
  return { schemaVersion: 1, documents: [] };
}

export async function readHostedState(filePath) {
  try {
    return normalizeHostedState(JSON.parse(await readFile(filePath, 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') return emptyHostedState();
    throw error;
  }
}

export async function writeHostedState(filePath, state) {
  const target = resolve(filePath);
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(normalizeHostedState(state), null, 2)}\n`);
  await rename(temporary, target);
}

function safeError(error) {
  return String(error?.message || '同步失败').replace(/[\r\n]+/g, ' ').slice(0, 500);
}

export async function fetchHostedSnapshot(document, options = {}) {
  const { client, cookieClient } = options;
  if (client) {
    try {
      return await client.fetchDocument(document, {
        includeImages: Boolean(options.processor?.includeImages),
        maxImages: options.processor?.maxImages || 6,
      });
    } catch (error) {
      if (!cookieClient) throw error;
      console.warn(`[飞书] 官方接口读取 ${document.id} 失败，改用浏览器 Cookie：${safeError(error)}`);
    }
  }
  if (cookieClient) return cookieClient.fetchDocument(document);
  throw new Error('未配置飞书自建应用凭证或浏览器 Cookie');
}

export async function syncHostedDocuments(state, options = {}) {
  let targets = state.documents.filter((document) => document.isActive !== false);
  let submittedDocument = null;
  if (options.submittedUrl) {
    const added = addHostedSubscription(state, options.submittedUrl, options.now);
    submittedDocument = added.document;
    targets = [added.document];
  }

  const results = [];
  for (const document of targets) {
    try {
      const snapshot = await fetchHostedSnapshot(document, options);
      const processed = await options.processor.process(snapshot);
      const recorded = recordHostedSnapshot(document, processed, options.now);
      results.push({
        id: document.id,
        status: recorded.changed ? (recorded.version.id === 1 ? 'added' : 'updated') : 'unchanged',
        version: recorded.version.id,
      });
    } catch (error) {
      const message = safeError(error);
      if (document.lastError !== message) {
        document.lastCheckedAt = options.now ? new Date(options.now).toISOString() : new Date().toISOString();
        document.lastError = message;
      }
      results.push({ id: document.id, status: 'error', error: message });
    }
  }
  return { document: submittedDocument, results };
}
