import type { DatabaseSync, StatementSync } from 'node:sqlite';

export type WriteActor = { principal: string; discordActor: string; channel: string | null; message: string | null };

export class DriveAudit {
  private readonly insert: StatementSync;

  constructor(db: DatabaseSync) {
    // Keep the existing audit table and its historical rows across the tool cutover.
    db.exec(`CREATE TABLE IF NOT EXISTS docs_publish_audit (
      entry INTEGER PRIMARY KEY, at TEXT NOT NULL, folder TEXT NOT NULL, principal TEXT NOT NULL,
      discord_actor TEXT NOT NULL, channel TEXT, message TEXT, status TEXT NOT NULL, files TEXT NOT NULL
    )`);
    this.insert = db.prepare(`INSERT INTO docs_publish_audit (at, folder, principal, discord_actor, channel, message, status, files)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  }

  audit(folder: string, actor: WriteActor, status: 'started' | 'completed' | 'failed',
    file: { name: string; sha256: string; id?: string }) {
    this.insert.run(new Date().toISOString(), folder, actor.principal, actor.discordActor, actor.channel, actor.message,
      status, JSON.stringify([file]));
  }
}
