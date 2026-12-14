import type { DatabaseSync } from 'node:sqlite';

export interface AgentRecord {
  id: string;
  guildId: string;
  ownerId: string;
  name: string;
  kind: 'member' | 'service';
  credential: 'keypair' | 'pat';
  roles: string[];
  publicKey: string | null;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
  expiresAt: number | null;
  enrolled: boolean;
}

const columns = `id, guild_id AS guildId, owner_id AS ownerId, name, kind, credential, roles,
  public_key AS publicKey, created_at AS createdAt, last_used_at AS lastUsedAt,
  revoked_at AS revokedAt, expires_at AS expiresAt`;

type AgentRow = Omit<AgentRecord, 'roles' | 'enrolled'> & { roles: string };
function decode(row: unknown): AgentRecord {
  const value = row as AgentRow;
  return { ...value, roles: JSON.parse(value.roles) as string[], enrolled: value.publicKey !== null };
}

export class AgentStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY NOT NULL, guild_id TEXT NOT NULL, owner_id TEXT NOT NULL, name TEXT NOT NULL,
      kind TEXT NOT NULL, credential TEXT NOT NULL, roles TEXT NOT NULL, public_key TEXT,
      created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER, expires_at INTEGER
    ); CREATE INDEX IF NOT EXISTS agents_scope ON agents(guild_id, kind, owner_id, name);`);
  }

  list(guild: string, owner: string, organizer: boolean): AgentRecord[] {
    return this.db.prepare(`SELECT ${columns} FROM agents WHERE guild_id = ?
      AND ((kind = 'member' AND owner_id = ?) OR (kind = 'service' AND ? = 1))
      ORDER BY created_at DESC, name, id`).all(guild, owner, Number(organizer)).map(decode);
  }

  get(id: string): AgentRecord | undefined {
    const row = this.db.prepare(`SELECT ${columns} FROM agents WHERE id = ?`).get(id);
    return row ? decode(row) : undefined;
  }

  nameInUse(guild: string, owner: string, kind: AgentRecord['kind'], name: string, time: number): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM agents WHERE guild_id = ? AND name = ?
      AND (owner_id = ? OR (? = 'service' AND kind = 'service'))
      AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`).get(guild, name, owner, kind, time));
  }

  create(agent: AgentRecord): void {
    this.db.prepare(`INSERT INTO agents (id, guild_id, owner_id, name, kind, credential, roles, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(agent.id, agent.guildId, agent.ownerId, agent.name, agent.kind, agent.credential,
        JSON.stringify(agent.roles), agent.createdAt, agent.expiresAt);
  }

  enroll(id: string, key: string, expiresAt: number | null = null): void {
    this.db.prepare('UPDATE agents SET public_key = ?, expires_at = ? WHERE id = ?').run(key, expiresAt, id);
  }

  revoke(guild: string, owner: string, organizer: boolean, id: string, time: number): boolean {
    const result = this.db.prepare(`UPDATE agents SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND guild_id = ?
      AND ((kind = 'member' AND owner_id = ?) OR (kind = 'service' AND ? = 1))`)
      .run(time, id, guild, owner, Number(organizer));
    return result.changes !== 0;
  }

  touch(id: string, time: number): void {
    this.db.prepare('UPDATE agents SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL AND (last_used_at IS NULL OR last_used_at < ?)')
      .run(time, id, time);
  }
}
