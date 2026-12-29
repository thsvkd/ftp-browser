# FTP Browser — agent guide

## Overview

Electron desktop FTP/FTPS browser. The main process (`src/main`) owns all I/O as services: one
basic-ftp connection per server (several servers can be connected at once), each with its own
transfer queue over a pool of parallel connections (large WAN downloads split into segments) and
server-to-server copies streamed between two of them, sharp thumbnails in a disk cache indexed in SQLite (better-sqlite3, which
also stores saved servers), local file operations, and auto-update (electron-updater, packaged
Windows installer only). The renderer (`src/renderer/src`, React 19 + zustand + Tailwind) shows
one explorer pane whose tabs each hold a local or remote folder (grid/list), a sidebar of places
and servers, and a right rail with the shelf (items gathered to drop into another tab) and
details, in 11 UI locales. The two sides talk only
through the preload bridge `window.api`.

## Before you start: sync the baseline (mandatory)

A stale local checkout silently invalidates specs, test numbers and implementations. It happened
once: six specs and 92 tests were built on `v1.3.0` while `origin/main` was already at `v1.4.0`
with its own multi-connection and split view — duplicate implementations of the same subsystem and
every one of those 92 `Test-N` numbers already taken upstream.

Before writing a spec, a test, or any code:

1. `git fetch --tags origin` — tags and releases move independently of your branch.
2. `git status -sb` — if you are behind `origin/main`, reconcile **first**, not after the work exists.
3. `git log --oneline HEAD..origin/main` — read what is already incoming. `gh release list` and
   `gh run list --limit 5` show the shipped version and the last CI results.
4. Reserve `Test-N` numbers from `origin`, not from the local tree (numbers are global across
   branches):

   ```sh
   git grep -h -o "covers: Test-[0-9]*" origin/main -- src script | sed 's/.*Test-//' | sort -n | tail -1
   ```

5. Check `git ls-tree --name-only origin/main docs/handoff/` for an existing spec on the same
   problem before writing one.
6. Fetch again immediately before `git push` — the remote can move while you work.

## Source map

- `src/main/index.ts` — bootstrap: creates the window and DB, calls every `register*Handlers`.
- `src/main/`: `ftp/` connection manager and remote file ops; `ConnectionRegistry.ts` keeps one
  `FtpSession` (manager, file ops, pool, queue, thumbnail queues) per `ConnKey` `user@host:port`
  (`src/shared/connKey.ts`) · `transfer/` queue, client pool, segmented download;
  `TransferHub.ts` merges the sessions' queues into one job list and owns `RelayLane.ts`
  (server-to-server copies) · `thumbnail/` generator + SQLite cache · `local/` local FS and thumbnails ·
  `db/` `database.ts`, `servers.ts`, `migrations/` · `ipc/` one `<domain>Handlers.ts` per domain ·
  `update/` `UpdateManager` · `operation/` copy/move/delete progress · `debug/` DevTools shortcuts ·
  `menu/`, `preview/`, `utils/` (`errorClassifier.ts`, `remotePath.ts`, `sparseFile.ts`).
- `src/preload/index.ts` + `index.d.ts` — the only bridge; exposes `window.api`.
- `src/renderer/src/`: `components/<area>/` (explorer, shelf, activity, layout, server, settings,
  thumbnail, common) · `stores/` one zustand `use*Store.ts` each (`useTabsStore` tabs and their
  locations and their type filter, `useListingStore` listing cache, `useShelfStore`;
  `useFtpStore` the connections by key; `useFileCategoryStore` user edits of the filter categories) ·
  `hooks/` · `lib/` pure helpers (`fileCategories` the type-filter matcher and default
  categories, `fileCategoryEdit` its settings reducers) · `i18n/` · `test/rendererTestUtils.ts`.
- `src/shared/` — imported by both sides: `types/` (incl. `ipc.ts`), `constants.ts`, `debug.ts`,
  plus repo contract tests. Aliases: `@shared/*` everywhere, `@renderer/*` in renderer and vitest.
- `script/` — dev helpers and `smoke-packaged.mjs`. `docs/handoff/` — feature specs (see below).

## IPC contract

- Channels are `domain:action` (`ftp:list`, `transfer:enqueue`); main→renderer events use the same
  shape (`transfer:updated`) via `win.webContents.send`; `window.api.on` returns an unsubscribe.
- Remote channels (`ftp:*` on a server, `transfer:send`, `thumbnail:*`…) take the connection's
  `ConnKey` (`conn`) as their first argument and resolve it with `registry.require(conn)`; events
  and jobs carry it as `server`.
- Every `ipcMain.handle` returns `IpcResult<T>` from `src/shared/types/ipc.ts`
  (`{ success: true, data }` | `{ success: false, error, code? }`). Return failures as values:
  `catch (err) { return ipcError(err) }` (`src/main/utils/errorClassifier.ts`).
- A new channel must be added in three places, or it fails only at runtime:
  1. `ipcMain.handle` in `src/main/ipc/<domain>Handlers.ts` (a new handlers file is also
     registered in `src/main/index.ts`);
  2. the `INVOKE_CHANNELS` / `EVENT_CHANNELS` allow-list in `src/preload/index.ts`;
  3. the `InvokeChannel` / `EventChannel` union in `src/preload/index.d.ts`.
- Renderer tests replace `window.api` with a mock, so they cannot catch a missing allow-list entry.
  Cover new channels in `src/preload/index.test.ts` (see Test-208) and try them in the running app.
- `IPC_CHANNELS` in `src/shared/types/ipc.ts` is a stale list nothing imports, not the registry.

## Commands

- `npm test` — whole vitest suite once (~25 s). `npm run test:watch` — watch mode.
- One file: `npx vitest run src/main/db/servers.test.ts`. One test: add `-t "<name substring>"`
  (matches `describe`/`it` names, not `covers:` tags).
- `npm run typecheck` (node + web tsconfigs) · `npm run lint` / `lint:fix` · `npm run format:check`.
- `npm run dev` — electron-vite with HMR; `npm run dev -- -- --devtools` turns DevTools on.
- `npm run build` — typecheck + `electron-vite build` into `out/`. `npm run build:unpack` — build +
  `electron-builder --dir` into `dist/`. `npm run smoke:packaged` — launches the single unpacked app
  in `dist/` with `--smoke-test`; run `build:unpack` first.
- `npm run test:mutation` — Stryker over the `mutate` list in `stryker.config.json`.
- `npm run test:coverage` currently fails: its provider `@vitest/coverage-v8` is not installed.
- `script/{setup,run,test,lint}.sh` have `.ps1` twins; change both together. `script/package.ps1`
  (Windows x64 installer + portable) has no `.sh` twin. `.ps1` files are UTF-8 BOM + CRLF, all
  else LF (`.gitattributes`). `./script/lint.sh` with no argument means `fix`: it rewrites files
  repo-wide (`eslint --fix`, `prettier --write .`); use `check` to only verify.
- Before committing: `npm run typecheck && npm run lint && npm test`, then
  `npx prettier --check <files you changed>`. Repo-wide `format:check` already fails on some
  `docs/handoff/*.md` files.
- CI (`.github/workflows/ci.yml`, push to main and PRs; Windows x64, Linux x64, macOS arm64/x64):
  `npm ci` → `npm test` → `npm run build:unpack` (includes typecheck) → `npm run smoke:packaged`
  (Xvfb on Linux). CI does not run lint or Prettier.

## Tests

- vitest with `globals: true`; the default environment is `node`. Renderer component/hook tests
  that need a DOM put `/** @vitest-environment jsdom */` on the first line.
- Tests are co-located `*.test.ts(x)` (plus `script/*.test.mjs`); test names are English.
- Main-process tests `vi.mock('electron', () => ({ ... }))` with only what the module uses (often
  `app.getPath`). better-sqlite3 13 loads an ABI-independent N-API prebuild, so after `postinstall`
  (`electron-builder install-app-deps`) tests still use a real `new Database(':memory:')`.
- Renderer tests: `vi.stubGlobal('api', makeApiMock(vi.fn()))` and the query helpers in
  `src/renderer/src/test/rendererTestUtils.ts`.
- `*.integration.test.ts` in `src/main/transfer/` use `startMockFtpServer`
  (`src/main/transfer/__fixtures__/mockFtpServer.ts`), a loopback server with only USER, PASS,
  FEAT, TYPE, STRU, OPTS, NOOP, PWD, SIZE, REST, PASV, RETR, STOR, QUIT and AUTH TLS/PBSZ/PROT (with
  `tls: true`). EPSV gets 500, anything else 502: no LIST/MLSD, CWD, MKD, DELE, RNFR/RNTO. RETR and
  SIZE ignore the path and serve the one `file` buffer; STOR uploads land in `server.stored`.
- Each test carries `// covers: Test-N`, mapping 1:1 to a case in a `docs/handoff/*.md` spec.
  Numbers are global and specs reserve them before tests exist, so the next free number is one
  above `grep -rhoE 'Test-[0-9]+' src script docs | sort -t- -k2 -n | tail -1` — **after a
  `git fetch`**. On a stale checkout that number is already taken upstream; take it from
  `origin/main` instead (see "Before you start: sync the baseline").

## Handoff specs (`docs/handoff/*.md`, Korean)

- A spec is the single input for one feature or bug: task type (R0), decisions settled in R1
  (usually with the human; IDs like `D3`/`M7`), rejected alternatives, numbered test cases, code
  pointers, done criteria. Cases not in the list are out of scope; do not add, merge or
  reinterpret them.
- Order: write the listed tests first and see them fail (RED), then implement to GREEN, then verify
  in the real app (R3). Done criteria often require re-scoping `mutate` in `stryker.config.json` to
  the changed lines (`git diff --unified=0 -- <file> | grep '^@@'`) and passing its `break: 70`.

## Conventions

- Prettier: single quotes, no semicolons, width 100, no trailing commas; 2-space indent.
- ESLint requires explicit return types on TS functions (`(): void`, `Promise<IpcResult<T>>`) and
  forbids `any`.
- Comments are Korean in most files and English in some; match the file you edit.
- Commits: English Conventional Commit subject with scope (`feat(transfer): …`, `fix(menu): …`,
  `docs(handoff): …`) and a Korean prose body explaining what changed and why.

## i18n

- `src/renderer/src/i18n/locales/en.ts` is the source of truth: keys `area.meaning`, placeholders
  `{{name}}`, `{{count}}` only for plurals. Plurals are `key_one`/`key_other` (+ `_few`/`_many` in
  `ru.ts`). All UI text goes through `const t = useT()` (components) with the base key:
  `t('delete.confirmTitle', { count })`.
- A new key goes into `en.ts` and, translated, into all 10 other locale files. Each ends with
  `satisfies LocaleMessages`, so typecheck fails on a missing key (`_one` is optional);
  `i18n.test.ts` fails on placeholders that differ from English or a missing plural category.
- A new locale must be added to `LOCALES` and `MESSAGES` in `i18n/index.ts`.

## Gotchas

- Contract tests in `src/shared/` read repo files and pin them; if one fails, rethink the change,
  not the test. `releaseArtifacts.test.ts`: `electron-builder.yml` (`files` allow-list `out/**`,
  `resources/**`, `package.json`, repeated in mac/linux; `asarUnpack`; artifact names),
  `release.yml`, `package.ps1`. `runtimeStack.test.ts`: electron 43, better-sqlite3 13,
  sharp ≥ 0.35, electron-vite 5, postinstall order, setup scripts. `ciWorkflow.test.ts`: `ci.yml`.
- electron-vite bundles main and preload as CJS (`package.json` has no `"type"`).
  `externalizeDepsPlugin` externalizes only `dependencies`, which ship from `node_modules`;
  everything in `devDependencies` (React, zustand, UI libs) is bundled. The native modules
  (better-sqlite3, sharp, koffi) are in `dependencies`.
- `out/main/` holds only `index.js`; `src/main/db/migrations/*.sql` are not copied, so the app (dev
  and build) runs the inline fallback SQL in `database.ts`: change both. Migrations are additive;
  never delete the user's existing `cache.db`.
- koffi is Windows-only: `src/main/utils/sparseFile.ts` imports it lazily on win32, and
  `electron-builder.yml` excludes it from mac/linux packages. Do not import it at top level.
- `--devtools` (`src/shared/debug.ts`) is the only way to enable DevTools, in dev too.
  `--smoke-test` (`src/main/smokeTest.ts`) works only in a packaged app and needs
  `FTP_BROWSER_SMOKE_USER_DATA`; `npm run smoke:packaged` sets both.

## Agent access (MCP and `ftpb`)

Spec: `docs/handoff/agent-access.md`. Off by default. For external agents (Claude Code, Codex…) the
app shows each tool's risk but never asks before running it; approval is left to the agent tool.
The built-in agent (spec `docs/handoff/builtin-agent.md`) is different: its calls arrive on their own
token and wait for the user's approval (`approvalGate.ts`, below).

- `src/main/mcp/McpService.ts`: Streamable HTTP on 127.0.0.1:47821, Bearer token, Host/Origin
  checks; writes the discovery files `<userData>/agent/{endpoint.json,token}` (0600, `discovery.ts`).
- `mcpTools.ts`: the 19 external tools (27 for the built-in agent, which also gets 7 `local_*` tools and
  `get_ui_context`, `builtinOnly`) in one `TOOLS` list. `risk` (read · write · upload · overwrite · delete) builds both
  the `[RISK: …]` first description line and the annotations. Tools call the app services
  (`AgentDeps`) through `agentOps.ts` (connect, rename, delete, download/upload planning);
  `jobTracker.ts` remembers finished jobs for `wait_for_jobs`; `thumbnailPreviews.ts` keeps one
  preview queue per connection. Errors are `CODE: message next-step` isError results. A new tool
  goes into `TOOLS`, the §2 table of the spec, Test-450 (`TOOL_COUNT` in `McpService.test.ts`), `riskPolicy.ts` and
  an `agent.action.<name>` (activity) and `agent.step.<name>` (chat steps, cards) message in every locale (Test-1350).
- Callers (`McpService.ts`): the external token and the built-in token have separate handlers, so the
  caller (`audience`) comes from the server's own token check and never from request headers or
  bodies. A built-in tool server is only built with a gate (fail-closed). Local paths for the
  built-in tools go through one policy (`localPolicy.ts`, spec B19).
- Approval gate (`approvalGate.ts`, built-in calls only): `riskPolicy.ts` rates each call
  (`classifyCall`; unknown tools are `delete`), presets (ask all · auto edit · auto) and per-level
  overrides decide whether to ask, and `authorize` waits for `respond`. Only `allow` and
  `allow-session` approve. It rates again right before running and asks again when the risk rose;
  a session allowance covers one folder, one server, one tool. Auto mode and a turned-off delete or
  overwrite question never survive an app restart. `subscribe`, `pending()` and `grants()` feed the
  window through the IPC below (the UI is `components/agent/`, phase 4b). Test numbers 1400–1410 and 1484–1495.
- Built-in agent IPC (`ipc/agentChatHandlers.ts`, spec B20, shared types `shared/types/agent.ts`):
  `agent:*` channels for sign-in, the conversation (one provider at a time; starting the other ends
  the open one), approvals, policy, session allowances, extra allowed folders (`agent.allowedFolders`,
  validated by `localGuard` with the tab-folder rule: under the home folder or an external volume,
  saves applied one at a time) and tab locations (`agent:ui-context`; local paths must be absolute;
  a local tab folder counts as allowed only when `LocalFileSystem.wasListed`, a guard against
  renderer bugs that assumes an uncompromised renderer). Closing the window ends the chat, sign-in
  and waiting cards, also on macOS where it is only hidden (`windowLifecycle.ts`: every IPC handler
  is bound to that one window, so never create a second one). The spec's B20 tables are the channel list (19 channels;
  `agent:logout` came with 4b) plus `agent:steer` and `agent:set-option` from `docs/handoff/agent-experience.md`. Test numbers 1572–1585, 1605–1611 and 1633 (`agent:ui-context` takes null to forget the tabs).
- Built-in agent experience (spec `docs/handoff/agent-experience.md`, Test-1670–1691): every message goes
  out with an `<ui-context>` block of the moment it was written (`uiContext.ts`; the store passes it along), a message sent during a reply is steered into the turn
  (`AcpRunner.steer`; if the turn does not take it, the store queues it and sends it when the turn ends; Stop returns whatever the model has not read to the input),
  and the model/effort come from the adapter's config options (`mode` is never shown or set). The chat log is a
  pure reducer (`lib/agentTranscript.ts`), Markdown is parsed to a tree (`lib/agentText.ts`) and drawn by
  `AgentMarkdown`; the conversation opens as soon as the panel shows and the user is signed in (`warmUp`).
- Built-in agent UI (phase 4b, spec §6 step 4): `components/agent/` plus one zustand store
  (`stores/useAgentStore.ts`, `connectAgentBridge()` subscribes the three events and restores
  state/pending cards/grants after a reload). The right rail has Info and Agent tabs
  (`RightRail.tsx`); the Agent panel can float (`AgentFloating`, `Alt+Shift+A`). Approval cards
  default focus to Deny (not while the message box, another field or a dialog has it; Esc in the
  message box moves focus to Deny, or stops the reply when no card waits, Enter there still sends); Auto and a turned-off overwrite/delete question go through a confirm
  dialog and send `confirmed: true`. Agent text is rendered as React text nodes only (no HTML,
  images or links) and every chat text, code blocks included, goes through `escapeUnsafe`. All `agent.*` strings are in the 11 locales (Test-1430 in `i18n.test.ts`).
  Cards show what main read before asking (`ApprovalRequest.targets`, `overwrites`, `fullPaths`, from
  `mcp/cardDetails.ts` via `GateCall.inspect`: delete target kinds and bounded folder counts, overwrite
  size/mtime comparison, unescaped full paths; read-only, 5 s limit, never used for decisions). The
  renderer escapes `fullPaths` with `shared/escapeUnsafe.ts`.
  Safety rules (Test-1620–1646): a card that just came first keeps Allow and Allow for this session
  disabled for 400 ms (`ALLOW_DELAY_MS`; Deny works at once; the list in `ApprovalCards` arms the
  first card's id and resets whenever the first card changes) and locks its buttons after answering;
  main puts every path in `fullPaths` (up to 2,000) and a card that could not list them all cannot be
  allowed; the renderer never trusts `canAllowSession` on a delete; the confirm dialogs for Auto and for
  turning off the overwrite/delete question start on Cancel (`ConfirmRequest.focusCancel`; plain delete
  confirmations still start on the confirm button); Back to Ask all clears every step the user turned on;
  `--dgx` is the text color on `--dg` (contrast test in `styles/contrast.test.ts`).
  The transfer panel lives inside `main` so it never covers the rail;
  a long card keeps its buttons pinned to the bottom of the list.
  Test numbers 1586–1604, 1612–1646 and the `covers` of 1425–1430.
- Target connection (`agentTarget.ts`, multi-connection MC18): the remote tools and `disconnect`
  take an optional `server`; without it they use the connection the agent last connected or named
  while still connected, else the only one; none is `NOT_CONNECTED`, two or more `AMBIGUOUS`.
  `connect` adds a connection and never logs in again to one already connected.
- GUI sync: `ftp:remoteChanged` (every FTP mutation, `ftpHandlers.ts`) and `agent:session`
  (connect/disconnect) feed `useAgentSync`.
- Activity (spec `docs/handoff/agent-activity.md`): `agentActivity.ts` counts running tool calls and
  the transfers/deletes agents started, and sends `agent:activity`; `AgentActivityIndicator` shows
  a window glow and a pill whose stop (`agent:stop`) ends running calls with `STOPPED_BY_USER` and
  cancels those jobs without turning MCP off; a stopped call checks `deps.stopped()` (`agentOps.ts`,
  `haltingLister`) before each further LIST, server command or enqueue. A command already sent and
  a main-connection transfer (cannot be cancelled) still finish; the pill shows `stopping` meanwhile.
  Settings › Agent access copies a Claude Code command,
  a Codex `config.toml` snippet or `mcpServers` JSON (`McpService.ts` builders).
- `ftpb` (`src/main/cli/`): a dependency-free MCP client of the same endpoint (one POST per request
  with the 2026-07-28 `_meta` envelope); always JSON; exit codes 0 ok, 1 tool error, 2 usage, 4 app
  unavailable. `script/build-cli.mjs`, run by a plugin in `electron.vite.config.ts`, bundles it into
  `out/cli/ftpb.cjs` (Node built-ins only), unpacked from asar (Test-562). Settings › Agent access
  copies the command that runs it with the app executable (`buildCliCommand`, `mcpHandlers.ts`).
- Tests: tool tests use fakes from `src/main/mcp/__fixtures__/agentHarness.ts`; CLI tests use the
  real `McpService` with fake tools (`src/main/cli/__fixtures__/`); `script/build-cli.test.mjs`
  builds the CLI and runs `--help` from a temp copy (Test-557).

---

# CLAUDE.md

Behavioral guidelines to reduce common LLM coding mistakes. Merge with project-specific instructions as needed.

**Tradeoff:** These guidelines bias toward caution over speed. For trivial tasks, use judgment.

## 1. Think Before Coding

**Don't assume. Don't hide confusion. Surface tradeoffs.**

Before implementing:

- State your assumptions explicitly. If uncertain, ask.
- If multiple interpretations exist, present them - don't pick silently.
- If a simpler approach exists, say so. Push back when warranted.
- If something is unclear, stop. Name what's confusing. Ask.

## 2. Simplicity First

**Minimum code that solves the problem. Nothing speculative.**

- No features beyond what was asked.
- No abstractions for single-use code.
- No "flexibility" or "configurability" that wasn't requested.
- No error handling for impossible scenarios.
- If you write 200 lines and it could be 50, rewrite it.

Ask yourself: "Would a senior engineer say this is overcomplicated?" If yes, simplify.

## 3. Surgical Changes

**Touch only what you must. Clean up only your own mess.**

When editing existing code:

- Don't "improve" adjacent code, comments, or formatting.
- Don't refactor things that aren't broken.
- Match existing style, even if you'd do it differently.
- If you notice unrelated dead code, mention it - don't delete it.

When your changes create orphans:

- Remove imports/variables/functions that YOUR changes made unused.
- Don't remove pre-existing dead code unless asked.

The test: Every changed line should trace directly to the user's request.

## 4. Goal-Driven Execution

**Define success criteria. Loop until verified.**

Transform tasks into verifiable goals:

- "Add validation" → "Write tests for invalid inputs, then make them pass"
- "Fix the bug" → "Write a test that reproduces it, then make it pass"
- "Refactor X" → "Ensure tests pass before and after"

For multi-step tasks, state a brief plan:

```
1. [Step] → verify: [check]
2. [Step] → verify: [check]
3. [Step] → verify: [check]
```

Strong success criteria let you loop independently. Weak criteria ("make it work") require constant clarification.

---

**These guidelines are working if:** fewer unnecessary changes in diffs, fewer rewrites due to overcomplication, and clarifying questions come before implementation rather than after mistakes.
