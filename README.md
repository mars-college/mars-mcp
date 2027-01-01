# Mars College MCP

An authenticated MCP resource server for members' own agents. Express + TypeScript, official MCP SDK, stateless Streamable HTTP at `/mcp`.

**Current scope:** Discord-backed authorization, member and service agent registration, versioned cohort files, an operator catalog, Cuelight URL assignment, and user-owned puppet characters through a private gateway. With no operator configuration, only the packaged synthetic demonstration is available. No private resource inventory is included.

Members can also [submit community extensions](EXTENSIONS.md) when an operator enables the extension registry.

## Choose a tool list

Use `/mcp?tools=compact` for everyday tools plus discovery. Ask `search_mars_tools` what you want to do, then pass the match's `name` and `arguments` to the indicated `run_mars_read` or `run_mars_action`. For a working job, repeat the call with just `{"job":"<id>"}` as `arguments`.

`/mcp` and `/mcp?tools=full` list every tool your roles allow. Use the full list if your client has its own tool search or drops URL parameters. Both lists use the same `/mcp` OAuth resource. Old tool names still work directly. Services always get the full list.

Search uses keywords by default. To also search by meaning, set `MARS_TOOL_SEARCH_EMBEDDINGS_URL` to a loopback HTTP(S) origin serving OpenAI-style `/v1/embeddings`. Set `MARS_TOOL_SEARCH_EMBEDDINGS_MODEL` and `MARS_TOOL_SEARCH_EMBEDDINGS_KEY_FILE` if the server needs a model name or bearer key. Search sends tool descriptions and queries to that local service. It uses keywords while the index warms or if the service is unavailable.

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

The authenticated MCP endpoint caps tool arguments at 1,024 combined array
elements and object keys. Request bodies are limited to 1 MiB, or 1.5 MiB when
avatar uploads are enabled to fit a 1 MiB image encoded as Base64.

## Discord application

In the [Discord Developer Portal](https://discord.com/developers/applications), create/configure an application and register the appropriate exact OAuth redirect:

- Local: `http://localhost:4400/auth/discord/callback`
- Hosted: `https://mcp.mars.college/auth/discord/callback`

Configure `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, and `DISCORD_GUILD_ID`. Login requests `identify guilds.members.read`, retrieves the user's identity and target-guild membership, and rejects non-members and memberships still pending Discord screening. For MCP token refresh, install the bot in the guild and configure `DISCORD_BOT_TOKEN`. Credentials are only sent server-to-server to Discord.

Find the client ID/secret under the application's OAuth2 settings. To copy the guild and role IDs, enable Discord **User Settings → Advanced → Developer Mode**; right-click the server for **Copy Server ID**, and use **Server Settings → Roles** to copy the chosen role's ID. Create/assign a temporary test role if desired. Store the secret in your private env file, not chat or Git. The bot does not need Administrator permission; creating/assigning a server role may require a role manager.

`DISCORD_ROLE_MAP` maps immutable Discord role IDs to community role names:

```dotenv
DISCORD_ROLE_MAP={"123456789012345678":"demo-reader","234567890123456789":"organizer"}
```

Mars MCP is for the current cohort: Discord sign-in (OAuth, device helper and the `/files`, `/agents` and `/extensions` pages), every OAuth refresh and every member-agent mint or PAT use require one of `AUTH_REQUIRED_ROLES` (comma-separated Discord role IDs or community role names; default `1530672526420738129,organizer`, i.e. the Mars 2027 role or any organizer role). Guild members without one see a "Mars 2027 members only" page, and losing the role ends refresh and member agents at the next membership check.

Every accepted guild member gets `member`. Other roles are explicitly mapped; Discord display names are not used. Roles are exposed as `req.auth.extra.roles`, alongside `subject`, `username`, and `membershipAt`, and through `GET /auth/me`. They are not OAuth scopes: the only supported scope is `mars.read`.

### Service principals and integrations

Prefer [registered service agents](#register-an-agent) for new hosted integrations.
Legacy env principals remain supported:

`MARS_SERVICE_PRINCIPALS` is a JSON array of `{name, tokenSha256, roles, expiresAt?, previous?}`. Generate
a cryptographically random bearer outside the checkout and store only its SHA-256
hex digest in this configuration. The bearer authenticates to `/mcp` as
`service:<name>` with exactly those roles. `expiresAt` is a date (`2027-06-30`, meaning the
end of that UTC day) or an ISO 8601 timestamp with zone; after it the token is refused.
An entry without `expiresAt` still works but never expires, and startup logs a warning for it
(also 14 days before an expiry, and once a token has lapsed). Remove an entry and restart to revoke it. It grants no Discord user identity and cannot call the
puppetmaster tools. Never use a Discord OAuth token as a permanent service token.

A service holding the role `read-only` gets no write tools: no calendar writes, `lights_set`, `drive_write`
or file writes. Add `drive-reader` to let it use `drive_list` and `drive_read`. List it in
`MARS_DISCORD_NO_PRIVATE_SERVICES` so it never reads private channels, and give it a `readers` entry in
`MARS_MCP_MOUNTS` if it should see Cable and Cuelight. On saturn, gene's house agent `saturn-agent` is set up this way
(roles `member`, `mars-2027`, `read-only`, `drive-reader`).

#### Rotating service credentials

Rotate each static service token at least every six months, and immediately if it may have leaked.
`previous` keeps the old token valid for a short overlap so the service (for example the
`openclaw` principal Chiba uses) never goes dark:

1. Generate a new bearer on the host that runs the service, and its digest:
   `openssl rand -hex 32 | tr -d '\n' > new.token && sha256sum new.token` (hash the exact bytes sent; keep `new.token` private).
2. In `MARS_SERVICE_PRINCIPALS`, move the current `tokenSha256` into
   `"previous": {"tokenSha256": "<old>", "expiresAt": "<about a week from now>"}`, put the new digest in
   `tokenSha256`, and set `expiresAt` about six months out. Restart mars-mcp; both tokens now work as the same principal.
3. Give the service its new bearer (for Chiba: OpenClaw's Mars MCP credential; coordinate with its operators) and restart it.
   Confirm it calls `/mcp` successfully.
4. Delete `previous` and restart mars-mcp. The old token is refused from now on (and is refused anyway once `previous.expiresAt` passes).

### First-party MCP mounts

`MARS_MCP_MOUNTS` is optional private JSON, separate from community extensions.
It contains `privateKey` (base64url Ed25519 PKCS#8) and `upstreams`: one entry
per `prefix` (`cable`, `cuelight` or `home`, at most three) with `url`, `bearer` and optional `caFile`.
`home` is a site's home-mcp (lights, light schedules, weather, events), for example `http://127.0.0.1:4411/mcp`.
Use loopback or public HTTPS. Pin the matching public key on the product server
with the Mars issuer and exact audience URL. Members and organizers discover
tools as `prefix__tool`. Each member call checks current Discord membership; the product
server receives a short-lived signed assertion, never the user's access token.

A service cannot act as a user by supplying a username or ID. To enable a trusted
interaction host, set `bridge` with its static `service` name and a distinct
Ed25519 `publicKey` (base64url SPKI). The host signs the verified sender ID
and exact call, adding `requesterProof` after model generation. The proof is
single-use and stripped before the upstream request. Keep signing keys outside
agent workspaces; never enable this for a community extension.

For static pages, set `bridge.pages` to a private `directory` ending in
`/chiba-pages` and an HTTPS `prefix` ending in `/`. Only the publisher
should have write access. Configure the matching `pageService` and
`pagePrefix` in Control. Serve only completed digest directories. Send
these headers on every response under the page route, including errors and
partial responses. Replace all three `https://pages.example/screens/` sources
with the configured HTTPS prefix, including its trailing slash.

```http
Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' https://pages.example/screens/; style-src 'unsafe-inline' https://pages.example/screens/; img-src data: https://pages.example/screens/; base-uri 'none'; form-action 'none'; worker-src 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
```

The sandbox gives the page an opaque origin. It does not by itself block
network requests. The source directives restrict scripts, styles and images
to the shared publication prefix (not just one digest), inline scripts and
styles, and data images. Other subresources and connections are denied.

The host stages a single HTML file or a folder with `index.html` under
`tool-page-generation` and signs the generated reference, not a user path.
The limit is 1 MiB and 64 entries, including folders.

For a shared kiosk, set `bridge.kiosk` to `{ "subject": "kiosk:lobby",
"publicKey": "…" }` with a separate Ed25519 public key. Pin that subject on the
products' corresponding grants. The host must authenticate the kiosk transport
and sign only the exact admitted user run. A kiosk proof never identifies a
Discord member. Kiosks can list screens and channels, check what's on Cable,
create channels, add or reorder shows, tune a permitted screen and return it
to TV. They cannot start an override. The upstream must also set
`_meta["mcp/kiosk"]` to `true`. Across both products a kiosk can make 20 calls
in any 60 seconds, including reads. Calls are recorded under its subject.

The interaction host (Chiba) can discover and call every useful member-level Cable and Cuelight tool (`chibaTools` in `src/mounts.ts`: 11 until 19 Dec 2026, 59 since: channel, lineup, booking, program, picker and per-screen guide tools; node status, assignment, library, import, playlists, compositions and placements, screen preferences, profiles) plus the home tools listed there. Organizer-only tools never reach a service; uploads, byte reads, software, releases and audit stay out.

`readers` lists read-mostly service principals: `[{ "service": "saturn-agent", "actsAs": "<Discord ID>",
"screens": true }]`. A reader sends no `requesterProof`: its bearer is the credential. Every call acts as the
`actsAs` member, whose current membership is checked each time, and always with the `member` role, never
`organizer`. The upstream sees `via: "service:<name>"`. A reader can list `cuelight__list_nodes`,
`cable__channels` and `cable__now_playing`; with `"screens": true` also `cuelight__play` and `cable__tune`. It never
sees `home__*` or any Cable write. A reader name can't also be a bridge.
Other MCP clients see every tool their role and the upstream grant allow.
The interaction host can also check `cuelight__now_playing` and return a screen to TV with `cuelight__clear_override`.
Mount only versions that mark each tool with `_meta["mcp/role"]` set to
`member` or `organizer`. Unclassified tools are unavailable.
`cuelight_nodes` and `cuelight_play` were removed on 2026-12-16, without aliases.

Use a different bearer and endpoint for each mount. Discovery follows up to
32 pages (256 tools) in five seconds per mount. A failed listing hides only
that mount; discovery retries after five seconds. Successful catalogs are
cached for 30 seconds. The response limit is 2 MiB per upstream session.
Calls have a 30-second deadline except for the imports described below.

A separate `characterBridge` accepts the same fields, with its own service
principal and key. Give it only the `character-screens` service role. It can
request only `cuelight__list_nodes` and `cuelight__play` on a verified
member's behalf. Do not share keys with the interaction host or the mount.

### Private playlist editor links

To enable `cable__editor_link {channelId}` for the trusted Discord bridge,
set `editor` in `MARS_MCP_MOUNTS` to an object with `origin` (the exact editor
origin without a trailing slash) and `botId` (the Discord bot user ID as a
string). Both mounts must grant their editor operations. The membership
gateway alone is not sufficient: `DISCORD_BOT_TOKEN` must belong to that bot.

The bridge signs the channel UUID for the current Discord sender. Mars checks
membership, opens a private DM, prepares the channel playlist and requests a
12-hour library sign-in for the first playlist. Control limits each member to
five sign-ins per hour. The tool reports delivery only. If DMs are disabled,
enable them and ask again. Neither underlying operation is available directly
through Mars, including to organizers.

### Screen and character tools

For `cuelight`, configure the control TLS URL ending in `/mcp`, its `caFile`
and a separate delegation-only bearer. The mount connects to 127.0.0.1 on
that port, authenticating the configured hostname against that CA. Do not give
Mars an operator token. The product filters the catalog by grant; Mars hides
organizer tools from member and service discovery.

Use `cable__tune` with a screen `node` and either a `channel` number or name,
or a `direction` (`up`, `down`, `guide`). Check `cable__now_playing {node}`
for the screen's reported state. A pending tune is not confirmed playback.

Use `cuelight__list_nodes` to find the exact screen name (`items`, then
`page.nextCursor`), then `cuelight__play` with `node` and either `mediaId`
or a public HTTPS `url`. The screen keeps its normal assignment underneath.
Playback lasts until cleared unless you specify `for_seconds`, `until_time`
or `until_end: true` for media with a known duration. Each verified requester
gets up to 20 play requests per rolling minute across screens. The controller
may also limit bursts. `cuelight__now_playing {node}` shows the override,
return policy and base. Use
`cuelight__clear_override {node}` to return to TV.
`playing: false` means playback is unconfirmed. Allow
up to 250 seconds for imports, playback and Cable lineup URL additions.

Long calls are jobs (20 Dec 2026). `cuelight__play`, `cuelight__import_media`
and `cable__lineup_add` with `webUrl` wait at most `MARS_MCP_JOB_WAIT_MS`
(40 s). If the remote call is not done by then the answer is
`{job: "mj-<16 hex>", status: "working", shows, say}` and the call keeps
running inside mars-mcp (ceiling `MARS_MCP_JOB_CEILING_MS`, 30 min). Calling
the same tool with only `{"job": id}` answers at once from the auth store
(kind `mount-job`, kept 2 days): the pending shape; when done
`{job, status: "done", ok: true, result}` followed by the original answer; or
`{job, status: "failed", error}`. Only the caller that started a job can read
it, and a check needs no requester proof (it starts nothing). A job cut off
by a mars-mcp restart reads `failed` with `interrupted: true`. An identical
request while one runs joins it, and one within 60 s of it finishing gets the
same answer, so a retry cannot play or import twice. Evaluation windows keep
the old 250 s wait. Test: `tests/mount-jobs.test.ts`.

Character tools require the `mars-2027` role and an authenticated user.

Set `MARS_GATEWAY_URL` to the private gateway origin and `MARS_GATEWAY_TOKEN`
to its shared bearer. `characters_list`, `character_create`, `character_update`,
`character_delete`, `character_say`, and `character_mentions` call its
`/v1/characters` API. They require an authenticated Discord user. The actor is
the numeric `req.auth.extra.subject` issued by Discord login, never a caller
argument. The gateway enforces ownership and permitted output channels.
Upstream failures are tool errors without exposing credentials or upstream bodies.

Create and update require an HTTPS `avatarUrl`. Set `MARS_AVATAR_DIR` to a persistent
directory outside the checkout and `PUBLIC_URL` to your public HTTPS origin
to enable `character_avatar_upload`. Supply exactly one of `imageBase64`
(standard Base64, without a data URL prefix) or `imageUrl` (direct public
HTTPS, without redirects). PNG, JPEG and WebP are limited to 1 MiB.
The result contains `avatarUrl`; images are public and cached under
`/avatars/<sha256>.<ext>`. The directory tool lists name, description, owner
Discord ID, mode, avatar and the role mention used to address each character.


## Shared cohort files

Set `MARS_FILES_PATH` to a dedicated mode-`0700` directory on a persistent volume, outside the checkout. Run one MCP process per directory. `MARS_FILES_ROLE` defaults to `mars-2027`; map its Discord ID to that name in `DISCORD_ROLE_MAP`. `MARS_FILES_EXCLUDED_SERVICES` lists service principals, by name, that hold the role but may not use shared files. Members with that role can sign in at `/files` to read Markdown and CSV or download the original. Raw Markdown HTML and images are not rendered. Sessions are HttpOnly, SameSite=Lax and Secure on HTTPS; the role snapshot expires at the same `AUTH_SESSION_TTL` as MCP access. Switching Discord guilds invalidates prior authorization.

| MCP tool | Arguments |
|---|---|
| `files_list` | None; returns names and protected web links |
| `files_read` | `name`; returns text and current `version` |
| `files_search` | `query` (1–128 characters); case-insensitive filename or text match, with heading, excerpt and version |
| `files_history` | `name`, optional `before` version; newest first |
| `files_write` | `name`, `text`; include `expectedVersion` to replace |
| `files_append_row` | `name`, `cells` (one string per existing header column), optional `expectedVersion` |
| `files_delete` | `name`, `expectedVersion` (hide from current view, retain history) |
| `files_restore` | `name`, `version` to restore, `expectedVersion` (copy an older version forward) |

Any signed-in cohort member or their agent can edit, delete and restore any shared file, including Official entries. No approval is required. History records the verified Discord ID of the member or agent owner. The `mars-agents` service can also edit, recorded as `service:mars-agents`. Other services with the cohort role have read access only. The same role controls search and `mars://files/` resources.

To replace, delete or restore, pass the latest `version` as `expectedVersion` (use `files_history` after deletion). On conflict, read the latest version and reconcile changes before retrying. Without `expectedVersion`, `files_write` only creates a never-used name and `files_append_row` appends to the latest CSV. Each member and their agents share a limit of 20 successful edits per minute and 200 per day, reset on server restart.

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

## Work in the Published Drive folder

Set `MARS_DOCS_PUBLISH_FOLDER_ID` to one private folder in a Google **Shared drive** and configure `MARS_GOOGLE_SERVICE_ACCOUNT_JSON`. Give the service account Editor rights on that folder only, and allow individual files to be shared by link. The folder tools use a `drive` token because the existing folder was not selected through Drive Picker. They never accept arbitrary Drive IDs or follow shortcuts; the separate resource catalog uses `drive.readonly`.

Organizers, their organizer-authorized member agents, and the `openclaw` service principal can use three tools (a `read-only` service holding `drive-reader` gets only `drive_list` and `drive_read`):

- `drive_list` (`{}`) lists direct children by Drive title with kind, link, and modification time.
- `drive_read` (`{"name":"Schedule"}`) exports Docs as Markdown or a Sheet's first tab as CSV. Exports over 64 KiB are rejected rather than returned incomplete.
- `drive_write` (`{"name":"Schedule","text":"# Schedule"}`) creates or replaces the file with that exact title. Use Markdown for a Doc or CSV for a Sheet. Omit `kind` to keep an existing file's kind; new files default to `doc`, or `sheet` if the title ends in `.csv`. Duplicate titles must be renamed in Drive first.

Writes retain the same file ID and link and set individual files to anyone-with-link reader. They accept up to 64 KiB of UTF-8; CSV also has a 1,000-row and 64-column limit and does not accept formula-like cells. Links in Markdown to relative `.md` and `.csv` paths resolve against the folder by exact title or by title without the extension (for example, `Schedule.md` links to `Schedule`). Use links to whole files, without local anchors or queries. Images and `../research/` links become plain text.

Run one writer process. `AUTH_DATABASE_PATH` retains the write audit: principal, optional Discord context, filename, content hash, Drive ID when known, and outcome, never the content. Clients may send `_meta["mars.college/discord"]` with `channel` and `message` IDs on the MCP request. These IDs are audit context, not authorization. Use Drive version history to undo a write. Disabling the tools does not revoke existing links.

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

`calendar_today` lists today's events. `calendar_events {from,to}` accepts `YYYY-MM-DD` Pacific dates or ISO timestamps with offsets, up to one year apart, and `query` (words from the event; searches a year ahead when no range is given, says so in `search` when only some words match or none do; 21 Dec). A range result names the next events past its end in `after_this_range`. It returns events that overlap the range, including the start boundary but not the end. Each tool returns `calendars`, grouped by resource URI and name, with up to 500 occurrences per calendar and a `truncated` flag. Timed events have Pacific UTC offsets; all-day events return dates and an exclusive end date. Every event also has `all_day` and `when` (its days and times in words, e.g. `Mon Jan 18 – Thu Jan 21, 2027 (all day)`), and an all-day event has `last_day` (end minus one day); when any all-day event is listed the result has a `note` saying so, and a second text block lists `title: when` per event (20 Dec). Reading the resource URI returns today's events for that calendar, not the raw ICS feed.

Discovery and both tools respect each entry's `allowRoles`. Successful feeds are cached for 60 seconds. Missing or invalid feed URL configuration fails startup. Embedders supply the named environment values via `createApp(config, { calendarEnv, … })`.

### Let Chiba write events

Set `MARS_CALENDAR_WRITE_URL` to the Apps Script deployment's HTTPS `/exec` URL without a query string, and `MARS_CALENDAR_WRITE_KEY` to its shared key. Deploy the script as the calendar operator with access to write the same calendar the ICS feed reads. If either value is missing, the tools report that calendar writes are not configured. A successful write clears the MCP's ICS caches; Google may take longer to refresh its feed.

The `mars-2027` and `organizer` roles can use `calendar_create_event`, `calendar_update_event`, and `calendar_cancel_event` (not `read-only` services). All three take `requester_discord_id` and `requester_name` (also accepted as `requesterId` and `requesterName`). A member's own ID is filled in when omitted. If the interaction host (`bridge` in `MARS_MCP_MOUNTS`) adds a `requesterProof` signed for the exact call, the signed Discord ID replaces whatever the model wrote and the name comes from Discord when not given. For member-authenticated callers the ID must match the signed-in Discord account or registered agent owner. A service principal such as Chiba must supply the authenticated requester's ID and display name from the Discord interaction, not from the message body.

Create takes `title`, `start`, `end`, `location`, and `description`, either inside `event` or at the top level. Start and end are ISO 8601 timestamps with offsets; a time without an offset is read as Pacific time. End must be later than start. Errors name each missing field and show an example call. Update takes the returned `event_id` and a patch `event` containing the fields to change; cancel takes `event_id`. The Apps Script enforces that only the original requester can update or cancel a Chiba-created event. If the write cannot be confirmed, check the calendar before retrying.

## Archive and search Discord

Set `MARS_DISCORD_ARCHIVE_PATH` to enable the indexer on a private persistent volume. Use a mode-`0700` directory or a private mode-`0750` directory shared with a trusted group; the database is mode `0600`. Run one MCP process per archive and use a separate database for each guild. Use `DISCORD_BOT_TOKEN` for a bot installed in the `DISCORD_GUILD_ID` server. The bot needs **View Channel** and **Read Message History** in each indexed channel, plus **Message Content Intent** enabled in the Discord Developer Portal so Discord returns message text. It does not need Administrator, Manage Messages, or a second gateway connection.

| Optional setting | Effect |
|---|---|
| `MARS_DISCORD_INCLUDED_CATEGORIES` | JSON array of category ID strings. Only text and announcement channels in those categories and their bot-readable active and archived threads are indexed. New channels and threads are picked up automatically. Unset to index eligible channels across the guild without threads; `[]` indexes none. |
| `MARS_DISCORD_PUBLIC_CHANNELS` | JSON array of channel ID strings that service principals may search. Defaults to `[]`. |
| `MARS_DISCORD_EXCLUDED_CHANNELS` | JSON array of channel or thread ID strings to omit from the archive and search, even if also marked public. Excluding a channel also excludes its threads. Defaults to `[]`. |
| `MARS_DISCORD_POLL_SECONDS` | Delay between polls, from 15 to 3600 seconds. Defaults to 60. |
| `MARS_DISCORD_ALL_CHANNELS` | `1` archives every channel, thread and forum post the bot can read, across all categories. `MARS_DISCORD_INCLUDED_CATEGORIES` then only sets the scope of ordinary service principals and the digest. Defaults to `0`. |
| `MARS_DISCORD_SINCE` | ISO date or time. Messages before it are neither fetched nor kept, and threads archived before it are skipped. Unset keeps the whole history. |
| `MARS_DISCORD_FULL_ACCESS_SERVICES` | JSON array of service-principal names that read every archived channel, private ones included. Other services keep the category/public scope. Defaults to `[]`. |
| `MARS_DISCORD_NO_PRIVATE_SERVICES` | JSON array of service-principal names that keep the category/public scope minus `private` channels and threads (their digest view too). A name can't also be a full-access service. Defaults to `[]`. |
| `MARS_DISCORD_AUDIENCE_ROLES` | JSON array of role ID strings. A channel @everyone can't read but these roles can is labelled `members`; anything narrower is `private`. Defaults to `[]`. |
| `MARS_DISCORD_TIMEZONE` | IANA zone for `today`, `yesterday` and `this_week`. Defaults to `America/Los_Angeles`. |

`discord_messages` and `discord_channels` take `period` as `today`, `yesterday`, `last_24h`, `last_7d`, `this_week` or `season`, and also the forms people write: `24h`, `last 24 hours`, `this week`, `last_week` (= `last_7d`), spans such as `12h`, `3d`, `2w`, `last_30d`, `this month`, an ISO date (that local day) or a range `2026-12-01..2026-12-18`. `since`/`until` take ISO dates or times (local time when there is no offset). `channels` and `authors` may be one string; `channel` and `author` are aliases. `discord_recent` defaults to the last 24 hours. Unknown values return an error that lists what works, with an example call.

The indexer backfills eligible channels the bot can read, then polls incrementally. A channel is read only when Discord reports a newer last message. Discord REST has no edit/delete feed, so channels active in the last two days are re-read for that window every 10 minutes, and each channel is re-read down to its start every 6 hours, at most six per poll. Edits and deletions of older messages therefore appear within about 6 hours. Archived-thread listings are cached for 10 minutes. Initial backfills can take longer than the polling interval. Forum and media posts, voice and stage chat are indexed as threads or channels; DMs are not. Each poll also rewrites a `channel_info` table: name, parent, category, audience, and whether the channel is in the category/public scope (`scoped`). Local readers such as Chiba's jobs use it to stay within that scope.

`discord_search {query, channel?, since?, limit?}` returns ranked matches with the original message link, author, timestamp, content, and links. Use words or double-quoted phrases; all terms must match. `channel` is an exact name or ID, `since` is an ISO timestamp with an offset, and `limit` defaults to 10 (maximum 50).

`discord_recent {channels,since,before,limit?}` lists newest messages without requiring a text match. Specify 1–20 channel ID strings, an inclusive `since` and exclusive `before` as ISO timestamps with offsets. `limit` defaults to 50 (maximum 100); `truncated` means more visible messages matched the window.

`discord_messages {period? | since?, until?, timezone?, channels?, authors?, query?, order?, limit?, cursor?, max_chars?}` reads visible messages in time order across every channel, thread and forum post, or a chosen few. `period` is `today`, `yesterday`, `last_24h` (the default), `last_7d`, `this_week` or `season`. `channels` takes names or IDs of channels, threads, forums or categories; a forum or category includes its posts and channels. `authors` takes Discord IDs or parts of display names, and `query` takes words. The text result is a compact transcript; the structured result adds IDs, links, `where` (`#forum › post`) and `audience`. When `truncated` is true, pass `next_cursor` back as `cursor`. `discord_channels {period?, since?, until?, active_only?, match?, limit?}` lists visible channels, busiest first, with counts, last activity, top posters and audience. All four Discord read tools take `audience: "members"`, which leaves private channels out for a reader with wider access than the person it answers (Chiba, when nobody is identified); naming a private channel then gives "can't be read for this person", never an empty result (21 Dec). Its `by_channel` (and a last text line) rolls threads and forum posts up into their parent channel or forum, for "which channel is busiest" (20 Dec): `messages_total` = `messages_in_channel` + `messages_in_threads`, and `thread_count` is how many threads or posts had messages in the window (renamed 20 Dec from `messages`/`threads`, after `threads: 4` was read as four messages).

For Discord members and their registered agents, all four tools check current guild membership, roles, and channel overwrites for **View Channel** and **Read Message History**. Private threads additionally require verified thread membership or **Manage Threads**. Permission lookups are cached for up to 15 seconds. Registered service agents and legacy service principals can read explicitly public channels and all bot-readable channels and threads (including bot-readable private threads) in included categories. The category filter and exclusions still apply to explicitly public channels. Only include categories whose bot-readable content may be shared with every configured service principal. The bot token and SQLite database are private operator data.

### Enable the rolling Discord digest

Set `MARS_DISCORD_DIGEST=1` with the Discord archive enabled. Keep `MARS_DISCORD_DIGEST_MODEL_URL` on loopback (default `http://127.0.0.1:8080`), enable llama.cpp's `/metrics`, and set `MARS_DISCORD_DIGEST_MODEL_KEY_FILE` to a private bearer file if the model requires authentication. The title defaults to `Mars 2027 so far` and can be set with `MARS_DISCORD_DIGEST_TITLE`. The overall digest's completion cap defaults to 2400 tokens (`MARS_DISCORD_DIGEST_OVERALL_MAX_TOKENS`, 600–8192); gpt-oss counts its reasoning against it. If the cap is hit, the next attempt uses twice the configured value; after that, failed cycles back off exponentially (1, 2, 4 … up to 30 minutes) and log only a reason category (`token_limit`, `http_NNN`, `budget`, `timeout`, `invalid_output`), never model output. Summaries and message cursors live in the archive database; no second index or remote model is needed.

`discord_digest {channel?}` reads the overall digest or one exact channel name or ID. The same Markdown is available at `mars://discord/digest` and `mars://discord/digest/<channel-id>`. Callers need the `mars-2027` or `organizer` role as well as Discord archive access. The overall resource is withheld unless the caller can read every source channel; per-channel resources remain available individually.

Only changed channels are queued: 12 new messages or 15 minutes since the newest unsummarized message. Each channel batch adds new messages to its previous summary and advances its cursor only on a successful result. Edits, deletions and out-of-order archive inserts invalidate the affected summary and any overall digest based on it. The overall digest groups discussion, plans, dates and open questions; it only needs regeneration when its source summaries change.

The worker checks every 30 seconds when quiet and checks processing and queued-request counters immediately before each completion. It backs off for 30 seconds if either counter is nonzero, or 60 seconds on a request failure. Initial backfill uses the same limits: one call at a time, a three-second pause between calls, up to five channels or 15,000 input bytes per channel batch, and up to 16,000 input bytes for an overall summary. It requests low reasoning effort and caps output at 1,720 tokens per channel batch and 1,400 for the overall digest. If a channel batch hits the cap, the worker reduces batch size before trying it again. An interactive request can still arrive after the idle check; this worker never uses more than one model slot. Logs and the archive's `discord_digest_cycles` table record token counts and elapsed milliseconds without Discord content. The table retains 30 days of completed model requests.

## Look up preferred names

Set `MARS_PEOPLE_NAMES_URL` in the private server environment to a URL returning `{"people":[{"discord":"example_user","name":"Example"}]}`. Include any source key in the URL and treat the full URL as a secret. Use a source that includes only people who opted in. Successful responses are cached in memory for ten minutes.

`people_preferred_name {discord}` returns `{"name":"Example"}` or `{"name":null}` for an unknown username or an unavailable or unconfigured source. It looks up one exact Discord username (case-insensitive, with an optional leading `@`); there is no listing or search tool. Only principals with any role in `MARS_PEOPLE_NAMES_ROLES` (comma-separated; defaults to `mars-2027,organizer`) can discover or call the tool.

## Permissionless public contributions

Anyone may fork this public repository and submit a PR proposing public text files and catalog entries; no Discord role, organizer privilege, or repository write access is required to **submit**. Add only material you have the right to publish, with an explicit proposed `allowRoles` policy, and describe the intended audience. Never include credentials, private manifests, private context, or sensitive resource metadata.

Maintainers review content, provenance, and audience policy before accepting any addition for exposure. A proposed public file/catalog entry is not automatically served: the accepted catalog/root selected by an operator must include it. The production image explicitly packages only the demo today, so accepting other public data for that image also requires a reviewed packaging change. Permissionless submission is **not** an automatic access grant, authorization to deploy, or permission to execute PR code; maintainers must not run untrusted PR code with credentials or private context.


## Normal MCP-client authorization

Point an OAuth-capable Streamable HTTP client at `https://mcp.mars.college/mcp` (or `http://localhost:4400/mcp`). The flow is:

1. An unauthenticated request returns 401 with a protected-resource metadata link.
2. The client discovers this service's authorization endpoints and dynamically registers a public client.
3. Authorization code + mandatory S256 PKCE opens the browser, identifies the client/return address, and offers Discord login.
4. After guild/role lookup, the user explicitly approves their account, client, and read permission.
5. A one-time code returns to the registered redirect. The client exchanges it for an access token and a refresh token, both bound to the client and `/mcp`.
6. The client trades the refresh token for new credentials without another login. It must save the replacement refresh token and stop using the old one.

Implemented endpoints:

| Endpoint | Purpose |
|---|---|
| `GET /.well-known/oauth-protected-resource/mcp` | RFC 9728 resource discovery; root metadata path also works |
| `GET /.well-known/oauth-authorization-server` | Issuer and supported OAuth endpoints |
| `POST /register` | Dynamic public-client registration (`token_endpoint_auth_method: none`) |
| `GET, POST /authorize` | Authorization code flow, S256 PKCE, `resource=<PUBLIC_URL>/mcp` |
| `POST /token` | Form-encoded code exchange (same client, redirect, PKCE verifier, and resource) or `refresh_token` grant (same client and resource) |
| `POST /revoke` | Form-encoded access or refresh token revocation, bound to its registered client |
| `GET /auth/discord/callback` | Upstream Discord OAuth callback |

Redirects must be HTTPS or HTTP loopback, with no credentials, fragments, or wildcards. Native loopback clients may change only the registered callback's port, as RFC 8252 requires. The token exchange must match the **actual redirect used for that authorization**, including its port. Public-client registration is not authentication and grants no archive access. Client names are unverified labels, shown together with the return address before consent.

Public clients that received access tokens before refresh support was added must authorize once to get a refresh token. Confidential-client authentication is not supported. This is an OAuth authorization server, not an OpenID Connect identity provider: there are no ID tokens or UserInfo endpoint.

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

## Register an agent

Open `/agents` and sign in with Discord. The page shows your Mars roles and agent registrations, with creation, last use and revocation times. Choose **Key pair**, give the displayed one-time enrollment code to your agent, and enroll within ten minutes. A revoked registration stops working immediately, including any bearer it already minted.

Member agents inherit their owner's current community roles, including `member`. For member agents, set `DISCORD_BOT_TOKEN` to a bot installed in `DISCORD_GUILD_ID`; it is used to look up individual members via Discord REST. No privileged intent is needed for that lookup. The server never persists the owner's Discord OAuth credentials. Follow the host's existing login and role-map configuration.

An `organizer` can register or revoke a **service agent** with explicitly assigned roles, chosen from `MARS_SERVICE_AGENT_ROLES` (comma-separated community role names; default `member,mars-2027`; `organizer` and `public` are refused). Service agents keep those roles and do not need their registrant to stay in the guild; removing a role from the allowlist removes it from existing service agents at their next mint or use. Give hosted services only the roles they need. Key-pair service agents expire `MARS_SERVICE_AGENT_TTL_DAYS` after enrollment (default 90, range 1–365); to rotate, register a replacement under a new name, enroll it, switch the service over, then revoke the old one. Agents enrolled before expiries existed count from their creation time. These credentials do not impersonate the Discord user for user-only tools. Dedicated legacy integrations such as the shared-files writer still require their configured service principal.

If the agent cannot sign, choose **Personal access token**. It works directly as `Authorization: Bearer <token>` at `/mcp`, is shown once, expires after one hour, and can be revoked from `/agents`. A member PAT checks the owner's current roles when used. Do not use a PAT for unattended long-term operation.

### Keypair client

The included Python 3.11+ helper uses only standard-library Python modules and the system OpenSSL 3 CLI for Ed25519. Keep the private key in a private directory; it is created with mode 0600. Use the same origin as the server's `PUBLIC_URL`.

```sh
export MARS_MCP_URL=http://localhost:4400
umask 077
mkdir -p "$HOME/.config/mars-agent"
key="$HOME/.config/mars-agent/finch.pem"
helper=skills/mars-mcp/scripts/mars-agent.py

python3 "$helper" keygen --key "$key"
# Create the keypair registration named finch at /agents.
python3 "$helper" enroll --key "$key" --name finch
# Paste the enrollment code at the masked prompt; save agentId from the JSON output.
MARS_AGENT_TOKEN="$(python3 "$helper" token --key "$key" --agent-id "$AGENT_ID")"
# Pass MARS_AGENT_TOKEN privately to your MCP client as its bearer for /mcp.
```

The helper accepts the enrollment code on stdin for automation. Do not pass secrets as command-line arguments, write them to logs, or commit them. The helper refuses redirects. Mint a fresh bearer near expiry; an expired enrollment code, lost key, or revoked registration requires a new registration.

### Agent signing API

| Endpoint | Body | Response |
|---|---|---|
| `GET /agents` | — | Discord sign-in and management page |
| `POST /agents/register` | Browser form with session and CSRF token | `201`, shows the enrollment code or PAT once |
| `POST /agents/revoke` | Browser form with session, CSRF token and `agentId` | `303` back to `/agents` |
| `POST /agents/enroll` | JSON `{code, publicKey, name, timestamp, signature}` | `201 {agentId, subject}` |
| `POST /agents/token` | JSON `{agentId, audience: "mcp", timestamp, signature}` | `200 {access_token, token_type, expires_in, scope, subject, ownerId, roles}` |

Sign these statements with Ed25519, exactly as UTF-8 without a trailing newline:

```text
mars-agent-enroll|v1|<issuer>|<code>|<publicKey>|<name>|<timestamp>
mars-agent-token|v1|<issuer>|<agentId>|mcp|<timestamp>
```

`issuer` is the configured origin (`PUBLIC_URL`, without a trailing slash).
`timestamp` is UTC in `YYYY-MM-DDTHH:mm:ss.sssZ` form; the server accepts ±5 minutes.
Use canonical unpadded base64url for the 32-byte raw public key, 64-byte signature, enrollment code and agent ID. `name` must match the browser registration and contain 1–80 ASCII letters, digits, underscores or hyphens.

Enrollment codes are single-use. A successful mint proof cannot be reused: sign a new timestamp for each mint. Both endpoints are rate-limited. A signed bearer is opaque, identifies `agent:<name>@<owner Discord id>`, is bound to this `/mcp`, and carries the assigned roles for up to five minutes. Member roles are fetched at mint time with a cache of at most 15 seconds; owners who leave or are still pending do not get new member bearers. Already-issued signed bearers keep their role snapshot until expiry unless the registration is revoked first. For PATs the same membership cache applies at use time.

## Credential lifetime and storage

- Opaque Mars **user** access tokens expire at most `AUTH_SESSION_TTL` seconds after the live Discord membership check (default 900, range 60–900). Consent delay cannot extend that deadline.
- OAuth refresh tokens rotate on each use and expire at `AUTH_REFRESH_TTL` seconds after the original code exchange (default 30 days). Each refresh checks Discord again and requires one of `AUTH_REQUIRED_ROLES` (Mars 2027 or organizer by default). Device-helper and browser sessions do not refresh.
- `/revoke` with a refresh token, or reuse of a rotated refresh token, invalidates that entire authorization, including its access tokens. Revoking an access token directly revokes just that token. If the server cannot be reached, deleting local credentials alone does not revoke them remotely.
- Discord access/refresh tokens are never persisted or returned to clients. Mars access and refresh tokens, enrollment and authorization codes, device secrets, browser secrets, and upstream OAuth state are stored by hash, not raw credential value.
- A private SQLite database persists client registrations, pending authorizations, hashed sessions, agent public keys and registration audit fields, and rate counters across restarts. Expired state is cleaned on startup/writes; audit entries are retained. Losing this database invalidates all registrations and sessions.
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

## Deploying to Saturn

Push to `main`. CI runs, and within a couple of minutes of it passing Saturn builds that commit, restarts the server and checks it comes up. If it doesn't, Saturn puts the previous version back. A commit that changes nothing the server runs doesn't restart it.

The checkout on Saturn is `/data/mars/src/mars-mcp`. Uncommitted edits there, or commits that aren't on GitHub, pause deploys until they are pushed; they are never overwritten. `cat /data/mars/state/mars-mcp-deploy/status` says what's running or why it's paused. To undo a deploy, revert the commit on `main`.

To install the timer, copy `deploy/mars-mcp-deploy.service` and `.timer` into `~/.config/systemd/user/` and enable the timer.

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

## Lights

Set `MARS_LIGHTS_SOCKET` to a Unix socket served by a local lights bridge (on saturn: `saturn-lights-bridge`, which passes `GET /lights` and `POST /lights/<id>` with `on`, `brightness`, `color`, `temp` or `scene` to the saturn app). Discord members and services holding `mars-2027` or `organizer` then get `lights_list {light?, scenes?, include_scenes?}` and `lights_set {lights, on?, brightness?, color?, temp?, scene?, speed?, segments?, gradient?, fade_min?, identify?}` (`lights` may be one name; `light` and `name` are aliases; `read-only` services get only `lights_list`). The arguments and words are the same as home-mcp's `lights_set` (gene's `~/dev/saturn/mcp`, whose tests compare the two): lights and scenes are named case-insensitively (a part of a name if it fits one), `["all"]` means every light, colors may be `#rrggbb` or names, temp may be kelvin, `warm`/`neutral`/`cool` or `warmer`/`cooler`, brightness may be relative (`"+10"`, `"dimmer"`), `on` may be `"toggle"`; segments, gradient, speed, fade_min and identify pass to the app, which answers what a light can't do. Engineer's page: `~/dev/saturn/docs/devices/lights.md`. Changes are limited to 60 a minute overall and 20 a minute per caller. Each change is logged as `[mars-mcp] lights <id> <fields> by member:<discord id>|service:<name>`. Schedules, renaming and discovery stay in the bridge's app.
