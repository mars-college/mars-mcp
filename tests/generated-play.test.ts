import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { generatedPlayer } from '../src/generated-play.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const mp4 = Buffer.from('000000206674797069736f6d0000020069736f6d69736f32617663316d703431', 'hex');
function file(t: TestContext, video = false) {
  const root = mkdtempSync(`${tmpdir()}/generated-play-`);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = `${root}/tool-${video ? 'video' : 'image'}-generation`;
  mkdirSync(dir);
  const name = `chiba-${randomUUID().replaceAll('-', '')}---${randomUUID()}.${video ? 'mp4' : 'png'}`;
  const path = `${dir}/${name}`;
  const bytes = video ? mp4 : png;
  writeFileSync(path, bytes);
  const reference = () => {
    const stat = statSync(path, { bigint: true });
    return `generated:${name}:${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
  };
  return { root, dir, name, path, bytes, reference };
}
const screens = ['left-1', 'left-2'].map((name, index) => ({ name, id: randomUUID(), desiredGeneration: index + 2 }));
const reply = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] });

for (const video of [false, true]) test(`two plays share one verified ${video ? 'video' : 'image'} and use current screen generations`, async t => {
  const { root, bytes, reference } = file(t, video);
  const play = generatedPlayer(root);
  const url = reference();
  const uploadId = randomUUID(), assetId = randomUUID(), mediaId = randomUUID();
  const chunks: Buffer[] = [];
  const assigned: string[] = [];
  let uploads = 0, created = 0;
  async function delegate(op: string, args: Record<string, unknown>) {
    switch (op) {
      case 'list_nodes': return reply({ items: args.cursor ? screens.slice(1) : [
        { name: 'unassigned', id: randomUUID() }, screens[0],
      ], page: { nextCursor: args.cursor ? null : 'next' } });
      case 'create_upload':
        uploads++;
        assert.deepEqual(args.body, { name: video ? 'chiba.mp4' : 'chiba.png', length: bytes.length, mediaType: video ? 'video/mp4' : 'image/png' });
        return reply({ id: uploadId, maxChunkBytes: 16 });
      case 'append_upload':
        assert.equal(args.uploadId, uploadId);
        assert.equal(args.uploadOffset, chunks.length * 16);
        chunks.push(Buffer.from(String(args.data), 'base64'));
        return reply({ uploadOffset: Buffer.concat(chunks).length });
      case 'complete_upload':
        assert.equal(args.uploadId, uploadId);
        assert.deepEqual(Buffer.concat(chunks), bytes);
        return reply({ id: assetId, artifact: { digest: createHash('sha256').update(bytes).digest('hex') } });
      case 'create_media': {
        created++;
        const body = args.body as { kind: string; assetId: string; playback: { fit: string } };
        assert.equal(body.kind, 'file');
        assert.equal(body.assetId, assetId);
        assert.equal(body.playback.fit, 'fit');
        return reply({ id: mediaId, kind: 'file' });
      }
      case 'put_node_assignment': {
        const screen = screens.find(s => s.id === args.nodeId)!;
        assert.equal(args.ifMatch, `"generation:${screen.desiredGeneration}"`);
        assert.deepEqual(args.body, { mediaId, expectedGeneration: screen.desiredGeneration, deliveryMode: 'stream' });
        assigned.push(screen.name);
        return reply({ desiredGeneration: screen.desiredGeneration + 1, releaseDigest: screen.id });
      }
      case 'get_node_status': {
        const screen = screens.find(s => s.id === args.nodeId)!;
        return reply({ observedGeneration: screen.desiredGeneration + 1, renderingReleaseDigest: screen.id,
          reportedAt: new Date().toISOString(), currentContent: { releaseDigest: screen.id, state: 'playing' } });
      }
      default: throw new Error(op);
    }
  }
  const results = await Promise.all(screens.map(({ name: node }) => play('member', { node, url }, t.signal, delegate)));
  for (const result of results) {
    assert.equal(result.structuredContent?.playing, true);
    assert.equal(result.structuredContent?.mediaId, mediaId);
  }
  assert.deepEqual(assigned.sort(), ['left-1', 'left-2']);
  assert.equal(uploads, 1);
  assert.equal(created, 1);

  const unconfirmed = await play('member', { node: 'left-2', url }, t.signal, (op, args) => {
    if (op === 'get_node_status') return Promise.reject(new Error('connection closed'));
    return delegate(op, args);
  });
  assert.equal(unconfirmed.structuredContent?.playing, false);
  assert.equal(unconfirmed.structuredContent?.assignedGeneration, 4);
  assert.equal(unconfirmed.structuredContent?.mediaId, mediaId);
});

test('rejects traversal, links, swapped inode, malformed or oversized media before any upload', async t => {
  for (const attack of ['path', 'traversal', 'symlink', 'directory', 'hardlink', 'replace', 'type', 'size', 'video size']) {
    const { root, dir, path, reference } = file(t, attack === 'video size');
    let url = reference();
    const saved = `${root}/elsewhere`;
    switch (attack) {
      case 'path': url = `file://${path}`; break;
      case 'traversal': url = url.replace('generated:', 'generated:../'); break;
      case 'symlink': renameSync(path, saved); symlinkSync(saved, path); url = reference(); break;
      case 'directory': renameSync(dir, saved); symlinkSync(saved, dir); url = reference(); break;
      case 'hardlink': linkSync(path, saved); url = reference(); break;
      case 'replace': renameSync(path, saved); writeFileSync(path, png); break;
      case 'type': writeFileSync(path, mp4); url = reference(); break;
      case 'size': truncateSync(path, 20 * 1024 ** 2 + 1); url = reference(); break;
      case 'video size': truncateSync(path, 128 * 1024 ** 2 + 1); url = reference(); break;
    }
    const operations: string[] = [];
    const result = await generatedPlayer(root)('member', { node: 'left-1', url }, t.signal, async op => {
      operations.push(op);
      return reply({ items: screens });
    });
    assert(result.isError, attack);
    assert(operations.every(op => op === 'list_nodes'), attack);
  }
});
