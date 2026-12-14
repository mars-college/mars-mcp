# Review fixes, December 2026

Fixes from the 12 Dec 2026 review of mars-mcp as the "Mars capability tray" for Mars College 2027
participants. Branch `review-fixes-2026-12`, based on `6ada020` (origin/main, the commit deployed
on 14 Dec). Nothing here is pushed or deployed. Rate limiting is unchanged on purpose: gene wants
the combined limits kept.

Tests: `TMPDIR=<scratch dir> npm test` passes 105 of 105 (94 before; 11 new or extended). `npm run typecheck` is clean.

The preservation branch `deployed-2026-12-09` points at `6862da4`, the detached HEAD deployed from
9 to 14 Dec. Its three commits are already on origin/main as `b3551e4`, `6bf029a` and `4fe6a5b`
(the same patches, rebased). The branch only keeps the old hashes reachable and can be deleted.

## 1. Only Mars 2027 participants and organizers can sign in (`44bad77`)

- Discord sign-in (MCP OAuth, device helper, and the `/files`, `/agents` and `/extensions` pages)
  now requires one of `AUTH_REQUIRED_ROLES`. Entries are Discord role IDs or community role names.
  The default is `1530672526420738129,organizer`: the Mars 2027 role, or either organizer role.
  Members without one of these roles see a "Mars 2027 members only" page that says to ask an
  organizer for the role. In the OAuth flow the page also links back to the client with
  `error=access_denied`.
- OAuth refresh used to renew for 30 days for anyone with any mapped role, which included every
  past cohort. Each refresh now applies the same gate, and a refused refresh deletes the grant.
- Member agents (key pair and PAT) act for their owner, so they stop at the next membership
  check (15 s cache) once the owner loses the role.
- An explicit `AUTH_REQUIRED_ROLES` name that `DISCORD_ROLE_MAP` never produces fails startup,
  so a typo cannot lock everyone out. `member` and `public` are refused.
- Code: `src/discord-membership.ts` (`hasRequiredRole`), `src/auth-browser.ts`, `src/auth.ts`,
  `src/agent-auth.ts`, `src/auth-config.ts`.
- Tests: `tests/cohort.test.ts`. Also in `tests/browser.test.ts`: the refusal page for OAuth,
  device and web sign-in, and refresh ending when the role is removed. In
  `tests/agents.test.ts`: member agents stop. Fixtures that test content-role removal now keep a
  separate cohort role, so those tests still check what they did before.

## 2. Restart loop from links-sync (outside this repo, not applied)

`/data/mars/opt/links-sync/sync-useful-links.py --catalog-only` set `changed = True`
unconditionally. `mars-mit-diet-sync.timer` calls it every 15 minutes, so mars-mcp restarted
every 15 minutes (338 restarts in 7 days).

Proposed patch: `/data/mars/opt/links-sync/sync-useful-links.py.patch`.

- The script hashes what mars-mcp loads at startup: the manifest plus every local file it names.
- It restarts only when that fingerprint differs from the one saved after the last restart
  (`/data/mars/state/mars-links.fingerprint`).
- Refresh stamps change on every run but carry no information, so the hash leaves out the
  `Last refreshed (UTC):` and `Fetched at:` lines. This matters because the diet summary is
  rewritten with a new stamp every 15 minutes.
- If the restart fails, the fingerprint is not saved, so the next run tries again.
- Side effect: the "Last refreshed" stamp that mars-mcp serves for the diet summary now shows
  the last content change, not the last poll.

The full daily run (`mars-links-sync.timer`) has the same problem: every fetched document
gets a new `Fetched at:` stamp. The patch fixes both runs.

Check script: `/data/mars/opt/links-sync/sync-useful-links.patch-check.py <script> <scratch dir>`
runs `main()` against a throwaway catalog with `systemctl` and `curl` stubbed out. It fails on
the current script with "nothing changed" and passes on the patched one.

## 3. Discord digest retry loop (`657ab39`)

The overall digest capped completions at 1400 tokens, and gpt-oss counts its reasoning against
that cap. When the cap was hit (`finish=incomplete`), the cycle failed and retried after a fixed
60 s: about every 75 s, with 456 failures in the journal.

- The default cap is now 2400 (`MARS_DISCORD_DIGEST_OVERALL_MAX_TOKENS`, 600–8192). Successful
  runs in the journal used 240 to 1045 completion tokens.
- The first cap hit retries promptly at twice the configured cap. Later failures back off
  1, 2, 4 … minutes, up to 30 minutes, and the backoff resets after a good cycle. A busy model
  is neither progress nor failure.
- Failure logs give a reason category (`token_limit`, `http_NNN`, `budget`, `timeout`,
  `invalid_output`) and never quote model output or Discord content.
- Truncated output is still rejected rather than accepted: strict-JSON output cut off at the cap
  cannot be parsed, and the overall digest stays hidden while it is stale. That staleness check
  protects deleted messages, so it is unchanged.
- Test: `tests/sources.test.ts`, "raises the overall token cap once, then backs off
  exponentially".

## 4. Long-lived credentials (`a465ea0`)

### Static service principals (`MARS_SERVICE_PRINCIPALS`)

- Entries take an optional `expiresAt`: a date, meaning the end of that UTC day, or an ISO
  timestamp with a zone.
- An optional `previous: {tokenSha256, expiresAt}` keeps the old token working during a
  rotation. Both tokens act as the same principal.
- The real expiry now goes to the bearer middleware, instead of "never".
- Entries without `expiresAt` still work, so the current `openclaw` entry loads unchanged.
- Startup warns about entries with no expiry, entries that expire within 14 days, lapsed
  entries, and expired `previous` tokens.
- README, section "Rotating service credentials", gives the no-downtime procedure for Chiba's
  `openclaw` token: new token, then the overlap via `previous`, then update OpenClaw (with
  jmill), then drop `previous`.

### Registered service agents (`/agents`)

- Organizers could give service agents any role, including `organizer`. Roles must now come
  from `MARS_SERVICE_AGENT_ROLES` (default `member,mars-2027`; `organizer` and `public` fail
  startup).
- The allowlist is applied again at every mint and use, so narrowing it also narrows existing
  agents.
- Key-pair service agents expire `MARS_SERVICE_AGENT_TTL_DAYS` (default 90) after enrollment.
  Rows enrolled before this change have no stored expiry and count from their creation time.
  The live DB has no agents today, so nothing expires at deploy.
- To rotate a service agent, register a replacement under a new name, enroll it, switch the
  service over, and revoke the old one. The `/agents` page shows the allowed roles and the
  expiry.
- Tests: `tests/credentials.test.ts`, and `tests/agents.test.ts` "service agents are bound to
  the role allowlist…".

## Deploy steps (for jmill, after review and gene's OK)

1. Review and merge `review-fixes-2026-12` (local branch in `/data/mars/src/mars-mcp`) into main.
2. Optional settings in `/data/mars/state/mcp.env`. All the defaults suit the current deployment:
   - `AUTH_REQUIRED_ROLES`: default Mars 2027 role ID plus `organizer`. The current
     `DISCORD_ROLE_MAP` maps both organizer IDs.
   - `MARS_DISCORD_DIGEST_OVERALL_MAX_TOKENS`: default 2400.
   - `MARS_SERVICE_AGENT_ROLES`: default `member,mars-2027`.
   - `MARS_SERVICE_AGENT_TTL_DAYS`: default 90.
   - Add `"expiresAt"` to the `openclaw` entry in `MARS_SERVICE_PRINCIPALS` when its token is
     next rotated (see README). Until then, startup logs one warning for it.
3. Build and restart: `npm ci && npm run build`, then `systemctl --user restart mars-mcp` as
   `mars`.
4. Check:
   - The journal shows `listening` and only the expected `openclaw` warning.
   - `curl -fsS http://127.0.0.1:4400/healthz` succeeds.
   - Chiba's MCP calls still work.
   - A non-2027 account sees the refusal page.
5. Effect on existing grants: OAuth refresh grants held by non-2027 members end at their next
   refresh (access tokens last at most 15 minutes).
6. links-sync, separately:
   `cd /data/mars/opt/links-sync && patch -p1 < sync-useful-links.py.patch`. The next run
   restarts mars-mcp once, because there is no fingerprint yet. After that,
   `/data/mars/logs/mit-diet-sync.log` should show "Mars MCP left running" most of the time.
