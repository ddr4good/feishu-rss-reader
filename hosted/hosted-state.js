// INVARIANT: version IDs are monotonically increasing per document
// INVARIANT: contentHash is deterministic for same title+content
// INVARIANT: recordHostedSnapshot with same contentHash does not create new version (unless processing changed)
// INVARIANT: versions are capped at 50, oldest pruned first
import { createHash } from 'node:crypto';
import { parseDocumentUrl } from '../src/feishu.js';

function hash(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function nowIso(value) {
  return value ? new Date(value).toISOString() : new Date().toISOString();
}

export function normalizeHostedState(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.documents)) {
    throw new Error('托管订阅状态格式无效');
  }
  return { schemaVersion: 1, documents: value.documents };
}

export function hostedDocumentId(url) {
  const source = parseDocumentUrl(url);
  return `doc-${hash(source.sourceUrl).slice(0, 20)}`;
}

export function parseSubmittedUrl(input) {
  const candidates = String(input || '').match(/https?:\/\/[^\s<>"']+/gi) || [];
  const urls = [];
  for (const candidate of candidates) {
    try {
      const source = parseDocumentUrl(candidate.replace(/[)\]}，。；;]+$/g, ''));
      if (!urls.includes(source.sourceUrl)) urls.push(source.sourceUrl);
    } catch { /* Ignore unrelated links in issue templates. */ }
  }
  if (urls.length !== 1) throw new Error('提交内容必须且只能包含一个有效的飞书 docx 或 wiki 链接');
  return urls[0];
}

export function addHostedSubscription(state, url, detectedAt) {
  const source = parseDocumentUrl(url);
  const existing = state.documents.find((document) => document.sourceUrl === source.sourceUrl);
  if (existing) return { document: existing, added: false };
  const now = nowIso(detectedAt);
  const document = {
    id: hostedDocumentId(source.sourceUrl),
    ...source,
    title: '等待同步',
    isActive: true,
    createdAt: now,
    updatedAt: now,
    lastCheckedAt: null,
    lastError: null,
    versions: [],
  };
  state.documents.push(document);
  return { document, added: true };
}

function versionFromSnapshot(document, snapshot, detectedAt) {
  return {
    id: (document.versions.at(-1)?.id || 0) + 1,
    title: String(snapshot.title || '未命名文档'),
    content: String(snapshot.content || ''),
    contentHash: hash(`${snapshot.title || ''}\n${snapshot.content || ''}`),
    sourceHash: snapshot.sourceHash || null,
    summary: String(snapshot.summary || ''),
    summaryMode: snapshot.summaryMode || 'local',
    imageCount: Number(snapshot.imageCount || 0),
    imageUnderstoodCount: Number(snapshot.imageUnderstoodCount || 0),
    filteredLineCount: Number(snapshot.filteredLineCount || 0),
    processingWarnings: Array.isArray(snapshot.processingWarnings) ? snapshot.processingWarnings.map(String) : [],
    revisionId: Number(snapshot.revisionId || 0),
    sourceEditedAt: snapshot.sourceEditedAt || null,
    detectedAt,
  };
}

function processingSignature(version) {
  return JSON.stringify({
    title: version.title,
    contentHash: version.contentHash,
    sourceHash: version.sourceHash,
    summary: version.summary,
    summaryMode: version.summaryMode,
    imageCount: version.imageCount,
    imageUnderstoodCount: version.imageUnderstoodCount,
    filteredLineCount: version.filteredLineCount,
    processingWarnings: version.processingWarnings,
    revisionId: version.revisionId,
    sourceEditedAt: version.sourceEditedAt,
  });
}

export function recordHostedSnapshot(document, snapshot, detectedAtInput) {
  const detectedAt = nowIso(detectedAtInput);
  const next = versionFromSnapshot(document, snapshot, detectedAt);
  const latest = document.versions.at(-1);
  if (latest && latest.contentHash === next.contentHash) {
    const reprocessed = processingSignature(latest) !== processingSignature(next);
    const recovered = document.lastError != null;
    const titleChanged = document.title !== next.title;
    if (!reprocessed && !recovered && !titleChanged) {
      return { changed: false, reprocessed: false, stateChanged: false, version: latest };
    }
    Object.assign(latest, next, { id: latest.id, detectedAt: latest.detectedAt });
    document.title = next.title;
    document.lastCheckedAt = detectedAt;
    document.lastError = null;
    return { changed: false, reprocessed, stateChanged: true, version: latest };
  }
  next.id = (latest?.id || 0) + 1;
  document.versions.push(next);
  if (document.versions.length > 50) document.versions.splice(0, document.versions.length - 50);
  document.title = next.title;
  document.lastCheckedAt = detectedAt;
  document.lastError = null;
  document.updatedAt = detectedAt;
  return { changed: true, reprocessed: false, stateChanged: true, version: next };
}

export function hostedReading(version) {
  if (!version) return null;
  return {
    id: version.id,
    title: version.title,
    content: version.content,
    detected_at: version.detectedAt,
    revision_id: version.revisionId,
    summary: version.summary,
    summary_mode: version.summaryMode,
    image_count: version.imageCount,
    image_understood_count: version.imageUnderstoodCount,
    filtered_line_count: version.filteredLineCount,
    processing_warnings: version.processingWarnings || [],
  };
}

export function hostedDocument(document) {
  const latest = document.versions.at(-1);
  return {
    id: document.id,
    title: latest?.title || document.title,
    source_url: document.sourceUrl,
    source_kind: document.sourceKind,
    content_hash: latest?.contentHash || null,
    revision_id: latest?.revisionId || 0,
    excerpt: String(latest?.summary || latest?.content || '').replace(/\s+/g, ' ').trim().slice(0, 180),
    version_count: document.versions.length,
    is_active: document.isActive !== false,
    created_at: document.createdAt,
    updated_at: document.updatedAt,
    last_checked_at: document.lastCheckedAt,
    last_error: document.lastError || null,
    audio_error: document.audioError || null,
  };
}

export function hostedVersionList(document) {
  return [...document.versions].reverse().map((version) => ({
    ...hostedReading(version),
    content: undefined,
  }));
}

export function hostedFeedItems(documents, documentId = null) {
  return documents.filter((document) => !documentId || document.id === documentId).flatMap((document) =>
    document.versions.map((version) => ({
      ...hostedReading(version),
      version_id: version.id,
      document_id: document.id,
      source_url: document.sourceUrl,
    }))).sort((left, right) => new Date(right.detected_at) - new Date(left.detected_at)).slice(0, 50);
}
