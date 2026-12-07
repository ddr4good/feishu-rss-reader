import { EventEmitter } from 'node:events';
import { parseDocumentUrl } from './feishu.js';
import { snapshotHash } from './db.js';

export class SyncService extends EventEmitter {
  constructor({ store, client, notifier, baseUrl, notifyOnFirstSync = false }) {
    super();
    this.store = store;
    this.client = client;
    this.notifier = notifier;
    this.baseUrl = baseUrl;
    this.notifyOnFirstSync = notifyOnFirstSync;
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
      const snapshot = await this.client.fetchDocument(document);
      const hash = snapshotHash(snapshot.title, snapshot.content);
      const isInitial = !document.content_hash;
      if (!isInitial && document.content_hash === hash) {
        const unchanged = this.store.saveUnchanged(id, snapshot);
        return { status: 'unchanged', document: unchanged };
      }
      const saved = this.store.saveSnapshot(id, snapshot);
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
