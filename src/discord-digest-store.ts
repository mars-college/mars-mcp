import type { DatabaseSync } from 'node:sqlite';

export interface DigestSummary {
  id: string;
  revision: number;
  cursor: string;
  text: string;
  updated: number;
}

export interface Candidate { id: string; revision: number; cursor: string; text: string; pending: number; latest: string }
export interface OverallSource { id: string; revision: number; cursor: string; name: string }
export interface DigestMessage { id: string; author: string; time: string; content: string }
interface Overall { text: string; sources: OverallSource[]; updated: number; currentFormat: boolean }
interface DigestCycle {
  started: number; phase: 'backfill' | 'steady'; kind: 'channels' | 'overall'; count: number;
  prompt: number; generated: number; elapsed: number; complete: boolean;
}

const LOW = '0'.repeat(20);
const READY_COUNT = 12;
const QUIET_MS = 15 * 60_000;
const OVERALL_FORMAT = 2;

export class DiscordDigestStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS discord_digest_channels (
        id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0,
        cursor TEXT NOT NULL DEFAULT '${LOW}', summary TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS discord_digest_overall (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), summary TEXT NOT NULL,
        sources TEXT NOT NULL, updated INTEGER NOT NULL
      );
      -- Keep the original overall table writable by an earlier deployed revision.
      CREATE TABLE IF NOT EXISTS discord_digest_overall_format (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), updated INTEGER NOT NULL, format INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS discord_digest_cycles (
        started INTEGER NOT NULL, phase TEXT NOT NULL, kind TEXT NOT NULL, count INTEGER NOT NULL,
        prompt_tokens INTEGER NOT NULL, completion_tokens INTEGER NOT NULL, wall_ms INTEGER NOT NULL, complete INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS discord_digest_cycles_started ON discord_digest_cycles(started);
      CREATE TRIGGER IF NOT EXISTS digest_late_message AFTER INSERT ON messages BEGIN
        UPDATE discord_digest_channels SET revision=revision+1, cursor='${LOW}', summary='', updated=0
        WHERE id=new.channel AND new.id <= cursor;
      END;
      CREATE TRIGGER IF NOT EXISTS digest_removed_message AFTER DELETE ON messages BEGIN
        UPDATE discord_digest_channels SET revision=revision+1, cursor='${LOW}', summary='', updated=0 WHERE id=old.channel;
      END;
      CREATE TRIGGER IF NOT EXISTS digest_changed_message AFTER UPDATE OF content, author_name ON messages
      WHEN old.content IS NOT new.content OR old.author_name IS NOT new.author_name BEGIN
        UPDATE discord_digest_channels SET revision=revision+1, cursor='${LOW}', summary='', updated=0 WHERE id=new.channel;
      END;
    `);
  }

  candidates(channels: ReadonlyMap<string, string>, now: number): Candidate[] {
    const ids = JSON.stringify([...channels.keys()]);
    this.db.prepare(`DELETE FROM discord_digest_channels WHERE id NOT IN (SELECT value FROM json_each(?))`).run(ids);
    this.db.prepare(`INSERT OR IGNORE INTO discord_digest_channels (id)
      SELECT value FROM json_each(?) WHERE EXISTS (SELECT 1 FROM messages WHERE channel = value)`).run(ids);
    const rows = this.db.prepare(`SELECT d.id, d.revision, d.cursor, d.summary AS text,
        (SELECT timestamp FROM messages WHERE channel=d.id AND id>d.cursor ORDER BY id DESC LIMIT 1) AS latest,
        (SELECT count(*) FROM (SELECT 1 FROM messages WHERE channel=d.id AND id>d.cursor LIMIT ?)) AS pending
      FROM discord_digest_channels d ORDER BY d.updated, d.id`).all(READY_COUNT) as unknown as Candidate[];
    return rows.filter(row => row.pending >= READY_COUNT || (row.pending > 0 && now - Date.parse(row.latest) >= QUIET_MS));
  }

  messages(channel: Candidate, limit: number): DigestMessage[] {
    return this.db.prepare(`SELECT id, author_name AS author, timestamp AS time, content
      FROM messages WHERE channel=? AND id>? ORDER BY id LIMIT ?`).all(channel.id, channel.cursor, limit) as unknown as DigestMessage[];
  }

  saveChannel(channel: Candidate, cursor: string, count: number, text: string, now: number): boolean {
    // An archive page may insert a late message into the in-flight prefix.
    // Never advance past that message unless it was in the model input.
    return this.db.prepare(`UPDATE discord_digest_channels SET cursor=?, summary=?, updated=?
      WHERE id=? AND revision=? AND cursor=?
      AND (SELECT count(*) FROM messages WHERE channel=? AND id>? AND id<=?)=?`)
      .run(cursor, text, now, channel.id, channel.revision, channel.cursor, channel.id, channel.cursor, cursor, count)
      .changes !== 0;
  }

  recordCycle({ started, phase, kind, count, prompt, generated, elapsed, complete }: DigestCycle): void {
    this.db.prepare('INSERT INTO discord_digest_cycles VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(started, phase, kind, count, prompt, generated, elapsed, Number(complete));
    this.db.prepare('DELETE FROM discord_digest_cycles WHERE started < ?').run(started - 30 * 24 * 60 * 60_000);
  }

  channels(): DigestSummary[] {
    return this.db.prepare(`SELECT id, revision, cursor, summary AS text, updated
      FROM discord_digest_channels WHERE summary <> '' ORDER BY id`).all() as unknown as DigestSummary[];
  }

  overall(): Overall | undefined {
    const row = this.db.prepare(`SELECT summary AS text, sources, o.updated, f.format
      FROM discord_digest_overall o LEFT JOIN discord_digest_overall_format f ON f.updated=o.updated`).get();
    if (!row) return;
    return { text: row.text as string, updated: row.updated as number, sources: JSON.parse(row.sources as string),
      currentFormat: row.format === OVERALL_FORMAT };
  }

  updateOverallSources(sources: OverallSource[]): void {
    this.db.prepare('UPDATE discord_digest_overall SET sources=? WHERE singleton=1').run(JSON.stringify(sources));
  }

  saveOverall(sources: OverallSource[], text: string, now: number) {
    this.db.prepare(`INSERT INTO discord_digest_overall VALUES (1, ?, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET summary=excluded.summary, sources=excluded.sources, updated=excluded.updated`)
      .run(text, JSON.stringify(sources), now);
    this.db.prepare(`INSERT INTO discord_digest_overall_format VALUES (1, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET updated=excluded.updated, format=excluded.format`).run(now, OVERALL_FORMAT);
  }
}
