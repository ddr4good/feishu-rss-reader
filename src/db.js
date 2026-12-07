import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function snapshotHash(title, content) {
  return createHash('sha256').update(`${title}\n${content}`).digest('hex');
}

function mapDocument(row) {
  if (!row) return null;
  return { ...row, is_active: Boolean(row.is_active) };
}

export class Store {
  constructor(databasePath) {
    mkdirSync(dirname(databasePath), { recursive: true });
    this.db = new DatabaseSync(databasePath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY,
        source_url TEXT NOT NULL UNIQUE,
        source_token TEXT NOT NULL,
        source_kind TEXT NOT NULL CHECK(source_kind IN ('docx', 'wiki')),
        document_id TEXT,
        title TEXT NOT NULL DEFAULT '等待同步',
        content TEXT NOT NULL DEFAULT '',
        content_hash TEXT,
        revision_id INTEGER NOT NULL DEFAULT 0,
        source_edited_at TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_checked_at TEXT,
        last_error TEXT
      );
      CREATE TABLE IF NOT EXISTS versions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        revision_id INTEGER NOT NULL DEFAULT 0,
        source_edited_at TEXT,
        detected_at TEXT NOT NULL,
        UNIQUE(document_id, content_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_versions_document ON versions(document_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_versions_detected ON versions(detected_at DESC);
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  createDocument(source) {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO documents (id, source_url, source_token, source_kind, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, source.sourceUrl, source.sourceToken, source.sourceKind, now, now);
    return this.getDocument(id);
  }

  listDocuments({ activeOnly = false } = {}) {
    const where = activeOnly ? 'WHERE d.is_active = 1' : '';
    return this.db.prepare(`
      SELECT d.*, COUNT(v.id) AS version_count
      FROM documents d
      LEFT JOIN versions v ON v.document_id = d.id
      ${where}
      GROUP BY d.id
      ORDER BY COALESCE(d.last_checked_at, d.created_at) DESC
    `).all().map(mapDocument);
  }

  getDocument(id) {
    return mapDocument(this.db.prepare('SELECT * FROM documents WHERE id = ?').get(id));
  }

  getDocumentBySourceUrl(sourceUrl) {
    return mapDocument(this.db.prepare('SELECT * FROM documents WHERE source_url = ?').get(sourceUrl));
  }

  deleteDocument(id) {
    return this.db.prepare('DELETE FROM documents WHERE id = ?').run(id).changes > 0;
  }

  setActive(id, active) {
    this.db.prepare('UPDATE documents SET is_active = ?, last_error = NULL WHERE id = ?').run(active ? 1 : 0, id);
    return this.getDocument(id);
  }

  markCheck(id, error = null) {
    this.db.prepare('UPDATE documents SET last_checked_at = ?, last_error = ? WHERE id = ?')
      .run(new Date().toISOString(), error, id);
  }

  saveUnchanged(id, snapshot) {
    this.db.prepare(`
      UPDATE documents SET document_id = ?, title = ?, revision_id = ?, source_edited_at = ?,
        last_checked_at = ?, last_error = NULL WHERE id = ?
    `).run(snapshot.documentId, snapshot.title, snapshot.revisionId, snapshot.sourceEditedAt,
      new Date().toISOString(), id);
    return this.getDocument(id);
  }

  saveSnapshot(id, snapshot) {
    const now = new Date().toISOString();
    const hash = snapshotHash(snapshot.title, snapshot.content);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`
        INSERT INTO versions (document_id, title, content, content_hash, revision_id, source_edited_at, detected_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, snapshot.title, snapshot.content, hash, snapshot.revisionId, snapshot.sourceEditedAt, now);
      this.db.prepare(`
        UPDATE documents SET document_id = ?, title = ?, content = ?, content_hash = ?, revision_id = ?,
          source_edited_at = ?, updated_at = ?, last_checked_at = ?, last_error = NULL WHERE id = ?
      `).run(snapshot.documentId, snapshot.title, snapshot.content, hash, snapshot.revisionId,
        snapshot.sourceEditedAt, now, now, id);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { document: this.getDocument(id), hash, detectedAt: now };
  }

  listVersions(documentId, { includeContent = false, limit = 50 } = {}) {
    const fields = includeContent ? '*' : 'id, document_id, title, content_hash, revision_id, source_edited_at, detected_at';
    return this.db.prepare(`SELECT ${fields} FROM versions WHERE document_id = ? ORDER BY id DESC LIMIT ?`)
      .all(documentId, limit);
  }

  getVersion(documentId, versionId) {
    return this.db.prepare('SELECT * FROM versions WHERE document_id = ? AND id = ?').get(documentId, versionId);
  }

  listFeedItems({ documentId = null, limit = 50 } = {}) {
    const condition = documentId ? 'WHERE d.id = ?' : '';
    const params = documentId ? [documentId, limit] : [limit];
    return this.db.prepare(`
      SELECT v.id AS version_id, v.title, v.content, v.content_hash, v.revision_id,
        v.source_edited_at, v.detected_at, d.id AS document_id, d.source_url
      FROM versions v JOIN documents d ON d.id = v.document_id
      ${condition}
      ORDER BY v.detected_at DESC, v.id DESC LIMIT ?
    `).all(...params);
  }

  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : fallback;
  }

  setSetting(key, value) {
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(value));
  }

  close() {
    this.db.close();
  }
}
