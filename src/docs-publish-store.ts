import type { DatabaseSync } from 'node:sqlite';

interface PublishedFile {
  marker: string;
  owner: string;
  id: string | null;
  shared: number;
}

export class DocsPublishStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS docs_publish_files (
        folder TEXT NOT NULL, name TEXT NOT NULL, marker TEXT NOT NULL, owner TEXT NOT NULL,
        id TEXT, shared INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (folder, name)
      );
      CREATE TABLE IF NOT EXISTS docs_publish_audit (
        entry INTEGER PRIMARY KEY, at TEXT NOT NULL, folder TEXT NOT NULL, principal TEXT NOT NULL,
        discord_actor TEXT NOT NULL, channel TEXT, message TEXT, status TEXT NOT NULL, files TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS docs_publish_confirmation ON docs_publish_audit (folder, channel, message, entry);
    `);
  }

  get(folder: string, name: string): PublishedFile | undefined {
    return this.db.prepare('SELECT marker, owner, id, shared FROM docs_publish_files WHERE folder=? AND name=?')
      .get(folder, name) as PublishedFile | undefined;
  }

  reserve(folder: string, name: string, marker: string, owner: string) {
    this.db.prepare('INSERT INTO docs_publish_files (folder, name, marker, owner) VALUES (?, ?, ?, ?)')
      .run(folder, name, marker, owner);
  }

  identify(folder: string, name: string, id: string) {
    this.db.prepare('UPDATE docs_publish_files SET id=? WHERE folder=? AND name=?').run(id, folder, name);
  }

  markShared(folder: string, name: string) {
    this.db.prepare('UPDATE docs_publish_files SET shared=1 WHERE folder=? AND name=?').run(folder, name);
  }

  confirmation(folder: string, channel: string, message: string): { status: string; files: string } | undefined {
    return this.db.prepare(`SELECT status, files FROM docs_publish_audit
      WHERE folder=? AND channel=? AND message=? AND status IN ('started', 'completed') ORDER BY entry DESC LIMIT 1`)
      .get(folder, channel, message) as { status: string; files: string } | undefined;
  }

  audit(folder: string, principal: string, discordActor: string, channel: string | null, message: string | null,
    status: 'started' | 'completed' | 'failed', files: { name: string; sha256: string; id?: string }[]) {
    this.db.prepare(`INSERT INTO docs_publish_audit (at, folder, principal, discord_actor, channel, message, status, files)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(new Date().toISOString(), folder, principal, discordActor, channel, message, status, JSON.stringify(files));
  }
}
