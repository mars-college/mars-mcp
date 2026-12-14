import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { AgentAuth } from '../src/agent-auth.js';
import { loadAuthConfig, servicePrincipalWarnings } from '../src/auth-config.js';
import { AuthStore, now } from '../src/auth-store.js';
import { MarsAuthProvider } from '../src/auth.js';
import type { AuthConfig } from '../src/auth-types.js';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const DAY = 86_400;

function withEnv<T>(values: Record<string, string | undefined>, run: () => T): T {
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) value === undefined ? delete process.env[key] : process.env[key] = value;
  try { return run(); } finally {
    for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
}

function baseConfig(overrides: Partial<AuthConfig> = {}): AuthConfig {
  return { issuer: 'http://127.0.0.1:4400', resource: 'http://127.0.0.1:4400/mcp', databasePath: ':memory:',
    discordClientId: '', discordClientSecret: '', discordGuildId: '3', roleMap: {}, sessionTtl: 900, ...overrides };
}

test('MARS_SERVICE_PRINCIPALS accepts expiries and a rotation overlap, and stays compatible without them', () => {
  const load = (principals: unknown) => withEnv({ DISCORD_ROLE_MAP: '{"1530672526420738129":"mars-2027"}',
    MARS_SERVICE_PRINCIPALS: JSON.stringify(principals) }, () => loadAuthConfig('https://mcp.example.test/'));
  const legacy = load([{ name: 'openclaw', tokenSha256: sha('old'), roles: ['member', 'mars-2027'] }]);
  assert.equal(legacy.servicePrincipals![0]!.expiresAt, undefined, 'the current openclaw entry still loads unchanged');

  const rotating = load([{ name: 'openclaw', tokenSha256: sha('new'), roles: ['mars-2027'], expiresAt: '2027-06-30',
    previous: { tokenSha256: sha('old'), expiresAt: '2027-01-07T12:00:00Z' } }]);
  assert.equal(rotating.servicePrincipals![0]!.expiresAt, Date.parse('2027-06-30T23:59:59Z') / 1000, 'a date means the end of that UTC day');
  assert.equal(rotating.servicePrincipals![0]!.previous!.expiresAt, Date.parse('2027-01-07T12:00:00Z') / 1000);

  for (const bad of [
    [{ name: 'a', tokenSha256: sha('x'), roles: [], expiresAt: 'next year' }],
    [{ name: 'a', tokenSha256: sha('x'), roles: [], expiresAt: '2027-02-30T25:00Z' }],
    [{ name: 'a', tokenSha256: sha('x'), roles: [], previous: { tokenSha256: sha('y') } }],
    [{ name: 'a', tokenSha256: sha('x'), roles: [], previous: { tokenSha256: sha('x'), expiresAt: '2027-01-01' } }],
    [{ name: 'a', tokenSha256: sha('x'), roles: [] }, { name: 'b', tokenSha256: sha('y'), roles: [], previous: { tokenSha256: sha('x'), expiresAt: '2027-01-01' } }],
  ]) assert.throws(() => load(bad), undefined, JSON.stringify(bad));
});

test('static service tokens honour expiry and the previous token only until its own expiry', async () => {
  const time = now();
  const config = baseConfig({ servicePrincipals: [
    { name: 'openclaw', tokenSha256: sha('new'), roles: ['mars-2027'], expiresAt: time + 30 * DAY,
      previous: { tokenSha256: sha('old'), expiresAt: time + DAY } },
    { name: 'legacy', tokenSha256: sha('legacy'), roles: ['member'] },
    { name: 'lapsed', tokenSha256: sha('lapsed'), roles: ['member'], expiresAt: time - 1 },
  ] });
  const store = new AuthStore(config.databasePath);
  try {
    const provider = new MarsAuthProvider(store, config);
    const fresh = await provider.verifyAccessToken('new');
    assert.equal(fresh.extra?.subject, 'service:openclaw');
    assert.equal(fresh.expiresAt, time + 30 * DAY, 'the real expiry is reported, not "never"');
    const old = await provider.verifyAccessToken('old');
    assert.equal(old.extra?.subject, 'service:openclaw', 'both tokens act as the same principal during the overlap');
    assert.equal(old.expiresAt, time + DAY);
    assert.equal((await provider.verifyAccessToken('legacy')).expiresAt, Number.MAX_SAFE_INTEGER);
    await assert.rejects(provider.verifyAccessToken('lapsed'), /expired/);

    const later = Date.now() + 2 * DAY * 1000;
    const realNow = Date.now;
    Date.now = () => later;
    try {
      await assert.rejects(provider.verifyAccessToken('old'), /expired/);
      assert.equal((await provider.verifyAccessToken('new')).extra?.subject, 'service:openclaw');
    } finally { Date.now = realNow; }
  } finally { store.close(); }

  const warnings = servicePrincipalWarnings(config, time);
  assert.deepEqual(warnings.map(line => line.split(' ').slice(0, 3).join(' ')), [
    'service principal legacy', 'service principal lapsed']);
  assert.match(warnings[0]!, /has no expiresAt/);
  assert.match(warnings[1]!, /expired on .* and is refused/);
  assert.match(servicePrincipalWarnings(config, time + 20 * DAY).join('\n'), /openclaw expires on .*; rotate it[\s\S]*remove the expired previous token/);
});

test('service-agent settings default safely and refuse organizer powers', () => {
  const load = (env: Record<string, string | undefined>) => withEnv({ DISCORD_ROLE_MAP: '{}', MARS_SERVICE_AGENT_ROLES: undefined,
    MARS_SERVICE_AGENT_TTL_DAYS: undefined, ...env }, () => loadAuthConfig('https://mcp.example.test/'));
  assert.deepEqual(load({}).serviceAgentRoles, ['member', 'mars-2027']);
  assert.equal(load({}).serviceAgentTtl, 90 * DAY);
  assert.deepEqual(load({ MARS_SERVICE_AGENT_ROLES: 'mars-2027, kitchen' }).serviceAgentRoles, ['mars-2027', 'kitchen']);
  assert.equal(load({ MARS_SERVICE_AGENT_TTL_DAYS: '30' }).serviceAgentTtl, 30 * DAY);
  for (const roles of ['organizer', 'mars-2027,organizer', 'public', 'bad role']) {
    assert.throws(() => load({ MARS_SERVICE_AGENT_ROLES: roles }), /MARS_SERVICE_AGENT_ROLES/, roles);
  }
  for (const days of ['0', '366', '1.5', 'forever']) {
    assert.throws(() => load({ MARS_SERVICE_AGENT_TTL_DAYS: days }), /MARS_SERVICE_AGENT_TTL_DAYS/, days);
  }
});

test('service agents enrolled before expiries existed expire one TTL after creation', () => {
  const config = baseConfig({ discordClientId: '1', discordClientSecret: 'x', serviceAgentTtl: 10 * DAY });
  const store = new AuthStore(config.databasePath);
  try {
    const agents = new AgentAuth(store, config);
    const organizer = { subject: '51', guildId: '3', username: 'Organizer', roles: ['member', 'organizer'], membershipAt: now() };
    const { agent } = agents.register(organizer, { name: 'old_service', kind: 'service', credential: 'keypair', roles: ['mars-2027'] });
    const publicKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url');
    store.agents.enroll(agent.id, publicKey); // The old code stored no expiry for enrolled agents.
    assert.equal(store.agents.get(agent.id)!.expiresAt, null);
    assert.equal(agents.list(organizer)[0]!.expiresAt, agent.createdAt + 10 * DAY);
  } finally { store.close(); }
});
