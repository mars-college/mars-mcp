import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { makerCache, rankTools } from '../src/discovery.js';

const requests = [
  ['put a video on the gallery screens tonight', 'cuelight__play'],
  ['schedule a show on a channel', 'cable__program_create'],
  ['is there flash flood risk', 'home__weather'],
  ["what's the battery at", 'home__power'],
  ['make a playlist', 'cuelight__create_playlist'],
  ['dim the lamps', 'lights_set'],
  ['cancel my calendar event', 'calendar_cancel_event'],
  ['find a shared document', 'files_search'],
  ['what is playing now on TV', 'cable__now_playing'],
  ['search discord for carpools', 'discord_search'],
  ['what screens are available', 'cuelight__list_nodes'],
  ['import media from the web', 'cuelight__import_media'],
  ['create a new channel', 'cable__channel_create'],
  ['restore a file', 'files_restore'],
  ['what is the air quality', 'home__air'],
  ['show me the campus', 'home__campus'],
  ['look up a preferred name', 'people_preferred_name'],
  ['add a clip to the lineup', 'cable__lineup_add'],
] as const;

test('plain-language tasks surface the intended tool in the first five', () => {
  const tools = ['cable__channel_update', 'cable__block_create', 'cable__channel_get', 'cable__channel_delete',
    'cuelight__get_node', 'cuelight__update_node', 'cuelight__list_media', 'cuelight__get_media', 'home__power_alert_rule',
    'home__power_watch', 'home__light_schedule', 'discord_channels', 'lights_list', 'calendar_events', 'files_list',
    ...requests.map(([, name]) => name)].map((name): Tool => ({ name, inputSchema: { type: 'object' } }));
  for (const [query, expected] of requests) {
    const results = rankTools(tools, query);
    assert(results.length <= 5);
    assert(results.some(t => t.name === expected), `${query}: ${results.map(t => t.name)}`);
  }
  assert.equal(rankTools(tools, 'home__power_alert_rule')[0]?.name, 'home__power_alert_rule');
});

test('maker lookup coalesces concurrent requests and hides lookup failures and mentions', async () => {
  let calls = 0;
  const resolve = makerCache(async id => {
    calls++;
    if (id === 'missing') throw new Error('unavailable');
    return '**Sample**\n<@123456789012345678>';
  });
  const names = await Promise.all([resolve('test'), resolve('test')]);
  assert.equal(calls, 1);
  assert.equal(names[0], 'Sample redacted');
  assert.equal(await resolve('missing'), 'unknown');
});
