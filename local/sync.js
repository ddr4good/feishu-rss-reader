import { EventEmitter } from 'node:events';
import { parseDocumentUrl } from '../src/feishu.js';
import { snapshotHash } from './db.js';
import { DocumentProcessor } from '../shared/processor.js';

function hasRetryableWarnings(document) {
  return Array.isArray(document?.processing_warnings)
    && document.processing_warnings.some((warning) => /失败|缺少可用数据/.test(String(warning)));
}

export class SyncService extends EventEmitter {
  constructor({ store, client, notifier, baseUrl, notifyOnFirstSync = false, processor = new DocumentProcessor() }) {
    super();
    this.store = store;
    this.client = client;
    this.notifier = notifier;
    this.baseUrl = baseUrl;
    this.notifyOnFirstSync = notifyOnFirstSync;
    this.processor = processor;
    this.activeDocuments = new Set();
    this.syncingAll = false;
  }

  async addDocument(url) {
    const source = parseDocumentUrl(url);
    if (this.store.getDocumentBySourceUrl(source.sourceUrl)) {
      const error = new Error('这篇文档已经在订阅列表中');
      error.status = 409;
      throw error;
    }
    const document = this.store.createDocument(source);
    const result = await this.syncDocument(document.id);
    return { document: this.store.getDocument(document.id), result };
  }

  async syncDocument(id) {
    const document = this.store.getDocument(id);
    if (!document) {
      const error = new Error('文档不存在');
      error.status = 404;
      throw error;
    }
    if (this.activeDocuments.has(id)) return { status: 'busy', document };
    this.activeDocuments.add(id);
    try {
      const customRules = this.store.getSetting('contentFilterRules', this.processor.defaultCustomRules);
      const snapshot = await this.client.fetchDocument(document, { includeImages: this.processor.includeImages, maxImages: this.processor.maxImages });
      const sourceHash = this.processor.sourceHash(snapshot, customRules);
      const isInitial = !document.content_hash;
      if (!isInitial && document.source_hash === sourceHash && document.summary_mode && !hasRetryableWarnings(document)) {
        const unchanged = this.store.saveUnchanged(id, { ...snapshot, sourceHash });
        return { status: 'unchanged', document: unchanged };
      }
      const processed = await this.processor.process(snapshot, { customRules });
      const hash = snapshotHash(processed.title, processed.content);
      if (!isInitial && document.content_hash === hash) {
        const unchanged = this.store.saveUnchanged(id, processed);
        return { status: 'unchanged', document: unchanged };
      }
      const saved = this.store.saveSnapshot(id, processed);
      const type = isInitial ? 'document.added' : 'document.updated';
      let notifications = [];
      if (!isInitial || this.notifyOnFirstSync) {
        notifications = await this.notifier.notifyUpdate(saved.document, this.baseUrl);
      }
      const result = {
        status: isInitial ? 'added' : 'updated',
        document: saved.document,
        notifications,
      };
      this.emit('change', { type, ...result });
      return result;
    } catch (error) {
      this.store.markCheck(id, error.message);
      return { status: 'error', error: error.message, document: this.store.getDocument(id) };
    } finally {
      this.activeDocuments.delete(id);
    }
  }

  async syncAll() {
    if (this.syncingAll) return { status: 'busy', results: [] };
    this.syncingAll = true;
    try {
      const documents = this.store.listDocuments({ activeOnly: true });
      const results = [];
      for (const document of documents) {
        results.push(await this.syncDocument(document.id));
      }
      return { status: 'completed', checkedAt: new Date().toISOString(), results };
    } finally {
      this.syncingAll = false;
    }
  }
}
