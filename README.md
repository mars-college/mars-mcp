# Mars College MCP

An authenticated MCP resource server for members' own agents. Express + TypeScript, official MCP SDK, stateless Streamable HTTP at `/mcp`.

**Current scope:** Discord-backed authorization, hashed service principals, versioned cohort files, an operator catalog, Cuelight URL assignment, and user-owned puppet characters through a private gateway. With no operator configuration, only the packaged synthetic demonstration is available. No private resource inventory is included.

## Local setup

Requirements: Node 22.13+ (use a maintained Node 22/24 LTS), npm, and Python 3.11+ for the optional helper. The scripts explicitly enable Node's SQLite API for runtimes where it is still experimental; an experimental-feature warning is expected on those versions.

```sh
npm ci
cp .env.example .env
chmod 600 .env
# Fill Discord settings in .env, then:
npm run build
npm start
```

`npm run dev` runs the TypeScript entrypoint with a watcher. Without Discord configuration the server still serves health/discovery and rejects new login attempts with 503. There are no development bearer tokens or authentication bypasses.

## Discord application

In the [Discord Developer Portal](https://discord.com/developers/applications), create/configure an application and register the appropriate exact OAuth redirect:

- Local: `http://localhost:4400/auth/discord/callback`
- Hosted: `https://mcp.mars.college/auth/discord/callback`

Configure `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, and `DISCORD_GUILD_ID`. Login requests `identify guilds.members.read`, retrieves the user's identity and target-guild membership, and rejects non-members and memberships still pending Discord screening. No bot token is required. Credentials are only sent server-to-server to Discord.

Find the client ID/secret under the application's OAuth2 settings. To copy the guild and role IDs, enable Discord **User Settings → Advanced → Developer Mode**; right-click the server for **Copy Server ID**, and use **Server Settings → Roles** to copy the chosen role's ID. Create/assign a temporary test role if desired. Store the secret in your private env file, not chat or Git. The application does not need a bot installation or Administrator permission; creating/assigning a server role may require a role manager.

`DISCORD_ROLE_MAP` maps immutable Discord role IDs to community role names:

```dotenv
DISCORD_ROLE_MAP={"123456789012345678":"demo-reader","234567890123456789":"organizer"}
```

Every accepted guild member gets `member`. Other roles are explicitly mapped; Discord display names are not used. Roles are exposed as `req.auth.extra.roles`, alongside `subject`, `username`, and `membershipAt`, and through `GET /auth/me`. They are not OAuth scopes: the only supported scope is `mars.read`.

### Service principals and integrations

`MARS_SERVICE_PRINCIPALS` is a JSON array of `{name, tokenSha256, roles}`. Generate
a cryptographically random bearer outside the checkout and store only its SHA-256
hex digest in this configuration. The bearer authenticates to `/mcp` as
`service:<name>` with exactly those roles. It does not expire; remove its entry
and restart to revoke it. It grants no Discord user identity and cannot call the
puppetmaster tools. Never use a Discord OAuth token as a permanent service token.

The Cuelight and puppetmaster tools require the `mars-2027` community role. Set `CUELIGHT_URL`
to the control origin and `CUELIGHT_TOKEN` to a supported operator token scoped
to `node_read,assignment_read,assignment_write,media_read,media_write`.
`cuelight_nodes` lists human-readable node names, including newly paired
screens that have no assignment yet (generation zero). `cuelight_play {node,url}`
requires a unique case-insensitive exact name and assigns with generation/If-Match
concurrency protection. Video URLs are extracted using the operator's pinned
`CUELIGHT_YT_DLP` executable, downloaded as H264/AAC MP4 (maximum 720p,
900 seconds and 256 MiB), uploaded through Cuelight's resumable upload API,
and stored as **file** media. Source-URL tags and content digests reuse existing
library media. Extractor failures are errors, never disguised as web playback;
only explicitly unsupported URLs retain the web-item path.
Set `CUELIGHT_VIDEO_SCRATCH` to a private service state directory and
`CUELIGHT_FFMPEG` to the ffmpeg executable. Direct HTTPS `.mp4` downloads are
checked locally with `ffprobe` before upload, even when the source omits
metadata. They must use H.264 video and either AAC audio or no audio.
Set `CUELIGHT_FFPROBE` if `ffprobe` is not on the service's `PATH`.
Scratch files are removed on success and failure. Install a pinned yt-dlp
release in the service data directory, verify its release SHA-256, and
configure its absolute path in private runtime env.
No system-wide install or Cuelight source modification is required.
Downloads block with bounded subprocess timeouts (30 seconds metadata,
120 seconds download, 210-second import deadline checked before requests);
each upload request is bounded to 15 seconds. The result
includes media kind/digest, assigned generation and a player report, waiting up
to ten seconds for matching fresh generation/release-digest/playing confirmation.
`playing: false` means unconfirmed, not a failed assignment. Actual renderer
screenshots are required to prove advancing video frames.

Set `MARS_GATEWAY_URL` to the private gateway origin and `MARS_GATEWAY_TOKEN`
to its shared bearer. `characters_list`, `character_create`, `character_update`,
`character_delete`, `character_say`, and `character_mentions` call its
`/v1/characters` API. They require an authenticated Discord user. The actor is
the numeric `req.auth.extra.subject` issued by Discord login, never a caller
argument. The gateway enforces ownership and permitted output channels.
Upstream failures are tool errors without exposing credentials or upstream bodies.


## Shared cohort files

Set `MARS_FILES_PATH` to a dedicated mode-`0700` directory on a persistent volume, outside the checkout. Run one MCP process per directory. `MARS_FILES_ROLE` defaults to `mars-2027`; map its Discord ID to that name in `DISCORD_ROLE_MAP`. Members with that role can sign in at `/files` to read Markdown and CSV or download the original. Raw Markdown HTML and images are not rendered. Sessions are HttpOnly, SameSite=Lax and Secure on HTTPS; the role snapshot expires at the same `AUTH_SESSION_TTL` as MCP access. Switching Discord guilds invalidates prior authorization.

| MCP tool | Arguments |
|---|---|
| `files_list` | None; returns names and protected web links |
| `files_read` | `name` |
| `files_history` | `name`, optional `before` version; newest first |
| `files_write` | `name`, `text` (create or replace) |
| `files_append_row` | `name`, `cells` (one string per existing header column) |
| `files_delete` | `name` (hide from current view, retain history) |
| `files_restore` | `name`, `version` (copy an older version forward) |

Read, list and history require the cohort role. Mutations require the `mars-agents` service principal, not a user OAuth token or another cohort service. The trusted gateway adds `discordUserId` from the Discord event for mutations. Files are visible under `mars://files/` in `list_resources` and native MCP resources; both paths enforce the same role.

Names are flat: start with a letter or digit, then letters, digits, `_` or `-` (up to 80 characters before `.md` or `.csv`). Files must be UTF-8 text, at most 64 KiB; CSV has at most 1,000 rows and 64 columns. Up to 200 files can be active. Each successful mutation adds an immutable version; preserve the whole directory in backups. Do not edit revision files by hand.

## Role-gated file demonstration

The catalog definition is `config/mars/resources.json`. It grants the `demo-reader` community role access to `mars://demo/role-gated`, backed by `resources/demo/role-gated.txt`. That file contains invented "Copper Finch" telescope notes, not community history.

To use a real Discord role, map **its numeric ID** to `demo-reader` in `DISCORD_ROLE_MAP`, then restart the service. Log in with an account holding that role:

```sh
python3 skills/mars-mcp/scripts/mars.py login --no-browser
python3 skills/mars-mcp/scripts/mars.py me
python3 skills/mars-mcp/scripts/mars.py call list_resources
python3 skills/mars-mcp/scripts/mars.py call read_resource --arguments '{"uri":"mars://demo/role-gated"}'
python3 skills/mars-mcp/scripts/mars.py logout
```

Expected behavior:

| Principal | Discovery | Direct read |
|---|---|---|
| Guild member with mapped role | Document URI/name/description visible | File contents returned |
| Guild member without mapped role | Empty resource list | Same not-found result as an unknown URI |
| Missing/expired/revoked token | 401 | 401 |

Repeat login with an ordinary guild member without the role. Alternatively, remove the role from the test account, **log out, then log in again**, and repeat the commands. Existing tokens retain their membership snapshot for at most 15 minutes; removing a Discord role is not immediate revocation. `logout` revokes the current token immediately.

Native MCP clients can use `resources/list`, `resources/read`, and `resources/templates/list` (empty). The helper-compatible `list_resources` / `read_resource` tools use the same authorized set. Client arguments and headers cannot grant roles, and file paths are never accepted from callers.

The catalog's required `allowRoles` array permits any matching role; an empty list denies everyone. Catalog policy and local file contents are loaded at startup, so restart after changing them. The image copies only the explicit synthetic file and demo catalog. **Do not put private documents in `resources/demo` or copy operator data into the image.**

## Local operator catalog

Keep private manifests and context **outside this checkout**, in a private operator-owned directory (0700, files 0600). Git exclusions for `private/` and `*.private.json` are defense in depth, not permission to store private material in the public repository. Neither credentials nor private resource names/policies belong in PRs.

To replace the packaged demo locally, set **both** `MARS_RESOURCE_CATALOG` (JSON manifest path) and `MARS_RESOURCE_ROOT` (context directory) in your private `.env`. Unset both to keep the demo-only default. The paths in `.env.example` are placeholders, not deployment settings. Paths resolve relative to the process working directory unless absolute; use absolute operator paths to avoid ambiguity. No hosting configuration is changed by this feature.

The external manifest uses the existing catalog shape. This example is entirely synthetic:

```json
{
  "resources": [
    {
      "uri": "mars://community/notes/welcome",
      "name": "Synthetic welcome note",
      "description": "Example operator-selected text",
      "file": "notes/welcome.md",
      "allowRoles": ["member"]
    }
  ]
}
```

Place the corresponding UTF-8 text file at `notes/welcome.md` under the configured root. Local entries support nested relative files, not filesystem paths supplied by clients. Local files are returned as `text/plain`; each must be a regular file no larger than 64 KiB. The loader rejects absolute paths, traversal segments, symlink escapes, duplicate URIs, missing role policies, and malformed configuration before the app starts. A partial configuration fails closed rather than silently serving the demo. A custom catalog replaces, rather than merges with, the packaged catalog.

`createApp(config, { resourceCatalogPath, resourceRoot })` provides the same explicit local configuration for embedders/tests. The entrypoint alone reads environment variables for the catalog; separate app instances retain independent snapshots. Discovery and both read paths share the exact same role-filtered set; hidden and unknown resources produce the same not-found response. The operator catalog itself is read-only.

Use only content and `allowRoles` policies the organizers have approved. Authentication alone does not authorize data exposure, and a local configuration is not approval for a production cutover. The Containerfile remains demo-only, with no operator mounts or data copies.

## Add Google Drive items

1. Enable the Google Drive API in a Google Cloud project and create a service account with a JSON key. Share only the intended Drive items with the service account's `client_email` as **Viewer**.
2. Set `MARS_GOOGLE_SERVICE_ACCOUNT_JSON` to the full, compact JSON key. In a private `.env` file, wrap the one-line JSON value in single quotes and keep the `\n` escapes in `private_key`. Do not commit the key. Catalogs with Google entries fail at startup if the credential is missing or invalid.
3. Add an entry like this to the `resources` array of your private catalog, alongside any local entries. Keep both catalog paths configured; the resource root can be an empty directory for a Drive-only catalog.

```json
{
  "uri": "mars://example/arrivals",
  "name": "Example arrivals",
  "description": "Synthetic arrival schedule",
  "allowRoles": ["member"],
  "google": { "fileId": "example-sheet", "kind": "sheet" }
}
```

Use the file ID from the Drive URL. Use `kind: "sheet"` for a Google Sheet, `"doc"` for a Google Doc, or `"file"` for metadata only. Each catalog entry has exactly one source: local file, Drive item, or calendar.

Both discovery methods show authorized catalog names, descriptions, and links without contacting Google. `list_resources` returns items like:

```json
{
  "uri": "mars://example/arrivals",
  "name": "Example arrivals",
  "description": "Synthetic arrival schedule",
  "mimeType": "text/csv",
  "webViewLink": "https://docs.google.com/spreadsheets/d/example-sheet/edit"
}
```

Native `resources/list` puts the link in `_meta["google.com/webViewLink"]`. The link opens the original in Google Drive and does not grant access.

Reads use the Google Drive API at request time: Sheets export the first tab as CSV, Docs export plain text, and other files return JSON metadata without downloading content. Text exports are capped at 64 KiB including a note when truncated; a truncated CSV preview may end mid-row. Successful reads are cached for 60 seconds; each Google request times out after five seconds. For embedders, pass `googleServiceAccountJson` to `createApp` alongside the catalog paths.

## Add a Google Calendar

In Google Calendar settings, copy the calendar's **Secret address in iCal format** into a private environment variable such as `MARS_CALENDAR_ICS_URL`. This URL grants read access to the feed. Keep it out of Git, chat, and the resource catalog. No Google Cloud project is needed.

Add a calendar entry to the private catalog's `resources` array:

```json
{
  "uri": "mars://example/schedule",
  "name": "Example schedule",
  "description": "Community events",
  "kind": "calendar",
  "icsUrlEnv": "MARS_CALENDAR_ICS_URL",
  "allowRoles": ["member"]
}
```

`calendar_today` lists today's events. `calendar_events {from,to}` accepts `YYYY-MM-DD` Pacific dates or ISO timestamps with offsets, up to one year apart. It returns events that overlap the range, including the start boundary but not the end. Each tool returns `calendars`, grouped by resource URI and name, with up to 500 occurrences per calendar and a `truncated` flag. Timed events have Pacific UTC offsets; all-day events return dates and an exclusive end date. Reading the resource URI returns today's events for that calendar, not the raw ICS feed.

Discovery and both tools respect each entry's `allowRoles`. Successful feeds are cached for 60 seconds. Missing or invalid feed URL configuration fails startup. Embedders supply the named environment values via `createApp(config, { calendarEnv, … })`.

## Archive and search Discord

Set `MARS_DISCORD_ARCHIVE_PATH` to enable the indexer, using a dedicated mode-`0700` directory on a private persistent volume. Run one MCP process per archive and use a separate database for each guild. Use `DISCORD_BOT_TOKEN` for a bot installed in the `DISCORD_GUILD_ID` server. The bot needs **View Channel** and **Read Message History** in each indexed channel, plus **Message Content Intent** enabled in the Discord Developer Portal so Discord returns message text. It does not need Administrator, Manage Messages, or a second gateway connection.

| Optional setting | Effect |
|---|---|
| `MARS_DISCORD_PUBLIC_CHANNELS` | JSON array of channel ID strings that service principals may search. Defaults to `[]`. |
| `MARS_DISCORD_EXCLUDED_CHANNELS` | JSON array of channel ID strings to omit from the archive and search, even if also marked public. Defaults to `[]`. |
| `MARS_DISCORD_POLL_SECONDS` | Delay between polls, from 15 to 3600 seconds. Defaults to 60. |

The indexer backfills guild text and announcement channels the bot can read, then polls newest-first. Discord REST has no edit/delete feed, so each poll walks older pages too and updates or removes messages when it reaches them. Initial backfills and large archives can take longer than the polling interval. Threads, forum posts, voice channels, and DMs are not indexed.

`discord_search {query, channel?, since?, limit?}` returns ranked matches with the original message link, author, timestamp, content, and links. Use words or double-quoted phrases; all terms must match. `channel` is an exact name or ID, `since` is an ISO timestamp with an offset, and `limit` defaults to 10 (maximum 50).

`discord_recent {channels,since,before,limit?}` lists newest messages without requiring a text match. Specify 1–20 channel ID strings, an inclusive `since` and exclusive `before` as ISO timestamps with offsets. `limit` defaults to 50 (maximum 100); `truncated` means more visible messages matched the window.

For Discord members, both tools check current guild membership, roles, and channel overwrites for **View Channel** and **Read Message History**. Permission lookups are cached for up to 15 seconds. Service principals are limited to the explicitly public channels; marking a channel public makes its indexed history readable by every configured service principal. The bot token and SQLite database are private operator data.

## Permissionless public contributions

Anyone may fork this public repository and submit a PR proposing public text files and catalog entries; no Discord role, organizer privilege, or repository write access is required to **submit**. Add only material you have the right to publish, with an explicit proposed `allowRoles` policy, and describe the intended audience. Never include credentials, private manifests, private context, or sensitive resource metadata.

Maintainers review content, provenance, and audience policy before accepting any addition for exposure. A proposed public file/catalog entry is not automatically served: the accepted catalog/root selected by an operator must include it. The production image explicitly packages only the demo today, so accepting other public data for that image also requires a reviewed packaging change. Permissionless submission is **not** an automatic access grant, authorization to deploy, or permission to execute PR code; maintainers must not run untrusted PR code with credentials or private context.


## Normal MCP-client authorization

Point an OAuth-capable Streamable HTTP client at `https://mcp.mars.college/mcp` (or `http://localhost:4400/mcp`). The flow is:

1. An unauthenticated request returns 401 with a protected-resource metadata link.
2. The client discovers this service's authorization endpoints and dynamically registers a public client.
3. Authorization code + mandatory S256 PKCE opens the browser, identifies the client/return address, and offers Discord login.
4. After guild/role lookup, the user explicitly approves their account, client, and read permission.
5. A one-time code returns to the registered redirect. The client exchanges it for a Mars bearer token bound to this `/mcp` resource.

Implemented endpoints:

| Endpoint | Purpose |
|---|---|
| `GET /.well-known/oauth-protected-resource/mcp` | RFC 9728 resource discovery; root metadata path also works |
| `GET /.well-known/oauth-authorization-server` | Issuer and supported OAuth endpoints |
| `POST /register` | Dynamic public-client registration (`token_endpoint_auth_method: none`) |
| `GET, POST /authorize` | Authorization code flow, S256 PKCE, `resource=<PUBLIC_URL>/mcp` |
| `POST /token` | Form-encoded code exchange; same client, redirect, PKCE verifier, and resource required |
| `POST /revoke` | Form-encoded token revocation, bound to its registered client |
| `GET /auth/discord/callback` | Upstream Discord OAuth callback |

Redirects must be HTTPS or HTTP loopback, with no credentials, fragments, or wildcards. Native loopback clients may change only the registered callback's port, as RFC 8252 requires. The token exchange must match the **actual redirect used for that authorization**, including its port. Public-client registration is not authentication and grants no archive access. Client names are unverified labels, shown together with the return address before consent.

Only authorization-code grants are advertised. Registration can narrow a client's requested grant list to `authorization_code`; refresh tokens and confidential-client authentication are not supported. Clients reauthorize when a session expires. This is an OAuth authorization server, not an OpenID Connect identity provider: there are no ID tokens or UserInfo endpoint.

## Agent helper / device login

The portable skill is `skills/mars-mcp/`; install that directory into the agent client's skill directory, retaining its script. No global skill configuration is changed automatically. The standard-library helper handles credentials without displaying them to the agent:

```sh
export MARS_MCP_URL=http://localhost:4400
python3 skills/mars-mcp/scripts/mars.py login --no-browser
# Open the displayed URL, enter the code, log in with Discord, approve.
python3 skills/mars-mcp/scripts/mars.py me
python3 skills/mars-mcp/scripts/mars.py tools
python3 skills/mars-mcp/scripts/mars.py call mars_lookup --arguments '{"topic":"about"}'
python3 skills/mars-mcp/scripts/mars.py logout
```

`--base-url URL` before the subcommand overrides `MARS_MCP_URL`. Without `--no-browser`, login attempts to open a browser. The helper stores origin-bound credentials under `$XDG_CONFIG_HOME/mars-mcp/` (default `~/.config/mars-mcp/`) with directory mode 0700 and file mode 0600. It refuses redirects rather than forwarding bearer credentials and accepts HTTP only on loopback. Never paste tokens into chat, URLs, or checked-in configuration.

The helper's JSON API is `POST /auth/device`, `POST /auth/token` (poll with `device_code`), `GET /auth/me`, and `POST /auth/revoke`. `/auth/verify` is the browser code-entry page. This is a dedicated device-style helper flow, **not advertised as an RFC 8628 grant at `/token`**. Device requests expire after ten minutes, enforce poll backoff, and deliver a credential only once after browser-bound approval.

## Credential lifetime and storage

- Opaque Mars access tokens expire at most `AUTH_SESSION_TTL` seconds after the live Discord membership check (default 900, range 60–900). Consent delay cannot extend that deadline.
- Membership/role changes take effect on the next login and no later than the current session's expiry. There is no live Discord lookup on every tool call, nor immediate push revocation from Discord.
- `/revoke` or helper `logout` immediately revokes that Mars credential. Other independently authorized sessions are unaffected. If the server cannot be reached, deleting local credentials alone does not revoke them remotely.
- Discord access/refresh tokens are never persisted or returned to clients. Mars bearer tokens, authorization codes, device secrets, browser secrets, and upstream OAuth state are stored by hash, not raw credential value.
- A private SQLite database persists client registrations, pending authorizations, hashed sessions, and rate counters across restarts. Expired state is cleaned on startup/writes. Losing it invalidates all registrations and sessions.
- The native default is `~/.local/state/mars-mcp/auth.sqlite` (respects `XDG_STATE_HOME`). `AUTH_DATABASE_PATH` can override it. Use a dedicated 0700 parent directory; the database is 0600.
- Authorization responses are non-cacheable. Browser flows use HttpOnly/SameSite cookies, CSRF validation, single-use state, explicit consent, and restrictive CSP. Never enable query-string access logging for `/auth/discord/callback`: Discord returns a short-lived code in that URL. Do not log Authorization headers or request bodies.

## Operations and hosting

Generic hosting examples and read-only checks live in
[mars-college/mars-infra](https://github.com/mars-college/mars-infra).
They are not a record of an existing deployment. Local verification does not
establish live readiness.

Keep actual computers, OS accounts, network topology, storage locations,
credentials, deployment history and operator runbooks outside public source.
Before any cutover, agree with the operators on Discord configuration,
authorization policy, persistent auth state, migration and rollback. Confirm
the deployed revision and exercise real login and synthetic authorized reads
before announcing readiness. Do not silently replace a working issuer.

## Private resources

An operator may select a private catalog/root using the configuration above.
Do not publish private manifests, resource metadata or files, or copy them into
the image. Content authorization does not make public metadata private.

Repository maintainership does not authorize access to community data.
Approve each resource's audience before exposing it; the default image serves
only the synthetic demonstration.

## Verification

```sh
npm ci
npm run build
npm test
npm run test:helper
npm run smoke
```

`npm run smoke` starts the compiled app on an ephemeral loopback port and
uses a temporary SQLite database plus **synthetic Discord responses**. It
follows real discovery, PKCE, browser consent, token exchange, MCP initialization,
role-gated native and tool reads, role removal on fresh login, and revocation.
It never loads `.env`, contacts Discord, or reads the private archive. This is
a reproducible local service proof, not real Discord or live-host verification.

Tests cover Discord membership denial, role mapping, browser/CSRF/state binding, explicit consent, PKCE/client/redirect/resource binding, code/device replay, expiry, revocation, persistence, safe client redirects, helper credential permissions, and refusal to forward bearer tokens across redirects. The RBAC integration test follows Discord-inherited roles through token issuance to both native MCP resources and tools, including role removal on fresh login, hidden metadata, direct-read denial, and isolation between sessions. Additional throwaway catalog fixtures cover independent app snapshots, a custom catalog alongside a default app, unchanged native/tool authorization, required policies, duplicate URIs, traversal/absolute paths, symlink escapes, regular-file enforcement, and the 64 KiB byte limit; these fixtures contain no private community data.

Local running-service verification exercised the helper through a real browser approval page and authenticated MCP calls, and the official MCP SDK through discovery → registration → PKCE → consent → token exchange → tool call → revocation. Discord's upstream responses were mocked in isolated temporary fixtures; no production auth bypass exists. **Real Discord configuration and hosted operation remain unverified.**

The role-gated file was also exercised through the running helper: the mapped-role account discovered/read one document, while an ordinary member discovered none and could not retrieve the known URI. Both accounts used the actual OAuth/device endpoints with mocked Discord upstream responses, then revoked their sessions.
