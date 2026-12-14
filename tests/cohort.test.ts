import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadAuthConfig } from '../src/auth-config.js';
import { DEFAULT_REQUIRED_ROLES, hasRequiredRole } from '../src/discord-membership.js';

const roleMap = { '1530672526420738129': 'mars-2027', '1387780155124224101': 'mars-2026', '755131860023116047': 'organizer', '1323715562534338623': 'organizer' };

function withEnv<T>(values: Record<string, string | undefined>, run: () => T): T {
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) value === undefined ? delete process.env[key] : process.env[key] = value;
  try { return run(); } finally {
    for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
}

test('the default gate admits Mars 2027 and organizers only', () => {
  assert.deepEqual(DEFAULT_REQUIRED_ROLES, ['1530672526420738129', 'organizer']);
  const config = { roleMap };
  assert.equal(hasRequiredRole(config, ['1530672526420738129']), true);
  assert.equal(hasRequiredRole(config, ['755131860023116047']), true, 'either organizer role ID qualifies');
  assert.equal(hasRequiredRole(config, ['1323715562534338623']), true);
  assert.equal(hasRequiredRole(config, ['1387780155124224101']), false, 'past cohorts do not qualify');
  assert.equal(hasRequiredRole(config, []), false, 'the implicit member role never qualifies');
  assert.equal(hasRequiredRole({ roleMap, requiredRoles: ['mars-2026'] }, ['1387780155124224101']), true, 'community names work too');
  assert.equal(hasRequiredRole({ roleMap, requiredRoles: ['member'] }, ['99']), false);
});

test('AUTH_REQUIRED_ROLES defaults, parses and rejects lockouts or bypasses', () => {
  const base = { DISCORD_ROLE_MAP: JSON.stringify(roleMap), AUTH_REQUIRED_ROLES: undefined };
  const load = (env: Record<string, string | undefined>) => withEnv({ ...base, ...env }, () => loadAuthConfig('https://mcp.example.test/'));
  assert.deepEqual(load({}).requiredRoles, ['1530672526420738129', 'organizer']);
  assert.deepEqual(load({ AUTH_REQUIRED_ROLES: ' mars-2027 , organizer,mars-2027 ' }).requiredRoles, ['mars-2027', 'organizer']);
  assert.deepEqual(load({ AUTH_REQUIRED_ROLES: '123456789' }).requiredRoles, ['123456789']);
  for (const value of ['member', 'public', 'mars-2099', 'bad role']) {
    assert.throws(() => load({ AUTH_REQUIRED_ROLES: value }), /AUTH_REQUIRED_ROLES/, value);
  }
});
