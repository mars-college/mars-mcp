# Community extensions

On `/mcp?tools=compact`, `browse_community_tools` lists published extensions five at a time. Filter by `maker` (Discord display name) or `text`, and pass `nextPage` as `page` for more. Search an exact tool name with `search_mars_tools` for its arguments. All community tools use `run_mars_action`, even if described as read-only.

## Submit one

1. Host a public HTTPS **Streamable HTTP MCP** endpoint. Implement `initialize`, `notifications/initialized`, `tools/list`, and `tools/call`. Return all tools in one page. See [`scripts/extension-echo.mjs`](scripts/extension-echo.mjs) for a small server you can run with `node scripts/extension-echo.mjs`.
2. Sign in to Mars MCP with Discord and call `extension_submit` with `{ "slug": "weather", "name": "Weather", "description": "Find a local forecast.", "url": "https://weather.example.org/mcp" }`. Use 1–22 lowercase letters, digits, or hyphens for the slug, starting with a letter or digit.
3. Check `/extensions` or `extensions_list`. After approval, tools such as `ext_weather__forecast` appear in clients that listen for tool updates. Refresh tools manually if your client doesn't support updates.

To replace your submission, send `extension_submit` again with the same slug. The replacement goes through review before it is callable.

Mars sends MCP `notifications/tools/list_changed` on the authenticated standalone `GET /mcp` SSE stream. Clients re-list tools after a notification. Reconnecting the stream also triggers a refresh to cover changes while disconnected.

Mars runs no extension code. It only proxies the reviewed tools, not the upstream server's resources, prompts, instructions, server-initiated requests, or tasks. Tools are labeled `[Community]` in their descriptions and annotation titles and carry `_meta["mars/community"] = true`. The published JSON Schemas are the upstream schemas; the upstream tool validates its own arguments. Community tool arguments and results go to or come from the external host. Do not send secrets or private data to a tool you don't trust.

## Caller identity

Discovery is anonymous. Only `tools/call` receives an `Authorization: Bearer` Ed25519 JWT signed by Mars. The public key set is at `/extensions/jwks.json` on the configured Mars origin. Verify the signature against keys from your **configured** Mars issuer, `typ: mars-extension+jwt`, `iss` (exact configured Mars origin), `aud` (exact submitted endpoint URL after URL normalization), `ext` (extension slug), `iat` and `exp` (60-second lifetime). `sub` is a stable, opaque user ID scoped to the extension slug; `jti` is unique per call. Never trust a key URL from an incoming token. If replay matters for your tool, retain consumed `jti` values until expiration. The host never receives the Mars token, Discord ID, username, or roles. Service principals have no community extension access; Discord-backed member agents act as their owner. The signing and pseudonym keys live in the private auth database; include it in backups to preserve identity.

## Review and operation

`MARS_EXTENSIONS_TIER` opts in and sets the default. In **open**, successful protocol discovery publishes automatically. In **agent**, an idle local model recommends approval or rejection and that decision takes effect automatically. In **human**, the report appears in the organizer queue at `/extensions`, where an organizer chooses Approve or Reject. A Discord organizer can also call `extension_review {slug, revision, decision}` or `POST /extensions/<slug>` with `{ "revision": 2, "action": "approve" }`. Read the current revision and report with `extensions_list`; stale revisions are refused. Organizer notifications are page-only.

The queued reviewer checks the handshake and tool schemas without ever invoking an unreviewed tool, even one marked read-only. It invokes the model with no tools and no community data, only extension display metadata and the discovered definitions. It waits for both llama.cpp `requests_processing` and `requests_deferred` to be zero; if metrics, model output, or discovery are unavailable, the review stays queued. A report is a recommendation, not a claim about what the server actually runs. The server rechecks tool definitions periodically and before every call, withdrawing the suite and re-queuing review if the definition changes. An unreachable endpoint cannot be called; the last reviewed catalog can still show until a change is observed. An approved endpoint can change behavior without changing its contract.

Organizers can disable any extension or re-enable it without bypassing review. The global kill switch disables discovery, workers, and management routes on restart, keeping the registry. Audit lines (`[mars-mcp] extension …`) from the MCP process record submissions, review outcomes, organizer actions, tool invocation outcomes and rate-limit refusals; they do not contain arguments, results, reports, usernames, or tokens. Registry and review states survive restarts in the auth database.

| Environment | Purpose |
| --- | --- |
| `MARS_EXTENSIONS_TIER` | `open`, `agent`, or `human`; unset disables the feature. |
| `MARS_EXTENSIONS_ROLE_TIERS` | Optional JSON map from Mars role to tier. The strictest matching override wins. With no match the default applies. Re-review evaluates overrides against the roles recorded at submission. |
| `MARS_EXTENSIONS_DISABLED` | `1` disables all extension functionality without clearing state. |
| `MARS_EXTENSIONS_MODEL_URL` | Loopback llama.cpp origin, default `http://127.0.0.1:8080`; expose `/metrics` and `/v1/chat/completions`. |
| `MARS_EXTENSIONS_MODEL_KEY_FILE` | Optional private file containing the model's bearer key. |
| `MARS_EXTENSIONS_TIMEOUT_MS` | Total upstream operation budget, default `8000`. |
| `MARS_EXTENSIONS_MAX_BYTES` | Total upstream response body budget per operation, default `262144` bytes. |
| `MARS_EXTENSIONS_CALLS_PER_MINUTE` | Shared rate limit per extension, default `20`. Each extension may have at most two calls in flight. |
| `MARS_EXTENSIONS_REFRESH_MS` | Interval for rechecking each reviewed extension, default `300000`. Scans and reviews are serialized. |
| `MARS_EXTENSIONS_LOOPBACK_URLS` | Operator-only JSON array of exact loopback endpoint URLs, for a locally hosted demo. Keep this empty for normal submissions. |

Public endpoints must use HTTPS and resolve exclusively to public addresses. Mars pins a vetted address for the connection, checks TLS for the original hostname, and refuses redirects or compressed upstream bodies. Each extension can list up to 20 tools and 24 KiB of reviewed definitions. One Discord account can have four registered slugs; the catalog holds up to 40. Call budgets are per extension and restart with the process. Disable blocks new calls, not remote work already sent.
