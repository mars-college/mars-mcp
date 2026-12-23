import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { publishPage } from '../src/generated-page.js';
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
const screens = ['lobby', 'hall'].map((name, index) => ({
  name, id: randomUUID(), desiredGeneration: index + 2, choiceRevision: index * 5,
}));
const reply = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] });

function pageFixture(t: TestContext) {
  const root = mkdtempSync(`${tmpdir()}/generated-page-`);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const name = 'test.page';
  const source = `${root}/tool-page-generation/${name}`;
  const directory = `${root}/chiba-pages`;
  const prefix = 'https://pages.example/screens/';
  mkdirSync(source, { recursive: true });
  mkdirSync(directory);
  const html = '<body>original</body>';
  writeFileSync(`${source}/index.html`, html);
  const publish = () => {
    const stat = statSync(source, { bigint: true });
    return publishPage(root, name, `${stat.dev}:${stat.ino}:${stat.ctimeNs}`, { directory, prefix });
  };
  const digest = createHash('sha256').update(`index.html:${html.length}:${html}`).digest('hex');
  return { publish, source, directory, destination: `${directory}/${digest}`, url: `${prefix}${digest}/index.html` };
}

for (const target of ['inside', 'outside']) test(`publisher refuses a symlink pointing ${target} the page`, async t => {
  const { publish, source, directory } = pageFixture(t);
  const file = target === 'inside' ? `${source}/index.html` : `${source}/../other.css`;
  if (target === 'outside') writeFileSync(file, 'body {}');
  symlinkSync(file, `${source}/style.css`);
  await assert.rejects(publish(), /Invalid page entry/);
  assert.deepEqual(readdirSync(directory), []);
});

test('publisher preserves existing digest directories, including empty ones', async t => {
  const { publish, destination, url } = pageFixture(t);
  mkdirSync(destination);
  const inode = statSync(destination).ino;
  assert.equal(await publish(), url);
  assert.deepEqual(readdirSync(destination), []);
  writeFileSync(`${destination}/index.html`, 'installed');
  assert.equal(await publish(), url);
  assert.equal(statSync(destination).ino, inode);
  assert.equal(readFileSync(`${destination}/index.html`, 'utf8'), 'installed');
});

test('only verified static pages are published, always as non-app media', async t => {
  const { root } = file(t);
  const dir = `${root}/tool-page-generation`, directory = `${root}/chiba-pages`;
  mkdirSync(dir);
  mkdirSync(directory);
  const prefix = 'https://pages.example/screens/';
  const play = generatedPlayer(root, { directory, prefix });
  const name = `chiba-${randomUUID().replaceAll('-', '')}---${randomUUID()}`;
  const path = `${dir}/${name}.page`;
  mkdirSync(path);
  const html = '<body>test</body>';
  writeFileSync(`${path}/index.html`, html);
  const mediaId = randomUUID();
  let created = 0;
  const run = async (file: string) => {
    const stat = statSync(`${dir}/${file}`, { bigint: true });
    const url = `generated:${file}:${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
    return play('member', { node: 'hall', url }, t.signal, async (op, args) => {
      if (op === 'list_nodes') return reply({ items: screens });
      if (op === 'create_media') {
        created++;
        const body = args.body as { url: string };
        assert.match(body.url.slice(prefix.length), /^[0-9a-f]{64}\/index\.html$/);
        assert.equal(readFileSync(`${directory}/${body.url.slice(prefix.length)}`, 'utf8'), html);
        assert.deepEqual(body, { url: body.url, title: 'Chiba page', kind: 'web', appAccess: false,
          entryPoint: 'chiba-generated', generationRef: name.split('---')[1] });
        return reply({ id: mediaId, ...body });
      }
      assert.equal(op, 'play');
      assert.equal(args.mediaId, mediaId);
      assert.equal(args.expectedChoiceRevision, screens[1]!.choiceRevision);
      return reply({ playing: true });
    });
  };
  assert((await run(`../tool-page-generation/${name}.page`)).isError);
  for (const bad of ['style.css', 'server.php', 'secret.js', 'large.png', 'broken.png', 'mislabeled.jpg']) {
    const target = `${path}/${bad}`;
    if (bad === 'style.css') symlinkSync(`${path}/index.html`, target);
    else if (bad === 'secret.js') linkSync(`${path}/index.html`, target);
    else writeFileSync(target, bad === 'mislabeled.jpg' ? png : 'test');
    if (bad === 'large.png') truncateSync(target, 1024 * 1024);
    assert((await run(`${name}.page`)).isError, bad);
    rmSync(target);
  }
  assert.equal(created, 0);
  assert.deepEqual(readdirSync(directory), []);
  assert(!(await run(`${name}.page`)).isError);
  writeFileSync(`${dir}/${name}.html`, html);
  assert(!(await run(`${name}.html`)).isError);
  assert.equal(created, 2);
  assert.equal(readdirSync(directory).length, 1);
});

for (const video of [false, true]) test(`two overrides share one verified ${video ? 'video' : 'image'} and retain separate return policies`, async t => {
  const { root, bytes, name, reference } = file(t, video);
  const provenance = { entryPoint: 'chiba-generated', generationRef: name.split('---')[1]!.split('.')[0] };
  const play = generatedPlayer(root);
  const url = reference();
  const uploadId = randomUUID(), assetId = randomUUID(), mediaId = randomUUID();
  const chunks: Buffer[] = [];
  const plays: Record<string, unknown>[] = [];
  let uploads = 0, created = 0;
  async function delegate(op: string, args: Record<string, unknown>) {
    switch (op) {
      case 'list_nodes': return reply({ items: args.cursor ? screens.slice(1) : [
        { name: 'unassigned', id: randomUUID(), choiceRevision: 0 }, screens[0],
      ], page: { nextCursor: args.cursor ? null : 'next' } });
      case 'create_upload':
        uploads++;
        assert.deepEqual(args.body, { name: video ? 'chiba.mp4' : 'chiba.png', length: bytes.length,
          mediaType: video ? 'video/mp4' : 'image/png', ...provenance });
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
        assert.deepEqual(body, { ...body, ...provenance });
        assert.equal(body.kind, 'file');
        assert.equal(body.assetId, assetId);
        assert.equal(body.playback.fit, 'fit');
        return reply({ id: mediaId, kind: 'file' });
      }
      case 'play': {
        plays.push(args);
        const data = { playing: true, mediaId };
        return { ...reply(data), structuredContent: data };
      }
      default: throw new Error(op);
    }
  }
  const requests = [{ node: 'lobby' }, { node: 'hall', for_seconds: 100_000 }];
  const results = await Promise.all(requests.map(args => play('member', { ...args, url }, t.signal, delegate)));
  for (const result of results) {
    assert.equal(result.structuredContent?.playing, true);
    assert.equal(result.structuredContent?.mediaId, mediaId);
  }
  assert.equal(plays.length, requests.length);
  assert.deepEqual(new Set(plays), new Set(requests.map((args, i) => ({
    ...args, mediaId, nodeId: screens[i]!.id, expectedGeneration: screens[i]!.desiredGeneration,
    expectedChoiceRevision: screens[i]!.choiceRevision,
  }))));
  assert.equal(uploads, 1);
  assert.equal(created, 1);

  const refused = { isError: true, content: [{ type: 'text' as const, text: 'End reporting unsupported.' }] };
  for (const policy of [{ until_end: true }, { until_time: '2035-01-02T10:00:00-08:00' }]) {
    assert.equal(await play('member', { node: 'hall', url, ...policy }, t.signal, async (op, args) => {
      if (op !== 'play') return delegate(op, args);
      assert.deepEqual(args, { node: 'hall', nodeId: screens[1]!.id, expectedGeneration: 3, expectedChoiceRevision: 5, mediaId, ...policy });
      return refused;
    }), refused);
  }
  for (const invalid of [{ mediaId }, { for_seconds: 10, until_end: true }, { until_end: false }]) {
    assert((await play('member', { node: 'hall', url, ...invalid }, t.signal, delegate)).isError);
  }
});

for (const change of ['new assignment', 'reused name', 'same-generation MCP tune']) test(`generated play cannot overwrite a ${change} during upload`, async t => {
  const { root, bytes, reference } = file(t);
  const screen = { name: 'Gallery', id: randomUUID(), desiredGeneration: 4, choiceRevision: 7 };
  const uploadId = randomUUID(), mediaId = randomUUID();
  let current: string | undefined;
  let attempts = 0;
  const result = await generatedPlayer(root)('member', { node: 'gallery', url: reference() }, t.signal, async (op, args) => {
    switch (op) {
      case 'list_nodes': return reply({ items: [screen] });
      case 'create_upload': return reply({ id: uploadId, maxChunkBytes: bytes.length });
      case 'append_upload':
        if (change === 'new assignment') screen.desiredGeneration++;
        else if (change === 'reused name') screen.id = randomUUID();
        else screen.choiceRevision++;
        current = 'other content';
        return reply({ uploadOffset: bytes.length });
      case 'complete_upload':
        return reply({ id: randomUUID(), artifact: { digest: createHash('sha256').update(bytes).digest('hex') } });
      case 'create_media': return reply({ id: mediaId, kind: 'file' });
      case 'play':
        attempts++;
        assert.equal(args.node, 'Gallery');
        // A name-only play would replace whatever is at this name now.
        if ((args.nodeId !== undefined && args.nodeId !== screen.id) ||
            (args.expectedGeneration !== undefined && args.expectedGeneration !== screen.desiredGeneration) ||
            (args.expectedChoiceRevision !== undefined && args.expectedChoiceRevision !== screen.choiceRevision)) {
          return { ...reply({ message: 'The screen changed.' }), isError: true };
        }
        current = mediaId;
        return reply({ playing: true });
      default: throw new Error(op);
    }
  });
  assert.equal(attempts, 1);
  assert.equal(current, 'other content');
  assert(result.isError);
  assert.match(JSON.stringify(result.content), /screen changed/);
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
    const result = await generatedPlayer(root)('member', { node: 'lobby', url }, t.signal, async op => {
      operations.push(op);
      return reply({ items: screens });
    });
    assert(result.isError, attack);
    assert(operations.every(op => op === 'list_nodes'), attack);
  }
});
