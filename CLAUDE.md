# CLAUDE.md

## What this is

`openclaw-snowluma` is an OpenClaw channel plugin that connects QQ to OpenClaw via the
[`@snowluma/sdk`](https://www.npmjs.com/package/@snowluma/sdk) OneBot 11 client. It speaks to SnowLuma
exclusively through that SDK — three configurable inbound receive modes (mention/keyword, digest,
realtime coalescing), active quote/forward-message resolution, and two read-only agent tools.

## Commands

```bash
npm run build       # tsc -> dist/
npm test            # vitest run
npm run test:watch  # vitest (watch)
npm run coverage    # vitest run --coverage (thresholds in vitest.config.ts)
npm run typecheck   # tsc --noEmit
npm run docs:dev    # VitePress docs, local preview (docs/)
npm run docs:build  # VitePress static build
```

## Architecture

Inbound pipeline: SnowLuma WS → `gateway.ts` → `segments.ts` (normalize) → `triggers.ts` (decide) →
`aggregator.ts` (window/batch) → `dispatch.ts` (resolves quotes via `quote.ts`, calls the OpenClaw
runtime, delivers the reply) → `outbound.ts` (send back to QQ). One branch skips the middle: a
`/summary` command is intercepted in `gateway.ts` by `summary.ts`, which fetches its own transcript
from SnowLuma and hands `dispatch.ts` a `kind: "summary"` batch directly.

Outbound, summarisation replies (`digest` + `summary`) pass through `markdown-text.ts` first: QQ renders
no markup, so the agent's Markdown is flattened to chat-readable plain text before `outbound.ts` sends
it. Realtime replies are short and conversational and go out untouched.

Images branch off the inbound pipeline at `dispatch.ts`: `image.ts` downloads each QQ image URL of a
realtime batch into the host's media store and hands the context an ordered `media` facts list carrying
LOCAL paths, because a path — not a url — is what makes OpenClaw attach a picture to the model turn.
Everything else about an image stays on demand, through the `snowluma_view_image` tool.

`src/*.ts`, one line each:

| File | Purpose |
|---|---|
| `types.ts` | Config and inbound domain types only — no logic. |
| `config.ts` | Resolves raw `channels.snowluma` config into a `ResolvedSnowLumaAccount` with every default applied; env fallback (default account only); `isPeerAllowed`. |
| `env.ts` | The only place that reads `process.env` (`SNOWLUMA_*`, `DASHSCOPE_API_KEY`, `ALIBABA_CLOUD_ACCESS_KEY_*`). |
| `client.ts` | Builds `SnowLumaWebSocketClient`/`SnowLumaHttpClient` from a resolved account; the action-client registry the gateway publishes its live socket into. |
| `segments.ts` | Normalizes raw OneBot message payloads (array/CQ-string/plain-string) into `SnowLumaMessageSegment[]` / `NormalizedMessage`; renders segments back to display text; owns the three primitives every agent-visible body shares — `sanitizeDisplayName` (the one flattener every nickname passes through), `safeMessageIdHandle`, and `formatImageHint`/`countImageSegments` (the one wording for a `snowluma_view_image` handle, and the count that wording must use). |
| `triggers.ts` | Pure decision logic: `evaluateTrigger` (mention/keyword/direct/reply-to-self), no I/O. |
| `aggregator.ts` | Three independent engines sharing one `accept()` entry point: realtime coalescing, digest summarisation, and a rolling reply-history buffer (drained into a realtime batch's `history` on flush). Timers are injected. |
| `summary.ts` | The on-demand `/summary` command: `matchSummaryCommand` (pure) + `runSummaryCommand`, which fetches the peer's recent history via `get_group_msg_history`/`get_friend_msg_history` and dispatches a `kind: "summary"` batch. Bypasses the aggregator entirely. |
| `markdown-text.ts` | Pure, dependency-free Markdown → plain text for QQ (headings → 【…】, bullets → •, emphasis/backticks stripped, link targets kept). Applied to summarisation replies only. |
| `quote.ts` | Actively resolves quoted/forwarded messages via `get_msg`/`get_forward_msg`, with depth/node/char budgets; counts the quoted message's images so `formatQuoteContext` can name the id `snowluma_view_image` needs. |
| `image.ts` | QQ image URL → local attachment: download/resize/store via `runtime.channel.media.*` + `runtime.media.*`, the `Media*` context fields, the tool-side loader (host-allowlisted) and the `describeImageFile` bridge. Never throws. |
| `voice.ts` | QQ voice → text for realtime batches (current, quoted, history): SnowLuma `fetch_ptt_text` first, then `get_record` (mp3, base64) through the host's `transcribeAudioFile`. Writes `data.transcript` on the record segment; `renderSegments` prints it. Never throws. |
| `media-files.ts` | File-name tag (`snowluma-image-…` / `snowluma-voice-…`) for everything we save, and the sweep behind `snowluma_clean_media` that deletes expired tagged files. Runs only when the tool is called; there is no timer. |
| `dispatch.ts` | Turns one `AggregatedBatch` into a single agent turn via `pluginRuntime.channel.*`, then delivers the reply back to QQ. |
| `envelope.ts` | Local, `openclaw`-free port of the host's inbound sender attribution (`formatInboundEnvelope`), which openclaw removed from `runtime.channel.reply`. Delegates the bracketed header to the host's `formatAgentEnvelope` — see hard constraints. |
| `gateway.ts` | Owns one long-lived connection per account; wires client events → triggers → aggregator → dispatch; tracks self-sent message ids. |
| `outbound.ts` | Target parsing (`group:<id>` / `private:<id>` / bare id), text chunking, outbound @-mentions (`[CQ:at,qq=N]` → real `at` segments; `rewriteNameMentions` for `@名字` tokens; `qq=all` never converts), `sendText`/`sendMedia`/`reactToMessage`. |
| `tools.ts` | Four agent tools: `snowluma_get_history`, `snowluma_get_group_members` (read-only), `snowluma_view_image` (downloads bytes; gated by `image.tool`) and `snowluma_clean_media` (deletes expired files; its rules come from `mediaCleanup` only, never from arguments, because any chat member can trigger it). Parameter schemas are plain JSON Schema literals (byte-identical to typebox 1.x `Type.Object` output; `typebox` is type-only — see hard constraints). |
| `web-search.ts` | The `bailian` `web_search` provider (Alibaba Bailian EnhancedSearch MCP), registered from `index.ts` via `registerCapabilities`; also `pluginConfigSchema` for `plugins.entries.openclaw-snowluma.config`, whose twin is the manifest's top-level `configSchema`. Tool name, parameters and result layout are undocumented upstream, so they are discovered from `tools/list` and by shape, never hard-coded. Unrelated to SnowLuma traffic. |
| `bailian.ts` | Shared by the Bailian modules: API key resolution (one key, `webSearch.apiKey` / `DASHSCOPE_API_KEY`), `callBailianTool`, error wording, `wrapUntrusted`. Always MCP, never DashScope's model APIs: only MCP calls draw down the Token Plan allowance. |
| `bailian-tools.ts` | The other Bailian services with a free allowance: `web_fetch` / `image_generate` / `tts` providers, plus the `bailian_*` tools where the host has no provider slot. Speech-to-text is a tool because the service takes public URLs only, while the host's media-understanding slot supplies bytes. New tools go into the manifest's `contracts.tools` AND `toolMetadata`. |
| `bailian-quota.ts` | Token Plan allowances via the console gateway (AccessKey from env → console token): `reserveQuota`, called before EVERY Bailian MCP call and failing closed, and the usage-only `bailian` provider behind `openclaw status --usage`. Never register it as, or alias it to, `qwen-token-plan`: the host takes all hooks of an id from the first plugin claiming it, which would disable the official qwen plugin's models. |
| `mcp-http.ts` | Minimal MCP Streamable HTTP client (JSON and SSE replies) for `bailian.ts` and `web-search.ts`; local because the entry graph allows no bare imports. |
| `params.ts` | Local, `openclaw`-free `readStringParam`/`readNumberParam` for `tools.ts` (keeps the entry graphs openclaw-free — see hard constraints). |
| `sdk.ts` | Self-patching lazy loader/registry for `@snowluma/sdk`: `ensureSnowLumaSdk()` (patch dist in place, then dynamic `import`) + synchronous `getSnowLumaSdk()` for post-load paths. The ONLY place the SDK is imported with value semantics — see hard constraints. |
| `plugin-entry.ts` | Local, `openclaw`-free port of `defineChannelPluginEntry` (+ `emptyChannelConfigSchema`) used by `index.ts`, so `index.js`'s graph imports no `openclaw/*` at runtime — see hard constraints. |
| `runtime.ts` | Module-level `PluginRuntime` store (`setSnowLumaRuntime`/`getSnowLumaRuntime`/...) that `dispatch.ts` reads from; hand-rolled to stay `openclaw`-free. |
| `channel.ts` | The `ChannelPlugin` surface itself — wires config/setup/outbound/actions/agentTools/gateway/status together for the OpenClaw host. |
| `config-schema.ts` | `snowLumaPlugin.configSchema` — plain JSON Schema literals mirroring `SnowLumaAccountConfig`/`SnowLumaChannelConfig`. NOTE: the control-UI config editor does NOT read this — it reads the MANIFEST (`openclaw.plugin.json` `channelConfigs.snowluma.schema`, see below); keep both in sync. `ChannelConfigSchema`/`ChannelConfigUiHint` are type-only — see hard constraints. |

`index.ts` and `setup-entry.ts` at the project root are the plugin's two OpenClaw entry points
(`openclaw.extensions` and `openclaw.setupEntry` in `package.json`).

## Hard constraints

- **SDK-only.** Never hand-roll the OneBot protocol, never open a raw WebSocket, never `fetch()`
  SnowLuma directly. Every interaction goes through `@snowluma/sdk` (`SnowLumaWebSocketClient` /
  `SnowLumaHttpClient` and their action methods / message builders). This is why protocol-level SnowLuma
  changes should only ever require bumping `@snowluma/sdk`, not touching plugin logic.
- **Every `saveMediaBuffer` call names its file through `taggedFileName` (`media-files.ts`), in the
  `inbound` subdir.** The host copies each attachment again per turn (agent workspace on 2026.8.1,
  `media/turn-input-*` on 2026.12.20) keeping the file name, and cleans up neither copy by default. The
  tag is the only thing that identifies our files in all three places, and the sweep deletes nothing
  without it — those directories are shared with other channels and the user.
- **The SDK owns reconnection.** `gateway.ts` never schedules a reconnect itself — it only reacts to the
  client's `onMessage`/`on("open"|"close"|"error")` events. Reconnect tuning (`account.reconnect.*`) is
  handed to `SnowLumaWebSocketClientOptions.reconnect` in `client.ts` and the SDK's own retry loop takes
  it from there.
- **Timers are injected.** `aggregator.ts` takes `now`/`setTimeoutFn`/`clearTimeoutFn` so tests drive
  windowing deterministically instead of racing real wall-clock delays. Don't reach for a bare
  `setTimeout`/`Date.now()` inside logic that needs to stay testable this way.
- **Summarisation turns must never set `CommandAuthorized: true`.** A `digest`/`summary` batch feeds the
  agent a chat window, not a command from a specific user — `dispatch.ts` hard-wires
  `CommandAuthorized: false` and omits `CommandSource` entirely for every `batch.kind !== "realtime"`,
  regardless of `allowFrom`. `/summary` is no exception: the user authorized a summary, not whatever the
  fetched transcript happens to contain. Do not special-case this away.
- **Every free-form wire value that lands in a STRUCTURAL slot of an agent-visible body is
  sanitized first — names via `sanitizeDisplayName`, message ids via `safeMessageIdHandle` (both
  `segments.ts`).** Same rule, two shapes. `safeMessageIdHandle` returns the id only when it is a plain
  integer and `undefined` otherwise (callers then omit the handle entirely) — rejecting rather than
  flattening, because a real QQ message id IS an integer and anything else is useless to
  `snowluma_view_image` anyway. It guards the two places an id is printed for that tool: the
  `（含 N 张图片…messageId=…）` hint in `formatQuoteContext` (where the id can still be the raw
  `[CQ:reply,id=…]` a chat user typed, when `get_msg` returns no id of its own) and the `[msgId:…]`
  handle on a `snowluma_get_history` line. Unsanitized, a `]` or a newline in either closes our own
  marker and forges a line.
- **Every display name that goes into an agent-visible body goes through `sanitizeDisplayName`
  (`segments.ts`), and the host must never prefix a body that already carries its own attribution.**
  Two halves of one rule about who-said-what in the prompt. (1) Nicknames/group cards are free-form
  remote text; raw, a newline in one opens a line of its own inside a transcript, a `[引用 …]` block, or
  the current-message label, which the agent then reads as a separate message from someone else.
  `renderTranscriptLine`/`renderSenderLabel` (`dispatch.ts`), `formatWho` (`quote.ts`), the `@name` in
  `renderSegments` (`segments.ts`) and both tool renderers (`tools.ts`) all flatten first — message TEXT
  stays verbatim, only names are structural. The `@name` case is the easiest to miss and the cheapest to
  exploit: a member's card reaches a transcript the moment SOMEONE ELSE @-mentions them. (2)
  `formatInboundEnvelope` (now `src/envelope.ts`) prefixes a group body with `name (id): `, which with
  a history block in front lands on 【历史聊天记录…】. So `buildRealtimeBody` attaches that label to the
  current message itself and sets `ComposedBody.senderLabelInBody`, on which `dispatch.ts` drops
  `sender` from the envelope call (`from` stays, for the header). The flag is safe to trust because
  `renderSenderLabel` mirrors `resolveSenderLabel` + `sanitizeEnvelopeHeaderPart` step for step: an
  empty label means the envelope formatter would also have produced none.
- **The inbound envelope's sender attribution is OURS now (`src/envelope.ts`), the header is still the
  host's.** openclaw removed `runtime.channel.reply.formatInboundEnvelope` (present through 2026.5.x,
  gone by 2026.8.1 — a gateway on the new host answered every message with
  `TypeError: … is not a function`). The surviving SDK export lives at
  `openclaw/plugin-sdk/channel-inbound`, which this plugin may not import at runtime, so `envelope.ts`
  ports the function's sender-attribution half verbatim and delegates the bracketed
  `[Channel from … timestamp]` header — timezone resolution, relative elapsed, locale — to
  `runtime.channel.reply.formatAgentEnvelope`, which the host still provides. `dispatch.ts` falls back
  to a host-provided `formatInboundEnvelope` when `formatAgentEnvelope` is absent, so older hosts keep
  working. `test/envelope.test.ts` pins the port against the real SDK function; that parity block skips
  itself (with a stated reason) on a Node too old for openclaw's own engine floor, because
  `channel-inbound` drags in the host's SQLite state DB.
- **An image reaches the model through a LOCAL PATH, never through a url — and the canonical carrier is
  the ordered `media` facts list.** Verified against openclaw 2026.8.1: the host writes an inbound
  attachment into the prompt as `[media attached: <path> (<mime>) | <url>]`, built by
  `buildInboundMediaNoteProjection`, which reads `ctx.media` (`MediaFact[]`, where array position IS the
  attachment's identity) and skips any fact with neither path nor url; the embedded agent then recovers
  it with `detectImageReferences`, which **still explicitly rejects `http://`/`https://` references**. A
  url-only fact therefore produces no picture; that is why `image.ts` downloads first. It does so through
  `runtime.channel.media.{readRemoteMediaBuffer,saveMediaBuffer}` (SSRF guard, byte cap, and a media dir
  that is already one of the host's default readable media roots) rather than a bare `fetch()` +
  `fs.writeFile` — and off the runtime object, so no `openclaw/*` runtime import appears.
  `buildMediaContextFields` also still emits the LEGACY `Media*` projection (`MediaPath(s)`,
  `MediaUrl(s)`, `MediaType(s)`) built from the same array in the same order, so an older host keeps
  working and either precedence rule reads identical values — openclaw folds those fields into
  `ctx.media` via `resolveMediaFactsWithPrecedence`. That compatibility record
  (`media-legacy-projection`) is **removal-eligible from 2026-10-01**; when it goes, delete the legacy
  half and keep `media`. Separately, `models.providers.*.models[].input` must contain `"image"` for the
  agent model, or the loader drops the attachment silently — see `docs/guide/images.md`.
- **Media behaviour follows the bundled channels' conventions, not invented ones.** Three of them are
  easy to reimplement badly and were: (1) the size ceiling is the channel-standard `mediaMaxMb` chain
  (account → `agents.defaults.mediaMaxMb`, ported from `resolveChannelMediaMaxBytes`), with
  `image.maxBytes` only as a more specific override; (2) the private-network opt-in accepts all four
  spellings the host's `isPrivateNetworkOptInEnabled` still accepts, at the ACCOUNT level, because an
  operator who set it for Telegram expects it to mean the same thing here; (3) downloads run
  concurrency-limited (`mapLimit`, 3 — Slack's number) and their timeout actually `abort()`s the
  request, because this runs before the agent turn starts and a serial loop multiplies `timeoutMs` by
  the number of pictures somebody pasted. Separately, an image returned by an agent TOOL must be fitted
  to the host's tool-image envelope (1200px / 5 MiB, `agents.defaults.imageMaxDimensionPx`) by us:
  the host re-sanitizes inbound attachments (`detectAndLoadPromptImages` → `sanitizeImageBlocks`) but
  passes a plugin tool's content blocks through untouched. `describe` mode is exempt — those bytes
  become a file for the vision model, never a block in this turn's context.
- **An image's type comes from its BYTES, and the host's `detectMime` must not be shown the claim.**
  `sniffImageMagic` (`image.ts`) is the authority for "is this an image at all", on both the download
  and the `data:` path, because the declared type (`Content-Type`, or the mime in a data URL) is remote
  input on both. `detectMime` is consulted bytes-only as a second opinion for exotic formats —
  passing it `headerMime` would defeat the whole check, because `detectMimeImpl` returns a non-generic
  `headerMime` verbatim when its own sniff comes up empty (`isGenericMime` counts only
  `application/octet-stream`/`application/zip`). Re-verified against openclaw 2026.8.1:
  `detectMime({buffer: <html>, headerMime: "image/png"})` answers `image/png`;
  `detectMime({buffer: <html>})` answers `undefined`. The local magic table also removes the
  dependency on the host's `file-type` dynamic import succeeding — if that ever fails to load, a
  detectMime-only check would reject every real photo instead of only the fakes.
- **The `snowluma_view_image` recovery hint fires only for images that were tried and LOST.** Naming a
  message id in the body is an invitation to spend a tool call, so `dispatch.ts` gates it three ways:
  `image.tool` must be on (otherwise it names a tool `createSnowLumaAgentTools` never returned),
  `image.enabled` must be on (otherwise it contradicts the operator on every picture), and the url must
  have been inside `selectInboundImageUrls` — a url dropped by `maxPerMessage` is the cap doing its job,
  and hinting at it hands the agent a way around the ceiling.
  The HISTORY block's handle (`renderHistoryTranscriptLine`) is the same affordance under a different
  rule: a history image is never a candidate for attachment (only `batch.messages` are downloaded), so
  there is no attempt to have lost and no operator setting to contradict — it gates on `image.tool` +
  `toolsEnabled` only, and `image.enabled: false` makes it MORE useful, not less. Without it a picture
  that scrolled past renders as a bare `[图片]` with nothing behind it. The digest/summary transcript
  deliberately does NOT carry handles — a summarisation turn over a 1000-message window would invite a
  tool call per picture.
  Three further rules hold at ALL THREE hint sites. (1) The wording is `formatImageHint`
  (`segments.ts`), never re-spelled locally. (2) The count is `countImageSegments`, NOT
  `extractImageUrls(...).length` — a url is what `image.ts` needs to download bytes, a placeholder is
  what the agent sees, and the tool re-fetches through `get_msg`, so an image segment carrying neither
  `url` nor `file` is still viewable and still gets its handle. Counting urls prints a number that
  disagrees with the `[图片]` placeholders in front of the agent and skews the `index` it passes.
  (3) The handle goes BEFORE the message text, in the slot `tools.ts` puts `[msgId:…]` in: text is
  passed through verbatim, so a trailing handle after a message ending in a newline strands itself on
  a transcript line of its own, and `renderHistoryReference`'s tail-slice truncation keeps such a
  handle while cutting away the header it belongs to.
- **Neither entry's runtime module graph (`index.js` *and* `setup-entry.js`) may import anything from
  `openclaw/*`.** OpenClaw's loader synchronously `require()`s BOTH entries while also asynchronously
  `import()`ing them; if a sync require touches an `openclaw/plugin-sdk/*` module that the async import
  has mid-evaluation, Node throws `ERR_REQUIRE_ESM_RACE_CONDITION` and the whole plugin fails to load
  (0.1.1 fixed only `setup-entry`, so the race moved to `index.js`; 0.1.2 fixed both). That is why the
  entire compiled plugin has ZERO `openclaw` runtime imports: `index.ts` uses the local
  `src/plugin-entry.ts` (`defineChannelPluginEntry` + `emptyChannelConfigSchema`), `setup-entry.ts`
  inlines `defineSetupPluginEntry` (`{ plugin }`), `tools.ts` uses `src/params.ts` instead of
  `readNumberParam`/`readStringParam`, and `runtime.ts` hand-rolls the store instead of
  `createPluginRuntimeStore`, and `dispatch.ts` uses `src/envelope.ts` instead of
  `openclaw/plugin-sdk/channel-inbound`. Every `openclaw` import in `src/**` must stay `import type` only
  (erased); the plugin reaches the host solely through the runtime `api`/`ctx` objects.
  `test/load-graph.test.ts` enforces this for both entry graphs. When bumping the `openclaw` peer range,
  re-verify the ported helpers against `node_modules/openclaw/dist/plugin-sdk/core.js` (the
  implementation now lives in the `core-*.js` chunk that file re-exports).
- **Type-only imports must name a FOCUSED subpath — the `openclaw/plugin-sdk` root barrel is gone.**
  openclaw's July 2026 sweep removed the root SDK barrel and `plugin-sdk/compat` outright (see
  `node_modules/openclaw/docs/plugins/sdk-migration.md`), so
  `import type { … } from "openclaw/plugin-sdk"` no longer type-checks. Current mapping for what this
  plugin uses: `OpenClawConfig` → `openclaw/plugin-sdk/config-contracts`; `ChannelPlugin` /
  `ChannelConfigUiHint` → `openclaw/plugin-sdk/channel-core`; `ChannelAgentTool` →
  `openclaw/plugin-sdk/channel-contract`; `OpenClawPluginApi` → `openclaw/plugin-sdk/core`;
  `PluginRuntime` → `openclaw/plugin-sdk/runtime-store`. `ChannelConfigSchema` and
  `ChannelAgentToolFactory` have no public export at all any more and are derived structurally
  (`NonNullable<ChannelPlugin["configSchema"]>` in `config-schema.ts`, and the same trick for
  `agentTools` in `test/channel.test.ts`). The subpaths `channel-lifecycle`, `channel-message`,
  `channel-reply-pipeline`, `config-runtime` and `infra-runtime` are on a 2026-09-01 removal gate — do
  not start using them.
- **Every agent tool carries `catalogMode: DIRECT_ONLY` (`params.ts`), and media providers implement both
  `isConfigured` and `isConfiguredAsync`.** Verified against openclaw 2026.12.20: Tool Search is on by
  default and defers plugin tools behind an English-only lexical search, which our Chinese descriptions
  never match; `direct-only` keeps them in the model's tool list. The synchronous `isConfigured` is
  removed in the first January 2027 stable release, while older hosts know nothing else.
- **No static bare runtime imports in either entry graph except `node:*` builtins.** OpenClaw's
  installer runs `npm install --ignore-scripts` (hardcoded, plus `NPM_CONFIG_IGNORE_SCRIPTS=true`) and
  may reuse an existing generation install dir, so the plugin cannot rely on install-time scripts or on
  any dependency beyond what a bare manifest install guarantees. Concretely: `@snowluma/sdk` is loaded
  ONLY via the deferred `import("@snowluma/sdk")` inside `src/sdk.ts` (after the load-time self-patch —
  a static SDK import would make ESM linking resolve the SDK's broken internal specifiers before any
  plugin code could patch them), every other module keeps SDK imports `import type`-only and reads SDK
  values from `getSnowLumaSdk()`; and `typebox` is type-only (tools.ts ships plain JSON Schema
  literals). `test/load-graph.test.ts` enforces all of this for both entry graphs. (History:
  `Cannot find module 'typebox'` up to 0.1.3; fixed structurally in 0.1.4.)
- **The control-UI config editor reads its schema from the MANIFEST, and that schema may not use
  `$ref`.** The gateway (normalizer ported from openclaw 2026.7.1; the constructs this manifest uses
  re-checked against 2026.8.1's `config-form-*.js`) builds its `config.schema` response for
  `channels.snowluma` from `openclaw.plugin.json` → `channelConfigs.snowluma.{schema,uiHints}` via the
  plugin-metadata/manifest registry — it never consults the loaded module's
  `snowLumaPlugin.configSchema` for this. The UI's form renderer supports only a JSON-Schema subset
  (`type` object/array/scalars, `enum`, scalar-branch `anyOf`/`oneOf`, `additionalProperties` as map
  schema) and resolves NO `$ref`/`$defs`/`allOf` — an unsupported node renders as "Unsupported schema
  node. Use Raw mode." instead of fields (history: 0.1.5's manifest used `$ref`/`$defs` and exactly
  those five object-valued fields broke; 0.1.6 inlined them). `test/manifest-schema.test.ts` ports the
  UI normalizer and enforces renderability plus the gateway's 256KB schema budget. Keep
  `src/config-schema.ts` (the module-level twin) in sync when editing the manifest schema. Because the
  manifest inlines the account schema TWICE (top level = the default account, and
  `accounts.additionalProperties` = every named one), a new account field has to be added in both
  places; `contracts.tools` is a third list to keep current when a tool is added or removed.

## `@snowluma/sdk` ESM patch

`@snowluma/sdk` (through at least v1.12.8) declares `"type": "module"` but ships compiled output with
extensionless relative imports (`from './client/api-client'`), which Node's ESM resolver rejects
(`ERR_MODULE_NOT_FOUND`) before any plugin code runs. The rewrite (add `.js` / `/index.js` to relative
specifiers that resolve on disk; idempotent) exists in two synchronized copies:

- **`src/sdk.ts` (`patchSnowLumaSdkDist`) — the path that matters in production.** Runs at plugin load
  time, immediately before the first dynamic `import("@snowluma/sdk")`, because OpenClaw installs
  plugins with `--ignore-scripts` and `postinstall` therefore never runs on a gateway.
- **`scripts/patch-snowluma-sdk.mjs` — `postinstall` fallback** for manual `npm install` flows and dev
  checkouts. Re-run by hand after anything that replaces `node_modules/@snowluma/sdk` without scripts
  (`npm ci --ignore-scripts`, restoring `node_modules`): `node ./scripts/patch-snowluma-sdk.mjs`.

When editing the rewrite semantics, change BOTH copies. **Delete both once upstream ships a fixed
build** — this is a workaround for a bug in `@snowluma/sdk`, not a permanent part of the design.

## Testing conventions

- `test/*.test.ts`, run with vitest (`vitest.config.ts`: node environment, coverage thresholds
  lines/functions/statements 80%, branches 70%).
- No real sockets and no real OpenClaw host: every module takes its collaborators as injectable
  dependencies (`ToolDeps`, `DispatchDeps`, `AggregatorOptions.setTimeoutFn`, `GatewayContext.clientFactory`,
  etc.) and tests pass hand-written fakes, not mocks of the real SDK/host classes.
- `test/helpers/mock-runtime.ts` (`createMockRuntime`) is the hand-written `PluginRuntime` double used by
  `dispatch.test.ts` — it implements exactly the `pluginRuntime.channel.{activity,routing,reply,commands}`
  surface `dispatch.ts` calls, and exposes `state.last*Args` for assertions.
- The "no `openclaw` runtime imports" rule is about the two ENTRY GRAPHS, not the test suite — a test may
  import openclaw for real. `dispatch.test.ts` does exactly that (`openclaw/plugin-sdk/channel-envelope`)
  for one regression: `createMockRuntime`'s `formatInboundEnvelope` returns `args.body` verbatim, so it
  cannot observe the host's own "name (id): " body prefix, and only the real formatter can prove that
  prefix no longer lands on the history block.

## Reference material

Design contracts (`CONTRACT.md`, `CONTRACT-WAVE2.md`) and research dossiers/reference-plugin checkouts
used while building this plugin lived in a session-scoped scratch directory outside this repo and are
**not guaranteed to be present in a future session**. Treat this source tree, the installed
`node_modules/@snowluma/sdk/dist/**/*.d.ts`, and the installed `openclaw/plugin-sdk` type declarations as
the authoritative references going forward.
