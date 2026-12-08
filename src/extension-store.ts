import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { ExtensionEntry } from './extensions.js';

export interface StoredExtension extends ExtensionEntry {
  roles: string[];
  dueAt: number;
  fingerprint?: string;
}

export class ExtensionStore {
  private readonly bySlug: StatementSync;
  private readonly save: StatementSync;
  private readonly visible: StatementSync;
  private readonly approved: StatementSync;
  private readonly nextJob: StatementSync;
  private readonly total: StatementSync;
  private readonly owned: StatementSync;

  constructor(db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS extensions (
      slug TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL, enabled INTEGER NOT NULL,
      due_at INTEGER NOT NULL, value TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS extensions_jobs ON extensions(enabled, state, due_at);`);
    this.bySlug = db.prepare('SELECT value FROM extensions WHERE slug = ?');
    this.save = db.prepare(`INSERT INTO extensions (slug, owner, state, enabled, due_at, value) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(slug) DO UPDATE SET state=excluded.state, enabled=excluded.enabled, due_at=excluded.due_at, value=excluded.value`);
    this.visible = db.prepare(`SELECT value FROM extensions WHERE ? OR owner = ? OR (state = 'approved' AND enabled = 1) ORDER BY slug`);
    this.approved = db.prepare("SELECT value FROM extensions WHERE state = 'approved' AND enabled = 1 ORDER BY slug");
    this.nextJob = db.prepare(`SELECT value FROM extensions WHERE enabled = 1 AND due_at <= ? AND
      (CASE WHEN ? = 'queued' THEN state = 'queued' ELSE state IN ('approved', 'pending') END)
      ORDER BY due_at, slug LIMIT 1`);
    this.total = db.prepare('SELECT count(*) AS count FROM extensions');
    this.owned = db.prepare('SELECT count(*) AS count FROM extensions WHERE owner = ?');
  }

  get(slug: string): StoredExtension | undefined {
    const row = this.bySlug.get(slug);
    return row ? JSON.parse(row.value as string) as StoredExtension : undefined;
  }

  put(entry: StoredExtension): void {
    this.save.run(entry.slug, entry.owner, entry.state, Number(entry.enabled), entry.dueAt, JSON.stringify(entry));
  }

  list(subject: string, organizer: boolean): StoredExtension[] {
    return this.visible.all(Number(organizer), subject).map(row => JSON.parse(row.value as string) as StoredExtension);
  }

  published(): StoredExtension[] {
    return this.approved.all().map(row => JSON.parse(row.value as string) as StoredExtension);
  }

  job(kind: 'queued' | 'refresh', now: number): StoredExtension | undefined {
    const row = this.nextJob.get(now, kind);
    return row ? JSON.parse(row.value as string) as StoredExtension : undefined;
  }

  count(owner?: string): number {
    return Number((owner === undefined ? this.total.get() : this.owned.get(owner))?.count);
  }
}
