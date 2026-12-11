"""Offline tests for skills/mars-discord: the local copy follows the change feed exactly."""
import contextlib
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('mars_discord', ROOT / 'skills/mars-discord/scripts/mars_discord.py')
client = importlib.util.module_from_spec(spec)
spec.loader.exec_module(client)


def message(id, channel, content, when='2026-12-01T00:00:00.000Z'):
    return {'op': 'upsert', 'id': id, 'channelId': channel, 'channel': 'c' + channel, 'authorId': '9', 'authorName': 'Ada',
            'timestamp': when, 'content': content, 'links': [], 'url': f'https://discord.com/channels/1/{channel}/{id}'}


class FakeRemote:
    """Serves discord_changes/discord_channels from a scripted change log, like the server does."""
    def __init__(self):
        self.epoch, self.log, self.visible, self.calls = 'a' * 16, [], {'10': 'general'}, []

    def call(self, name, arguments):
        self.calls.append((name, dict(arguments)))
        if name == 'discord_channels':
            return {'channels': [{'id': k, 'name': v, 'url': ''} for k, v in self.visible.items()]}
        after = 0
        if 'cursor' in arguments:
            epoch, _, seq = arguments['cursor'].partition('.')
            if epoch != self.epoch:
                return {'resync': True, 'reason': 'rebuilt.'}
            after = int(seq)
        wanted = [(s, c) for s, c in self.log if s > after and c['channelId'] in self.visible
                  and ('channels' not in arguments or c['channelId'] in arguments['channels'])]
        page, more = wanted[:arguments['limit']], len(wanted) > arguments['limit']
        head = page[-1][0] if more else (self.log[-1][0] if self.log else 0)
        return {'cursor': f'{self.epoch}.{head}', 'more': more, 'changes': [c for _, c in page]}

    def add(self, change):
        self.log.append(((self.log[-1][0] if self.log else 0) + 1, change))


class ClientTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.db = client.database(Path(self.dir.name) / 'copy.sqlite')
        self.remote = FakeRemote()

    def tearDown(self):
        self.db.close()
        self.dir.cleanup()

    def ids(self):
        return [row[0] for row in self.db.execute('SELECT id FROM messages ORDER BY id')]

    def test_follows_feed_through_edits_deletes_resync_and_access_changes(self):
        for i in range(1203):
            self.remote.add(message(str(1000 + i), '10', f'hello {i}'))
        self.assertEqual(client.sync_once(self.remote, self.db), (1203, 0, 0))
        self.assertEqual(len(self.ids()), 1203)
        pages = [c for c in self.remote.calls if c[0] == 'discord_changes']
        self.assertEqual(len(pages), 3)                       # 500 + 500 + 203
        self.assertNotIn('cursor', pages[0][1])

        self.remote.calls.clear()
        self.remote.add(message('1000', '10', 'hello 0, edited'))
        self.remote.add({'op': 'delete', 'id': '1001', 'channelId': '10'})
        self.assertEqual(client.sync_once(self.remote, self.db), (2, 0, 0))
        self.assertTrue(self.remote.calls[1][1]['cursor'].startswith('a' * 16))
        self.assertNotIn('1001', self.ids())
        self.assertEqual(self.db.execute("SELECT content FROM messages WHERE id = '1000'").fetchone()[0], 'hello 0, edited')
        hits = self.db.execute("SELECT m.id FROM messages_fts f JOIN messages m ON m.rowid = f.rowid WHERE messages_fts MATCH 'edited'").fetchall()
        self.assertEqual(hits, [('1000',)])

        # A newly visible channel's older history is backfilled from the start, without moving the main cursor.
        self.remote.visible['20'] = 'kitchen'
        cursor = client.state(self.db, 'cursor')
        self.remote.log.insert(0, (1, message('9000', '20', 'old kitchen note')))
        self.assertEqual(client.sync_once(self.remote, self.db)[1], 1)
        self.assertIn('9000', self.ids())
        self.assertEqual(client.state(self.db, 'cursor'), cursor)

        # Losing access removes that channel from the copy.
        del self.remote.visible['20']
        self.assertEqual(client.sync_once(self.remote, self.db)[2], 1)
        self.assertNotIn('9000', self.ids())

        # A rebuilt server archive forces a clean rebuild of the copy.
        self.remote.epoch = 'b' * 16
        with contextlib.redirect_stderr(io.StringIO()) as err:
            client.sync_once(self.remote, self.db)
        self.assertIn('Rebuilding', err.getvalue())
        self.assertEqual(len(self.ids()), 1202)
        self.assertTrue(client.state(self.db, 'cursor').startswith('b' * 16))


if __name__ == '__main__':
    unittest.main()
