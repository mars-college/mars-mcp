#!/usr/bin/env python3
"""Keep a local, searchable copy of the Mars Discord messages you can read (Python 3.10+, standard library only).

Commands:
  sync [--watch SECONDS]       pull every change since the last sync into the local copy
  channels                     channels in the local copy, with counts and newest message
  recent [--channel C] [--hours H] [--limit N]
  search QUERY [--channel C] [--since ISO] [--limit N]
  export [--since ISO] [--channel C]   JSON lines, oldest first, for reading in bulk
  stats

Authentication comes from the sibling mars-mcp skill: either a saved Discord device login
(`mars.py login`, at most 15 minutes) or, for unattended syncing, a registered agent key
(`--agent-key KEY --agent-id ID`, which mints a fresh bearer for every run).
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
HELPERS = Path(os.environ.get('MARS_MCP_SKILL_SCRIPTS', HERE.parent.parent / 'mars-mcp' / 'scripts'))


def load_helper():
    path = HELPERS / 'mars.py'
    if not path.is_file():
        sys.exit(f'mars-discord: the mars-mcp skill helper was not found at {path}. Install the mars-mcp skill next to this one '
                 'or set MARS_MCP_SKILL_SCRIPTS to its scripts directory.')
    spec = importlib.util.spec_from_file_location('mars_helper', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


mars = load_helper()


class Remote:
    def __init__(self, base: str, agent_key: str | None, agent_id: str | None):
        self.base = base
        self.agent_key, self.agent_id = agent_key, agent_id
        self.token: str | None = None
        self.minted = 0.0

    def bearer(self) -> str:
        if self.agent_key and self.agent_id:
            # Signed agent bearers last five minutes; mint a new one well before that.
            if not self.token or time.time() - self.minted > 180:
                result = subprocess.run([sys.executable, '-I', str(HELPERS / 'mars-agent.py'), '--base-url', self.base, 'token',
                                         '--key', self.agent_key, '--agent-id', self.agent_id],
                                        capture_output=True, text=True, timeout=60)
                if result.returncode != 0:
                    raise mars.ClientError('Could not mint an agent bearer: ' + result.stderr.strip()[:300])
                self.token, self.minted = result.stdout.strip(), time.time()
            return self.token
        return mars.load_credentials(self.base)

    def call(self, name: str, arguments: dict) -> dict:
        token = self.bearer()
        payload = mars.mcp(self.base, token, 'tools/call', {'name': name, 'arguments': arguments})
        if 'error' in payload:
            raise mars.ClientError(f'{name} failed: ' + json.dumps(payload['error'])[:300].replace(token, '[REDACTED]'))
        result = payload['result']
        if result.get('isError'):
            text = ' '.join(item.get('text', '') for item in result.get('content', []))
            raise mars.ClientError(f'{name} failed: {text[:300]}')
        return result.get('structuredContent') or json.loads(result['content'][0]['text'])


def database(path: Path) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    db = sqlite3.connect(path)
    os.chmod(path, 0o600)
    db.executescript('''
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS channels (id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT);
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, author_id TEXT NOT NULL, author_name TEXT NOT NULL,
        timestamp TEXT NOT NULL, content TEXT NOT NULL, links TEXT NOT NULL, url TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS messages_time ON messages(timestamp, id);
      CREATE INDEX IF NOT EXISTS messages_channel ON messages(channel_id, timestamp);
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(content, author_name, content='messages', content_rowid='rowid');
      CREATE TRIGGER IF NOT EXISTS m_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, content, author_name) VALUES (new.rowid, new.content, new.author_name); END;
      CREATE TRIGGER IF NOT EXISTS m_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content, author_name) VALUES ('delete', old.rowid, old.content, old.author_name); END;
      CREATE TRIGGER IF NOT EXISTS m_au AFTER UPDATE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content, author_name) VALUES ('delete', old.rowid, old.content, old.author_name);
        INSERT INTO messages_fts(rowid, content, author_name) VALUES (new.rowid, new.content, new.author_name); END;
    ''')
    return db


def state(db, key, value=None):
    if value is None:
        row = db.execute('SELECT value FROM state WHERE key = ?', (key,)).fetchone()
        return row[0] if row else None
    db.execute('INSERT INTO state(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', (key, value))


def apply(db, changes):
    for change in changes:
        if change['op'] == 'delete':
            db.execute('DELETE FROM messages WHERE id = ?', (change['id'],))
        else:
            db.execute('''INSERT INTO messages(id, channel_id, author_id, author_name, timestamp, content, links, url)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET channel_id=excluded.channel_id,
              author_id=excluded.author_id, author_name=excluded.author_name, timestamp=excluded.timestamp,
              content=excluded.content, links=excluded.links, url=excluded.url''',
                       (change['id'], change['channelId'], change['authorId'], change['authorName'], change['timestamp'],
                        change['content'], json.dumps(change.get('links', [])), change['url']))


def drain(remote, db, cursor=None, channels=None, save=True):
    count = 0
    while True:
        arguments = {'limit': 500}
        if cursor:
            arguments['cursor'] = cursor
        if channels:
            arguments['channels'] = channels
        page = remote.call('discord_changes', arguments)
        if page.get('resync'):
            if not save:
                raise mars.ClientError('Unexpected resync during a channel backfill; run sync again.')
            print(f"mars-discord: {page.get('reason', 'resync required')} Rebuilding the local copy.", file=sys.stderr)
            db.execute('DELETE FROM messages')
            db.execute("DELETE FROM state WHERE key = 'cursor'")
            db.commit()
            cursor = None
            continue
        apply(db, page['changes'])
        count += len(page['changes'])
        cursor = page['cursor']
        if save:
            state(db, 'cursor', cursor)
        db.commit()
        if not page['more']:
            return count


def sync_once(remote, db):
    known = {row[0] for row in db.execute('SELECT id FROM channels')}
    had_cursor = state(db, 'cursor') is not None
    listed = remote.call('discord_channels', {})['channels']
    visible = {item['id']: item for item in listed}
    for item in listed:
        db.execute('INSERT INTO channels(id, name, url) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, url=excluded.url',
                   (item['id'], item['name'], item.get('url')))
    lost = known - visible.keys()
    for channel in lost:
        db.execute('DELETE FROM messages WHERE channel_id = ?', (channel,))
        db.execute('DELETE FROM channels WHERE id = ?', (channel,))
    db.commit()
    changed = drain(remote, db, state(db, 'cursor'))
    # A channel that became visible after our cursor moved on has older history we never saw.
    gained = sorted(visible.keys() - known) if had_cursor else []
    for start in range(0, len(gained), 100):
        changed += drain(remote, db, None, gained[start:start + 100], save=False)
    db.execute("INSERT INTO state(key, value) VALUES ('synced_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
               (time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),))
    db.commit()
    return changed, len(gained), len(lost)


def rows(db, sql, params):
    db.row_factory = sqlite3.Row
    out = [dict(row) | {'links': json.loads(row['links'])} if 'links' in row.keys() else dict(row) for row in db.execute(sql, params)]
    db.row_factory = None
    return out


def channel_filter(db, value):
    if not value:
        return None
    row = db.execute('SELECT id FROM channels WHERE id = ? OR name = ? OR name = ?', (value, value, value.lstrip('#'))).fetchone()
    if not row:
        sys.exit(f'mars-discord: no channel named {value!r} in the local copy (run channels).')
    return row[0]


SELECT = '''SELECT m.id, c.name AS channel, m.channel_id, m.author_name, m.author_id, m.timestamp, m.content, m.links, m.url
  FROM messages m LEFT JOIN channels c ON c.id = m.channel_id'''


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--base-url', type=mars.base_url, default=os.environ.get('MARS_MCP_URL', 'https://mcp.mars.college'))
    parser.add_argument('--db', type=Path, help='Local copy (default: $XDG_DATA_HOME/mars-discord/<server>.sqlite)')
    parser.add_argument('--agent-key', default=os.environ.get('MARS_AGENT_KEY'))
    parser.add_argument('--agent-id', default=os.environ.get('MARS_AGENT_ID'))
    commands = parser.add_subparsers(dest='command', required=True)
    sync = commands.add_parser('sync')
    sync.add_argument('--watch', type=int, metavar='SECONDS', help='Keep syncing at this interval (at least 60)')
    commands.add_parser('channels')
    commands.add_parser('stats')
    recent = commands.add_parser('recent')
    recent.add_argument('--channel')
    recent.add_argument('--hours', type=float, default=24)
    recent.add_argument('--limit', type=int, default=100)
    search = commands.add_parser('search')
    search.add_argument('query')
    search.add_argument('--channel')
    search.add_argument('--since')
    search.add_argument('--limit', type=int, default=20)
    export = commands.add_parser('export')
    export.add_argument('--since')
    export.add_argument('--channel')
    args = parser.parse_args(argv)

    root = Path(os.environ.get('XDG_DATA_HOME', str(Path.home() / '.local' / 'share'))) / 'mars-discord'
    db = database(args.db or root / (hashlib.sha256(args.base_url.encode()).hexdigest()[:16] + '.sqlite'))
    try:
        if args.command == 'sync':
            remote = Remote(args.base_url, args.agent_key, args.agent_id)
            while True:
                changed, gained, lost = sync_once(remote, db)
                total = db.execute('SELECT COUNT(*) FROM messages').fetchone()[0]
                print(json.dumps({'changes': changed, 'channels_gained': gained, 'channels_lost': lost, 'messages': total}))
                if not args.watch:
                    return 0
                time.sleep(max(60, args.watch))
        if args.command == 'channels':
            print(json.dumps(rows(db, '''SELECT c.id, c.name, COUNT(m.id) AS messages, MAX(m.timestamp) AS newest
              FROM channels c LEFT JOIN messages m ON m.channel_id = c.id GROUP BY c.id ORDER BY newest DESC''', ()), indent=1))
        elif args.command == 'stats':
            print(json.dumps({'messages': db.execute('SELECT COUNT(*) FROM messages').fetchone()[0],
                              'channels': db.execute('SELECT COUNT(*) FROM channels').fetchone()[0],
                              'authors': db.execute('SELECT COUNT(DISTINCT author_id) FROM messages').fetchone()[0],
                              'oldest': db.execute('SELECT MIN(timestamp) FROM messages').fetchone()[0],
                              'newest': db.execute('SELECT MAX(timestamp) FROM messages').fetchone()[0],
                              'synced_at': state(db, 'synced_at')}, indent=1))
        elif args.command == 'recent':
            since = time.strftime('%Y-%m-%dT%H:%M:%S', time.gmtime(time.time() - args.hours * 3600))
            channel = channel_filter(db, args.channel)
            print(json.dumps(rows(db, SELECT + ' WHERE m.timestamp >= ? AND (? IS NULL OR m.channel_id = ?) ORDER BY m.timestamp DESC, m.id DESC LIMIT ?',
                                  (since, channel, channel, args.limit)), ensure_ascii=False, indent=1))
        elif args.command == 'search':
            terms = ' AND '.join('"' + t.replace('"', '') + '"' for t in args.query.split() if t.strip('"'))
            if not terms:
                sys.exit('mars-discord: give at least one search word.')
            channel = channel_filter(db, args.channel)
            print(json.dumps(rows(db, SELECT + ''' JOIN messages_fts f ON f.rowid = m.rowid WHERE messages_fts MATCH ?
              AND (? IS NULL OR m.channel_id = ?) AND m.timestamp >= ? ORDER BY bm25(messages_fts), m.timestamp DESC LIMIT ?''',
                                  (terms, channel, channel, args.since or '', args.limit)), ensure_ascii=False, indent=1))
        elif args.command == 'export':
            channel = channel_filter(db, args.channel)
            for row in rows(db, SELECT + ' WHERE m.timestamp >= ? AND (? IS NULL OR m.channel_id = ?) ORDER BY m.timestamp, m.id',
                            (args.since or '', channel, channel)):
                print(json.dumps(row, ensure_ascii=False))
        return 0
    except mars.ClientError as error:
        print(f'mars-discord: {error}', file=sys.stderr)
        return 1
    finally:
        db.close()


if __name__ == '__main__':
    sys.exit(main())
