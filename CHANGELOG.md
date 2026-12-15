## 0.30.0

- **DSH 0.3 session features.** Session cards show the owner's read/unread
  state and toggle it through the `sessionStatus` service; workspace and
  workspace-list rows show unread counts. Workspaces gain **Archive all**,
  which archives their sessions and closes their topics. A Session panel card
  summarises the environment and read state with a Web panel link. A turn
  resumed by the `session-auto-resume` plugin posts an "auto-resumed" notice in
  its topic.
- **Web remote pairing.** `/web` now asks the DSH 0.3 remote-connection service
  for a short-lived single-use browser login link and falls back to the
  launch-token link when remote pairing is unavailable. The admin can list and
  approve/deny browser pairing codes from the bot chat with `/pairing`.
- **Plugin manager 0.3 alignment.** `/plugins add` accepts Git URLs and the help
  names the Plugins page's Git-source market. Bundles installed from a pinned
  Git source no longer offer an npm-release update: their detail card points to
  the Plugins page or a new `/plugins add` spec instead.
- **Compatibility.** Tested on DSH `0.3.0-rc.2`; typecheck, tests and build
  pass, and the candidate was mounted on 0.3.0-rc.2 in a disposable VM and
  exercised through the owner API for browser pairing.

## 0.29.0

- **One entry point: `/start`.** The private-chat control center no longer
  advertises `/menu` or `/panel`. Those old commands, and private
  `/dashboard`, silently redirect to `/start` so existing keyboards and muscle
  memory keep working without adding more commands to the help index or the
  Telegram command menu.
- **Widget-first Home, rich fallback.** `/start` now tries the HTML widget Home
  first. On `INPUT_MEDIA_WIDGET_NOT_ALLOWED` it caches the refusal for ten
  minutes and posts the same menu as a rich card. Detail screens remain rich
  cards because every action and inline keyboard already works there; the
  widget Home's tiles navigate into those screens.
- The test harness now models Telegram's production widget block by default and
  has an explicit `widgets: true` mode for the allowed path. Tests cover the
  widget Home, its navigation into a rich screen, and the fallback.
- Removed the stale legacy-panel command documentation; the card widget
  renderer and old widget-query handlers remain for compatibility.

## 0.28.0

- **Private-chat Home, redesigned around status and scanning.** The root card
  now leads with a plain-language health summary (`✓ All systems normal`,
  update available, or needs attention), followed by the workspace/session/live
  counts. The eight destinations are full-width menu rows with familiar symbols
  and short summaries, not a dense two-column grid; every row remains a native
  Telegram button with a 44 px target.
- **Clearer names and hierarchy.** `Sessions` is now `Workspaces` (the screen
  has always listed workspaces; sessions remain in the subtitle), and the
  System card puts recovery and restart actions after read-only and preference
  actions.
- **HIG-informed choices.** One prominent status block, one-row destinations,
  short verb/noun labels, a single Home/Back path, destructive actions isolated
  behind confirmation, and the existing theme-token styling. The widget card
  renderer gets matching icons and a pressed state for the day Telegram allows
  widgets again; the live menu remains rich-card based because `sendWidget` is
  still refused in production.
- Regression tests assert the new Home labels, status copy, one-row keyboard and
  icon rendering.

## 0.27.0

- **Telegram widget authoring skill.** Telegram's official LLM prompt for
  writing widgets (the rules for the 32 KB/4 KB limits, theme variables,
  supported HTML/CSS/JS, state and lifecycle) is packaged as the
  `telegram-widgets` runtime skill, copied from the widgets guide with the
  production-availability caveat noted. Both packaged skills are registered
  together at connector load; `/telegram-widgets` loads it like any other
  user-invocable skill.
- The runtime skill loader now registers a list of packaged skills rather than
  one hard-coded file; missing one is not fatal to the other.
- Tests cover both skill registrations and the widget prompt content.

## 0.26.1

- **`/sync` deletes topics for archived sessions.** A session archived from the
  Web UI kept its topic and binding forever because `/sync` skipped archived
  sessions. It now deletes the topic, disposes its runtime and removes the
  binding; a topic already deleted by hand is cleaned up the same way, while a
  transient Telegram failure keeps the binding for the next sync and is
  reported.
- **Sessions missing from the workspace index are adopted.** `/sync` now reads
  the session corpus once, finds ordinary top-level sessions whose canonical
  cwd is an attached workspace, attaches them to that workspace and creates
  their topics. Subagent and side conversations are not turned into topics.
- **Failed topic creation is no longer silent.** `/sync` used to stop its
  creation loop without explanation when Telegram refused a topic. It now
  continues with the remaining sessions and reports the failure (and the
  affected count) in the summary.
- Regression tests cover archived topic deletion, corpus-based discovery
  (including subagent/other-workspace exclusions) and creation-failure
  reporting.

## 0.26.0

- **DSH 0.3.0 line supported.** The peer range widens to `<0.4.0-0`. The 0.3.0
  API keeps every symbol the connector uses — `agents.create`/`resume`,
  `SessionId`, `SessionEvent`, `session/event`, `agent.model` and
  `createUserMessage` — so no code change was needed. `dsh-agent` adds
  `parentSource`/`createFromData`, `dsh-session` moves the `Session` class to
  `./session.ts` (type export at the root), and `dsh-llm` drops
  `assertUsableApiKey`; none are used here.
- Typecheck, the full test suite and the build pass against `0.3.0-rc.1`.

## 0.25.1

- **Model switches use DSH's durable selection.** `/model` — the command, the
  session card and the dashboard — records the choice through
  `agent.model.select()` when the runtime exposes the DSH 0.2.2 API, so the Web
  UI and the bot share one route instead of two. A choice made while the session
  has no live agent stays pending and is recorded when the agent starts; a
  selection recorded in the Web UI is adopted into the binding, not overwritten
  by `agentOptions`. DSH 0.2.1 keeps the previous dispose-and-recreate path.
- **DSH `0.2.2-rc.5` compatible.** The dev dependencies and the compatibility
  matrix move to `0.2.2-rc.5`; the peer range still admits both `0.2.1-rc.5`
  and `0.2.2-rc.5`. The connector never passed the removed
  `CreateAgentOptions.parentAgent`.
- New tests cover the live, idle and Web-UI-selected paths.

## 0.25.0

- **Presented files are delivered to Telegram.** A successful `present` now
  uploads each declared file as a document: into the session's topic when it
  has one, into the workspace dashboard when the workspace has a group but the
  session has no topic, and into the control chat for a Web-UI-only workspace.
  SSH-built APKs and other final artifacts no longer stop at the Web UI.
- **Bounded and deduplicated.** Only regular files inside the session's
  workspace are sent (symlinks are resolved first); the public Bot API limit is
  50 MB. Duplicate declarations in one turn are sent once, while a rebuilt file
  presented in a later turn is sent again. Oversized or out-of-workspace files
  get a short explanation instead of a silent drop.
- **`sendDocument` added to the Telegram client** as a multipart upload with
  topic and caption support; the bot pool paces it like any other send.

## 0.24.1

- **Workspaces created outside the bot are discovered.** `/workspaces` listed
  only the bindings the connector had written, so a workspace created in the
  Web UI (or restored from another DSH home) was invisible and `/bind` could
  not name it. At boot and on every reconcile the connector now adopts every
  runtime registration as a group-less binding (`chatId: 0`), so
  `/workspaces` lists it with its startgroup link, `/workspace link|remove`
  finds it, and `/bind` can attach it. Imported entries keep their runtime
  session count in the list. Startup adoption is silent; a workspace that
  appears later gets the usual one-time group-less reminder.
- **`/workspaces` refreshes before listing.** A workspace added in the Web UI
  while the bot is running appears on the next command, not only after the
  reconcile interval.

## 0.24.0

- **A group may host several workspaces.** `/bind` and another startgroup link
  now add a workspace instead of refusing a group that already has one. A
  workspace still lives in exactly one group; moving it clears only its own
  bindings in the old group and leaves sibling workspaces alone.
- **Topic prefixes are the routing key.** When a group gains a second
  workspace, every existing session topic is renamed to `[Workspace] title` and
  new topics follow the format. An empty topic is routed by that prefix; a
  topic renamed by hand without it is repaired and explained. One-workspace
  groups keep bare titles.
- **`/sync` walks every attached workspace.** It adopts all active sessions in
  every connected workspace (or the one named in `/sync <workspace>`), skips
  archived sessions, probes existing topics and creates prefixed topics for the
  rest. Old bare titles are upgraded on the first sync in a shared group.
- **Scoped management.** `/new <workspace> <title>`, `/unbind <workspace|all>`,
  `/unarchive <workspace> <id>`, per-workspace `/sessions`, `/status`,
  `/archived` and the group dashboard; `/workspace remove` deletes only that
  workspace's topics. The control app counts each workspace's sessions
  independently.
- **Durable topic names.** `bindings.json` keeps a `topicTitles` inventory
  (`chat:thread → name`) so a hand-made prefixed topic can still be routed after
  a connector restart, before any edit event. It is optional on load; old
  bindings need no migration.

## 0.23.0

- **Mobile toolchains in the control app.** System now has a *Mobile
  toolchains* row with iOS and Android state: installed versions, Darwin SDK,
  Apple login, disk free, and a requested-but-missing warning. iOS offers
  Install SDK, login instructions, logout and remove; Android offers
  install/repair, remove and the existing restart. All install/remove/SDK work
  goes to the setup updater's new `/devtools` job; the rich card polls `/status`
  and can cancel.
- **Apple login is still host-only.** Telegram never asks for an Apple password
  or 2FA; the card prints the host command. Without a token, builds work and
  deploy commands refuse.
- **HTML panel parity.** The legacy `/panel` System tab gains a *Mobile
  toolchains* row that opens the full chat card; the widget document stays
  inside its 4 KB compressed budget. Wired to the same payload as the rich card.
- Removal and logout confirm first; install/remove jobs are admin-only.


## 0.22.0

- **The full control app.** Home now has eight destinations: Sessions, Plugins,
  Updates, Components, System, Settings, Help and Web UI. The rich card is the
  carrier, so the same screens work while Telegram has HTML widgets disabled.
- **Plugins.** List with status and errors; detail with update, enable/disable,
  remove confirmation, configure-in-Web-UI and approve-build-scripts actions;
  add via a one-line spec prompt and the existing inspection/confirmation.
- **Updates.** Connector, Penpot, plugin and setup entries; explicit Check for
  updates; previews; Start delegates to the stable updater, whose progress and
  trial card follow. Plugin updates list.
- **Sessions/Workspaces.** New workspace, link and remove; workspace → New
  session; session → Manage with Rename, Close and Forget. Text prompts use the
  chat and return to the card.
- **Components, Settings, Help, Web.** Component enable/disable, port prompt,
  refresh; timezone/firewall prompts, reactions and control-chat handoff;
  category help browser; signed Web UI open/send.
- **Confirmations, prompts and empty states** are card screens; text-entry
  actions open a one-line chat prompt and return to the same card.
- `/panel` remains the legacy tabbed widget for the transition.

## 0.21.2

- **A failed plugin update no longer restarts into the wrong state.** The
  restart fallback was passing the target plugin spec (for example Penpot
  0.10.4) as the supervisor's connector ref, so the setup tried to install
  Penpot as the Telegram connector, the connector did not boot, and the
  supervisor rolled back after 120 s. The updater now distinguishes the
  connector target from every other target: only the connector uses a `ref`;
  other plugins restart the profile without one, and only after the package
  change is on disk.
- **Failed manager operations abort cleanly.** Remove/install are retried; a
  failure leaves the runtime and the plugin untouched. A restart is only used
  for `restart-required` package changes.
- **Updater 0.2.1 upgrades at connector start**, outside update commands, with
  the timer cancelled if the connector is replaced. A non-connector update is
  refused while the installed updater is still the older build, with a clear
  “restart once” message.
- **Previous spec restore.** If an install fails after a successful remove, the
  updater reinstalls the previous spec instead of leaving the plugin missing.

## 0.21.1

- **Fixed a nested HMR transaction during plugin updates.** The updater was
  upgraded inside the update command; that opened a second HMR transaction
  ("HMR transactions cannot be nested") and made `/system update plugin …`
  fail. The installed updater is now used as-is; a connector still posts the
  trial card for an older updater, so no upgrade is required mid-update.
- **One path, one fallback.** Updates go through `pluginUpdater`; when it is
  unavailable the connector uses the supervisor restart, never a second
  in-process remove/install. The plugin-manager path remains only for a
  standalone runtime without a supervisor.
- The updater's bundled 0.2.0 files take effect at the next DSH start; the
  connector's card fallback covers 0.1.x until then.

## 0.21.0

- **One update path for every plugin.** Connector, Penpot and `/system update
  plugin …` / `/plugins update …` now all call the stable `pluginUpdater`:
  open the HMR trial, remove + install the target, and let the new connector
  adopt the trial when the target is the connector. The connector no longer
  runs its own remove/install pipeline.
- **The updater can post the card for non-connector targets.** It sends one
  Commit/Roll back card with the trial id; the connector receives the callbacks
  and commits or rolls back. Connector updates keep the reloaded connector's
  card, so no duplicate.
- The installed updater is versioned (`0.2.0`); `ensurePluginUpdater` upgrades
  the copy from the connector package before routing. The connector's old
  remove/install path remains only when the updater cannot be installed.

## 0.20.0

- **A stable plugin updater ships with the connector.** `dsh-plugin-updater` is a
  separate DSH bundle installed once into `$DSH_HOME/plugins/dsh-plugin-updater`.
  Connector updates now go through it: open an HMR trial, remove the connector,
  install the target, and let the reloaded connector adopt the trial. The
  updater is never the target, so the connector no longer performs its own
  replacement. VM test: updater installed and connector reloaded in ~2.4 s with
  the DSH pid unchanged, and the trial committed without a restart.
- **Live first, restart only when the platform says so.** If HMR refuses a
  change (`restart-required`), the updater automatically falls back to the
  supervisor's reset + restart and the update still lands.
- The connector remains the Telegram transport; the updater owns plugin
  orchestration. The web UI can update both independently.

## 0.19.3

- **The commit card waits for a healthy runtime.** The connector starts before
  the web surface is ready; the trial is now armed and the Commit/Roll back card
  is posted only after the web answers. Until then an early press is refused
  with a toast instead of committing a half-started state. The update notice
  says the card appears when healthy, not “a few minutes”.
- **Commit always reports back.** The card edit is bounded, and if Telegram
  cannot edit the trial message the outcome is sent as a new message; the card
  becomes “✅ committed — this state is the rollback point.”
- The trial card names the connector version and states that the web answers.

## 0.19.2

- **Rich-message card fallback.** While Telegram has HTML widgets disabled
  (the 2026-11-13 security shutdown), `/start` renders the same card app as a
  rich message with an inline keyboard: Home, Sessions → workspace → session,
  System, the web link, model choice, Forget and Restart, navigated by editing
  the same message in place. No flat text menu and no extra messages.
- Widgets stay preferred and return by themselves: the connector retries after
  ten minutes, and a successful send brings the widget cards back.

## 0.19.1

- **Telegram's widget shutdown is handled honestly.** On 2026-11-13 Telegram
  temporarily disabled HTML widgets after security reports; every `sendWidget`
  now returns `INPUT_MEDIA_WIDGET_NOT_ALLOWED`, even for `<b>hi</b>`. The
  connector recognizes that response, logs it once, and posts the text menu —
  without the misleading “your client needs widgets” line. It stops retrying
  for ten minutes, then probes again, so the card app returns by itself when
  Telegram restores widgets.
- No behaviour change on a Telegram server where widgets work.

## 0.19.0

- **The private chat is now a card app.** `/start` opens a Home card with the
  live counters and four jobs: Sessions, System, Web UI and More. Tapping one
  deletes the current card and sends the next, so the chat holds exactly one
  screen — the navigation model the Telegram commerce bots use.
- **Sessions browser.** Home → Sessions lists workspaces; a workspace lists its
  topics with live state and model; a session card shows the topic link, the
  runtime's model catalog as chips, and Forget with an inline confirmation.
  Applying a model persists it and reopens the refreshed card. Topic links open
  the group topic directly.
- **System card.** Version/DSH, uptime, polling, web/key/registry probes,
  supervisor and any pending setup update, with Restart behind an inline
  confirmation and its trial.
- **Web UI and links stay in the card.** The signed link is delivered to the
  widget and offered as Open/Copy; it is never written into the card HTML.
- The previous control center remains reachable as `/panel` during the
  transition (Update, Plugins and Components move into cards next); typed
  commands keep working. Text-entry flows (new workspace/session name, plugin
  spec) stay in chat because widgets have no keyboard.

## 0.18.2

- **A slow Telegram call can no longer hold the trial Commit.** The Commit
  handler awaited the callback toast and the card edit around the supervisor
  call; on a lossy link one of them can stall for the client's 60 s timeout, so
  the button looked hung while the trial ran out. Both are now fire-and-forget:
  the commit happens immediately, and a stalled edit costs only a stale card
  (pressing the button again retires it).

## 0.18.1

- **Commit no longer looks stuck after a plugin change.** A bundle change makes
  the plugin layer reload, so the bot is briefly away and the widget request that
  was in flight times out even though the operation landed. The control center
  now says `working…` / `retrying…`, retries a timed-out action once the bot is
  back, and treats a commit that finds no trial (because the first one already
  landed) as success.

## 0.18.0

- **The control center is now the only menu, and it updates in place.** `/start`
  replaces the previous control center instead of stacking cards, so an old
  widget can no longer keep showing old views or commands. The Spaces list is
  fetched when the tab opens, which keeps the fixed document under Telegram's
  4 KB compressed limit.
- **Plugins are managed in the widget.** Each bundle row turns it on or off
  through the plugin manager; when a live reload is applied the card shows the
  open trial with **Commit** and **Roll back** in place of a chat card.
- **The web link opens from the card.** The signed URL is delivered only to the
  widget, which then offers **Open** and **Copy** on a tap — it never enters the
  message HTML and no extra message is posted.
- **Stale help removed.** `/schedules` (a stub) is gone, `/start` describes the
  control center, and `/system components` no longer appears as a command.

## 0.17.0

- **The private chat is now a widget control center.** `/start`, `/menu` and
  `/panel` post one tabbed card — **Status** (live counters, uptime, the last
  agent error), **Spaces** (workspaces, session counts, tap to open the group)
  and **System** (web link, components, plugins, restart, update, help). Views
  redraw in place through `widget_query` answers, so a refresh or a tab switch
  posts no new message.
- **Safety is unchanged where it matters.** Restart confirms inside the card and
  then uses the supervisor trial; update, plugin management and help hand off to
  their existing confirmation cards, so no action bypasses a rollback window.
  Components can be enabled and disabled from the widget.
- The text menu card remains the fallback for a client or server without widget
  support, and every typed command still works.

## 0.16.0

- **A live control panel in the bot chat.** `/panel` posts an HTML widget
  (Bot API 10.4, November 2026): version, uptime, polling state, every workspace
  with its session and live counts, and the last agent error. While it is on
  screen the widget refreshes itself from the bot every 20 seconds — an answer,
  not a message edit — and each workspace row opens its group. Telegram
  currently allows widgets only in the private chat with the bot, which is where
  the control plane already lives; a client or server without widget support
  gets the text menu card instead.
- **`widget_query` updates.** The poll loop names `widget_query` in
  `allowed_updates` and answers within the 15-second window, at most 1024 bytes;
  an unauthorized viewer gets an error and no state.
- The control card gains a **Live panel** button; `/help` and the private
  command menu list `/panel`.

## 0.15.2

- **The Plugins-page configuration page now actually appears and saves.** The
  three editable fields (`botToken`, `allowedUserIds`, `adminUserId`) are
  `.volatile()`, so DSH projects the row's settings namespace and passes the
  `form` object to `plugins.row.config`; without that the Configure page opened
  with no form. The client bundle now declares the real
  `@deepseek-ai/dsh-client-ui-plugin-manager` inject, runs every React hook
  before the loading/unavailable returns, and uses the current
  `--dsw-alias-*` theme tokens.
- **Live parameters.** A saved bot token updates the running `TelegramClient`
  and starts polling if the connector was idle; allowed ids and the admin id
  are read from the volatile config on every check. The connector now loads
  with an empty token so the Configure page is reachable, and warns instead of
  returning early.
- Tests cover the volatile config shape, the live token path and a rendered
  ready snapshot.

## 0.15.1

- Release-check fix: the `0.15.0` tag was cut without its COMPATIBILITY row and
  was never published; this is the published release of the configuration page
  described below.

## 0.15.0

- **The connector has a configuration page.** On DSH `0.2.1-rc.5` or newer, the
  Plugins page shows **Configure** on the `dsh-telegram-connector` row: bot
  token, allowed user ids and admin user id, saved through the page's own form.
  No `.env` edit or restart is needed; the connector recomposes and starts.
- **Standalone is a first-class mode.** The setup is optional: the connector
  does not assume the setup supervisor or updater. The setup-specific commands
  report the missing sidecar instead of failing; workspaces, sessions, topics,
  plugins and model calls work on any DSH runtime.
- The browser half is plain JavaScript in the client-module format, copied to
  `lib/client.js` by the build; the host half is unchanged.

## 0.14.1

- **Component actions no longer restart the runtime.** The setup's
  `components enable/disable` starts or stops the stack only; the Penpot tools
  load (or disappear) on the next `dsh.service` start. The `/components` card
  and its help now say so.

## 0.14.0

- **`/menu` is the front door.** `/menu` (and `/start` in the bot chat) posts a
  control card with Status, Workspaces, Web link, Help, Update setup, Restart,
  Plugins and Components. The buttons run the same handlers as the typed
  commands; deployment buttons stay admin-only.
- **One command per action.** `/plugin` is now `/plugins` with subcommands
  (`/plugins add`, `info`, `remove`, `enable`, `disable`, `confirm`, `cancel`,
  `approve`); `/system components` is now `/components`; `/status` in the bot
  chat is `/system status`. The alias table (`/start`/`/?`/`/man`,
  `/plugin list|install|rm|del`, `/list`, `/workspace rm`) is gone.
- **`/man` removed.** `/help` and `<command> --help` remain; `/help <command>`
  shows the same detail.
- **`/dashboard` keeps its topic role** (claim an empty topic); the control card
  is `/menu`.
- The help registry, README, COMMANDS.md and the tests follow the new surface.

## 0.13.1

- **`/system status` probes the advertised address.** The setup binds the LAN
  address (for example `192.168.2.98`), so the old hardcoded
  `127.0.0.1:4310` check reported `answered unreachable` while the Web UI was
  serving. The probe now tries the URL the web app advertises and falls back to
  loopback only when there is no advertised URL.

## 0.13.0

- **npm distribution.** The package is published as
  `dsh-telegram-connector@<version>`; the registry tarball already contains
  `lib/`, so installs no longer run a build script. The release workflow
  publishes a tag with provenance, and `/system update connector` resolves npm
  versions. GitHub tags remain supported for source installs and as the setup's
  fallback.
- **Independent versioning.** The connector version is now plain semver
  (`0.13.0`), not `<dsh>-<product>`. The DSH release it was tested against is a
  row in `COMPATIBILITY.md`; a setup release no longer has to carry a matching
  connector tag, and a connector release no longer needs a setup release.
- **`/system update connector` now updates.** It resolves the newest tag in the
  connector repository (or `to <version>`), refuses a tag whose declared DSH
  range excludes the running runtime, and asks the supervisor to install that
  exact ref. Before, it only reinstalled the setup-pinned version.
- **`/system update penpot` and `/system update plugin <name>`.** Any
  GitHub-installed bundle can move to its newest compatible tag through the
  host plugin manager, wrapped in a rollback trial. A failed install puts the
  previous version back immediately.
- **The update path is testable without a runtime.** Release discovery,
  semver range checks and argument parsing live in `src/updates.ts` with unit
  tests; the supervisor accepts the exact ref in the `/update` request.
- Standalone use is documented in `docs/STANDALONE.md`: the same plugin runs
  without the supervisor or updater, and the commands that need them say so.
  The bundle patch now reads `ALLOWED_USER_IDS`, `DSH_ADMIN_USER_ID`,
  `DSH_PROVIDER` and `DSH_MODEL` from the environment, so a bare install needs
  no patch edit.

## 0.2.1-rc.5-0.12.11

Maintenance release; no connector change. Aligned with the setup fix that keeps
the Penpot access token across both .env files.

## 0.2.1-rc.5-0.12.10

Maintenance release; no connector change. Aligned with the setup that pins the
API-only Penpot plugin 0.2.0.

## 0.2.1-rc.5-0.12.9

Maintenance release; no connector change. Aligned with the setup fix that adds
the ufw LAN-to-bridge route for published container ports.

## 0.2.1-rc.5-0.12.8

Maintenance release; no connector change. Aligned with the setup fix for the
Penpot database URI (credentials moved out of the URL).

## 0.2.1-rc.5-0.12.7

Maintenance release; no connector change. Aligned with the setup fix for
ProtectHome and rootless Podman's runtime dir.

## 0.2.1-rc.5-0.12.6

Maintenance release; no connector change. Aligned with the setup fix for the
numeric UID in the unit and the DESIGN environment override.

## 0.2.1-rc.5-0.12.5

Maintenance release; no connector change. Aligned with the setup fix that
exposes /run/user/<uid> to the service for rootless Podman.

## 0.2.1-rc.5-0.12.4

Maintenance release; no connector change. Aligned with the setup fix that moves
rootless Podman's runtime dir to /run/dsh.

## 0.2.1-rc.5-0.12.3

Maintenance release; no connector change. Aligned with the setup fix that
installs `passt` (pasta) and enables lingering for rootless Podman.

## 0.2.1-rc.5-0.12.2

Maintenance release; no connector change. Aligned with the setup fix that moves
the `dsh` home to the data directory for rootless Podman.

## 0.2.1-rc.5-0.12.1

Maintenance release; no connector change. Aligned with the setup fix that adds
the ufw bridge rules Podman needs for the Penpot stack.

## 0.2.1-rc.5-0.12.0

### Changed

- **Controls are words only.** Buttons, dashboard cards, trial and update
  cards, status lines, process rows and speaker markers no longer use emoji.
  The first word carries the status (`committed`, `failed`, `queued`,
  `waiting`); a bare exception is prefixed `error:`. Process rows read
  `Read: path`, `Search: query`, `Skill: name`; task lists use `[x]` / `[ ]`.
- **Reactions are the documented exception.** Telegram only accepts emoji from
  its fixed set, so `/reactions` keeps 👀, ✍ and 🙉 (and `/reactions allowed`
  lists the valid set). No other surface uses them.
- The icon policy is in `docs/COMMANDS.md` and a test fails if a button label
  contains an emoji.

## 0.2.1-rc.5-0.11.1

### Fixed

- **The typed confirmation stays available for scripts.** `/workspace remove
  <name> confirm` and `/unbind confirm` execute without pressing the card;
  `/dangerous cleanup confirm` and `/plugin confirm` already did. The card is
  still the normal path.

## 0.2.1-rc.5-0.11.0

### Added

- **One confirmation card for consequential actions.** `/workspace remove`,
  `/unbind`, `/dangerous cleanup`, plugin add/remove/enable/disable and the
  dashboard **Restart** button now post a consequence summary with **Confirm**
  and **Cancel**. Every press answers with a toast and the card is edited to the
  result; the typed `confirm` forms remain as the scriptable fallback.
- **`/sync` reports progress.** It posts a live card (`checked 4/12`, `adopted 2`)
  and refuses a second sync in the same group.
- **`/model` lists the runtime's models.** Without a route it queries the
  runtime's model catalog, marks the current route and rejects a route outside
  it.
- **Admin markers.** `/help`, `/man` and the Telegram menu mark admin-only
  commands (`· admin`), with `/system status` called out as the open subcommand.
- **Release notes and a cross-version gate.** The setup-update card shows the DSH
  delta, recent commit subjects and the rollback contract; a target that crosses
  a DSH line or product major gets a separate **Cross anyway** confirmation.
- **Component Port sub-card.** It shows the current port, derived choices and a
  **Back** button instead of the fixed 8090/8091/8092 triplet.

### Fixed

- **`/archived` is reachable.** It was documented, listed in `/help` and never
  dispatched; the only working spelling was `/list archived`. Both now work and
  the menu lists `/archived`.
- **The setup-update card no longer denies `/system cancel`.** It says the
  command still stops an accepted job, which is what the code does.
- **Deleting topics is previewed.** `/workspace remove` (alias `/workspace rm`)
  and `/unbind` show how many topics and which ones go, then ask.
- **Canonical verbs.** `/workspace remove` is the documented form; `/plugin` with
  no subcommand lists bundles like `/plugins`.
- **Actionable refusals.** A command used in the wrong topic names itself and its
  home; the unauthorized reply names the fix.
- **Errors are sentences.** Updater failures no longer print raw JSON, and
  truncated reports say they were truncated.
- **Copy and icons.** `/system status` uses plain labels, `/schedules` is marked
  planned, and the button icon roles are documented.


## 0.2.1-rc.5-0.11.0

Maintenance release; no connector change. Aligned with the setup fix for the
Penpot compose service names (`penpot-backend`/`penpot-exporter`).

## 0.2.1-rc.5-0.10.6

Maintenance release; no connector change. Aligned with the setup fix for Podman
DNS (`aardvark-dns`) and `.env` ownership.

## 0.2.1-rc.5-0.10.5

Maintenance release; no connector change. Aligned with the setup fix that reports
the deployed git manifest instead of "none".

## 0.2.1-rc.5-0.10.4

Maintenance tag for the setup release; no connector code changed. The setup
pins this tag so the `apple-hig` skill fixes ship with a matching connector.

## 0.2.1-rc.5-0.10.3

### Changed

- **`/system update setup` now confirms before it does anything.** It posts a
  card with the current and target version and the number of running sessions;
  **Update now** starts the drain, **Cancel** closes it. A pending card expires
  cleanly if dsh restarts instead of looking like a completed update.
- The card drops Cancel as soon as nothing is draining, and the accepted state
  says the cancel button is gone.

## 0.2.1-rc.5-0.10.2

### Fixed

- **Take over no longer restarts dsh silently.** The button now asks for
  confirmation and says plainly that the restart interrupts every running
  session and tool call, not only the held one. Cancel is a separate button.
  The API does not expose a per-session disposer to the connector, so a global
  restart is still the only way to release a web UI handle.
- **An unusable publisher token names the reason.** The notice now includes
  Telegram's error (for example `401: Unauthorized`), says the bot is ignored
  until restart, and tells the user to check the token with @BotFather and
  replace it in `DSH_TELEGRAM_PUBLISHER_TOKENS`.
- **"Delivery could not be confirmed" explains itself.** The notice now says
  Telegram did not acknowledge before dsh stopped (usually a restart/update),
  that the message may or may not have arrived, and to check the chat before
  resending.
- **The update card loses its Cancel button before the hand-over.** When no
  session is draining, the card says so and drops the keyboard immediately
  instead of offering a cancel that cannot work; the accepted state says the
  cancel button is gone.

## 0.2.1-rc.5-0.10.1

Maintenance release; no connector change. Aligned with the setup 0.10.1
test-only fix.

## 0.2.1-rc.5-0.10.0

Maintenance release; no connector code change. Aligned with the setup that
removes Docker: the agent gets rootless Podman, Penpot runs on rootful Podman.

## 0.2.1-rc.5-0.9.5

### Added

- **Telegram prompts carry their channel.** The prompt the agent receives starts
  with `[via Telegram]`, so it can answer with chat steps instead of host
  commands. Web UI prompts stay unmarked; the marker is part of the session
  transcript, not of the Telegram message.

## 0.2.1-rc.5-0.9.4

### Fixed

- **A prompt sent while the setup update restarted is no longer discarded.**
  The first Telegram batch after an update was refused wholesale with "send it
  again". Plain prompts and attachments are now delivered (the session survived
  the restart); only commands are refused, because a queued `/system …` or trial
  confirmation refers to the state the update replaced.

## 0.2.1-rc.5-0.9.3

Maintenance release; no connector change. Aligned with the setup cleanup of
stale `/system update all` text and the penpot 0.1.2 pin.

## 0.2.1-rc.5-0.9.2

### Fixed

- **Dashboard Status and Sessions were the same message.** On the dashboard
  surface `/status` without a session fell through to the session list, so both
  buttons printed the workspace dashboard. `/status` now reports the workspace
  and runtime state (session count, model route, poller, timezone) and
  `/sessions` lists the sessions.

## 0.2.1-rc.5-0.9.1

### Changed

- **Commands renamed, no aliases:** `/system update setup` (was `update all`),
  `/system components` (was `manage`), `/dashboard` (was `/setsystem`),
  `/archived` (was `/list archived`). `/about` is removed; `/system status`
  prints the same state.
- **Dashboard card.** `/dashboard` posts inline buttons: in a group, New
  session, Sync, Status and Sessions; in the bot chat, Status, Web link, Update
  setup, Restart, Plugins and Components. Each button runs the typed command, so
  permissions are identical; the deployment buttons are admin-only.
- **`/unbind`, `/dashboard` and `/dangerous cleanup` require admin**, matching
  `/bind` and the rest of the deployment-wide commands.
- The "system topic" is called the dashboard throughout; help and docs use the
  new names.

## 0.2.1-rc.5-0.9.0

### Changed

- The bot's help and error text describes the systemd deployment: `update all`
  moves the setup checkout through the updater service (not an image through a
  sidecar), rollback does not move the checkout or the DSH install, and the
  firewall note no longer compares a published Docker port.
- A held session names the other process and says `sudo systemctl stop
  dsh.service`; the no-supervisor and updater-unreachable hints point at
  `journalctl -u dsh-updater.service` and `update.sh --tg-connector`.

## 0.2.1-rc.5-0.8.2

Maintenance release; no connector change. Aligned with the setup fix that makes
DSH_PUBLIC_URL an accepted installer answer.

## 0.2.1-rc.5-0.8.1

Maintenance release; no connector change. Aligned with the setup fix for the
native smoke workflow and the health probe's bind address.

## 0.2.1-rc.5-0.8.0

Maintenance release; no connector change. Aligned with the setup release that
removes the Docker deployment mode and adds a CPU/RAM share to the systemd unit.

## 0.2.1-rc.5-0.7.0

### Fixed

- **Inline buttons now require the admin account.** Trial Commit/Roll back,
  component Enable/Disable/Port, the update card's ✖ and Take over all change
  the deployment for every user, but the callback handler checked only the
  allowlist while the typed equivalents required `adminUserId`. Any allowlisted
  member could restart the runtime or commit a rollback window. The gate now
  matches `/system`: a non-admin press is answered with
  "only the admin can do that" and does nothing.
- **`/commands --help` shows its help again.** The `/commands` branch ran before
  the generic `--help` handler, so the flag was swallowed and the host catalog
  printed instead. The handler now runs first on every surface.

### Changed

- The accepted update card no longer says "cancelling is no longer possible": the
  card's button is gone, but `/system cancel` still stops the job, and the card
  now says so.
- `/workspaces` help says the startgroup link is printed only for a workspace
  that has no group yet.

## 0.2.1-rc.5-0.6.4

Aligned with the setup fix for `data/.runtime.json`, which the entrypoint wrote
without a pid (invalid JSON) after an editing slip.

### Fixed

- **A malformed instance marker degrades to "unknown", never to a crash or a
  phantom holder.** The pid is trusted only as a positive integer, so a marker
  from a broken build cannot make `/system status` claim another runtime holds
  the data directory, and cannot hide the real one. With the marker fixed, a
  held session again distinguishes "another client in this runtime" (take-over
  card) from "another process over this data directory" (stop it first).

## 0.2.1-rc.5-0.6.3

Maintenance release; no connector change. Aligned with the setup patch that
makes the doctor fixture read the real invoking uid (CI runners are uid 1001)
and adds a test that pins the ownership mismatch itself.

## 0.2.1-rc.5-0.6.2

Maintenance release; no connector change. Aligned with the setup patch that
removes the credential helper's YAML dependency (the setup CI has no global dsh)
and makes its new doctor test independent of the runner's Docker daemon.
Supersedes 0.2.1-rc.5-0.6.1, whose CI stayed red on the credential tests.

## 0.2.1-rc.5-0.6.1

Maintenance release; no connector change. Aligned with the setup tag whose new
doctor test assumed a host without Docker — the CI runner has one, so the setup
released a patch with the test made deterministic.

## 0.2.1-rc.5-0.6.0

Aligned with the setup release that adds `install.sh --doctor`, keeps the
deployed provider key on a repair run, and refuses to run two runtimes over one
data directory.

### Fixed

- **A held session now says who holds it.** The refusal named "a web UI tab" for
  every case, so a session the *bot itself* still held in another topic, or one
  held by a second runtime over the same data directory, was blamed on a tab the
  user did not have — and `/system restart now` could not fix either. The
  connector now distinguishes the three cases: another topic (send there, or
  `/forget` this binding), a live client in this runtime (a tab; restart
  clears it), and another dsh process (stop it first; `./install.sh --doctor`
  names it). The take-over card is only offered when a restart can deliver.
- **A refused prompt is not queued where it could never arrive.** When another
  topic owns the session, replaying the prompt after a restart would hand it to
  whichever topic resumed first. It is no longer journaled for that case.
- **A re-bound topic no longer keeps the previous session's handle.** `/sync`
  replacing a dead binding, or a session being forgotten and re-minted in the
  same topic, left a runtime that still owned the old session; the next prompt
  resumed it and failed with an ownership error that pointed at a phantom tab.

### Added

- **The runtime registry is repaired at boot.** The web UI lists the runtime's
  workspace registry, while Telegram lists the connector's bindings; after a
  crash or a storage reset those disagree, and the web UI shows no workspace
  even though Telegram reports it and its sessions. A bound workspace whose
  directory still exists is recreated, its sessions are re-attached, and the
  control chat gets one notice. `/sync` does the same repair on demand instead
  of answering "this composition exposes no workspace registry".
- **`/system status` shows both lists and who owns the data directory.**
  `registry: N workspace(s) in the runtime · M bound to Telegram` makes the
  disagreement visible before a prompt fails, and `data:` names a second live
  runtime over the same directory (the one case a restart cannot clear).

## 0.2.1-rc.5-0.5.1

Maintenance release; no connector change. Aligned with the setup tag whose CI is
green.

## 0.2.1-rc.5-0.5.0

Maintenance release; no connector change. Aligned with the setup release that
configures git and installs Docker when the design stack needs it.

## 0.2.1-rc.5-0.4.0

### Added

- **`/firewall` — see and fix the ufw hole from Telegram.** A native install's
  web UI is only as reachable as ufw allows, and the fix used to need SSH.
  `/firewall` lists the ports the deployment serves with their networks and
  marks each allowed or blocked; `/firewall allow <port>` (admin only) asks the
  updater to allow it. The updater accepts only a port the deployment already
  serves from its `.env` and runs the fixed `ufw allow from <network> to any
  port <port> proto tcp` — never a command from the chat.
- A finished setup update now appends the same advisory to its report, so the
  blocked state arrives without asking and without a `--status` command.
- Docker deployments get "nothing to do": a published port is DNATed before
  ufw's `INPUT` chain sees it, so a rule there changes nothing.
## 0.2.1-rc.5-0.3.0

Maintenance release; no connector change. Aligned with the setup release that
warns when ufw would block a native install's web UI.

## 0.2.1-rc.5-0.2.2

Maintenance release; no connector change. Aligned with the setup fix for the design
plugin on native hosts.

## 0.2.1-rc.5-0.2.1

Maintenance release; no connector change. Aligned with the setup fix for the
unattended install.

## 0.2.1-rc.5-0.2.0

Maintenance release; no connector change. Aligned with the setup release that asks
for publisher bot tokens and names the downloaded checkout.

## 0.2.1-rc.5-0.1.2

Maintenance release; no connector change. Aligned with the setup tag whose CI is
green.

## 0.2.1-rc.5-0.1.1

Maintenance release; no connector change. Aligned with the setup fix for the
root re-run of the one-file install.

## 0.2.1-rc.5-0.1.0

Maintenance release; no connector change. Aligned with the setup release that adds
the one-file (wget/curl) install.

## 0.2.1-rc.5-0.0.0

Alignment release against DSH `0.2.1-rc.5`. No connector code change; the product
line restarts at `0.0.0` for the new DSH part.

### Changed

- Rebuilt against `@deepseek-ai/dsh-agent`, `dsh-llm` and `dsh-session`
  `0.2.1-rc.5`. Their published `lib/` is byte-identical to rc.2, and
  `typecheck` plus 191 tests pass unchanged.
- Peer ranges left alone (`>=0.1.0-rc.6 <0.3.0-0`). rc.5 is inside them and the
  loader evaluates prereleases, so the runtime needs no exact-version exemption.
- One `COMPATIBILITY.md` row added; the previous one is now `previous`.

## 0.2.1-rc.2-0.8.0

### Added

- **The command menu.** Telegram's menu above the input box was empty; it is now
  published for the bot chat and for groups, from the same registry as `/help`,
  so it cannot drift from the manual. Two calls on boot, one per scope.
- **`/system takechat`**: make the current private chat the control chat.
  Notices, update reports and failure cards go there, and moving it is explicit.
- **`/bind` is documented** (`/help bind`) — it was a real command in no help.

### Fixed

- **The control chat no longer follows the last DM.** It is claimed by the first
  private chat and stays there; an allowed colleague writing to the bot could
  earlier redirect someone else's notices — and the content in them — by
  messaging once. Only the admin moves it, with `/system takechat`.
- **Attaching a group is administration.** `/bind` and `/workspace new|link|rm`
  now need the admin: they decide what every user in a group can reach. The
  first-run `?startgroup=` link still works before the bot chat is claimed, so a
  fresh install cannot lock itself out.
- **A host command of the same name works in a session topic.** `/bind`,
  `/cleanup` and `/archived` exist on both sides; the connector's reservation
  used to refuse them outright instead of letting the host command run.
- **`agent/error` is redacted** before it reaches a group: a provider error can
  quote the key it rejected.
- **A failed attachment is reported to the user**, not only to the agent in the
  prompt.
- **`/plugin del` works** — it resolved in help but had no dispatcher.
- **`/unarchive` points at a command that works**: it said `/rename` "inside it",
  where `/rename` is refused; it now gives the full form to run from the dashboard.
- **A hard cut never splits a surrogate pair**, so an emoji at the 4,096 boundary
  stays one character.

### Notes

- With no `DSH_ADMIN_USER_ID` and no claimed bot chat, any allowed user may
  administer — otherwise a hand-written config could not bind its first group.
  `/about` says which rule is in effect.
## 0.2.1-rc.2-0.7.4

Maintenance release; no connector change. Aligned with the setup fix for the
native smoke workflow.

## 0.2.1-rc.2-0.7.3

Maintenance release; no connector change. Aligned with the setup fix for the
native smoke workflow.

## 0.2.1-rc.2-0.7.2

Maintenance release; no connector change. Aligned with the setup fix for the
native prepare working directory.

## 0.2.1-rc.2-0.7.1

Maintenance release; no connector change. It exists because the setup repo ships
one aligned tag and 0.7.1 fixes that repository's native smoke workflow.

## 0.2.1-rc.2-0.7.0

### Added

- **One admin account.** `DSH_ADMIN_USER_ID` (connector config `adminUserId`)
  names the account that may run `/system update|restart|rollback|confirm|cancel|manage`
  and `/plugin add|remove|enable|disable`. Everyone in `ALLOWED_USER_IDS` keeps
  full use of the agent and every session. Every allowed user could update or
  roll back the deployment for everyone before this.
- **`/status` answers the two questions it could not.** `web: 127.0.0.1:<port>
  answered 200|401|unreachable`, `key: set (OPENCODE_GO_API_KEY)|missing (…)`,
  and the last agent error with its time. `/about` and `/system status` name the
  admin and say how it was decided.
- **The bindings warning reaches the chat.** A `bindings.json` that cannot be
  read is kept aside and announced once, with the recovery step, instead of
  leaving every group answering "not attached" for no visible reason.

### Fixed

- **`/system` and `/plugin` are guarded on both entry paths**, including the
  inline-button callbacks.

### Notes

- No lockout on upgrade: with no `DSH_ADMIN_USER_ID`, the owner of the bot chat
  is the admin. New installs always set it (the installer defaults it to the
  first allowed id).
- Native mode now runs a real install → update → uninstall in CI
  (`.github/workflows/native-smoke.yml`, on every tag and weekly), and the image
  is built on every release tag.

## 0.2.1-rc.2-0.6.0

### Fixed

- **A hung Bot API call no longer freezes a topic.** No `fetch` carried a
  deadline, so one stalled connection left the topic's flush chain unsettled and
  that topic stopped updating until the process restarted. Every call now has a
  timeout: 60 s by default (`requestTimeoutSeconds`), the long poll extends
  Telegram's own hold time, and downloads get their own
  (`downloadTimeoutSeconds`, 120 s).
- **A mirrored turn survives a restart.** The answer lived only in the sink; a
  restart inside the flush window lost it and the catch-up digest never saw it.
  Mirrored turns are journaled and completed like Telegram turns.
- **`/system rollback` no longer promises what the supervisor refuses.** While
  another operation was running the supervisor answered `200` and did nothing,
  so the connector retired the card and the rollback became unreachable. The
  route now answers `409` (or `202` when it accepts), `/status` reports `busy`,
  and the connector checks before posting.
- **`/system cancel` stops the job, not just the card.** It asks the updater to
  cancel the running `update.sh` (the sidecar also stops a job that exceeds
  `DSH_UPDATE_TIMEOUT_SECONDS`, 30 minutes by default).
- **The update gate allows the recovery commands.** It matched on a prefix, so
  `/system update all` slipped through while `/system restart` was blocked — the
  reverse of what a stuck drain needs. The rule is now an explicit list with its
  own tests.

- **A mirrored web answer arrives as its own message.** Releasing a session to
  the web UI left the topic's sink in place, so the answer was appended to the
  previous Telegram turn and edited into that message — which sits above the
  echo, changes silently, and looks like no answer at all. A mirrored prompt now
  resets the sink, and the answer is gated behind the echo so it cannot overtake
  it. Covered by an integration test that drives the real plugin.
- **A reply is never dropped silently.** A refused chunk used to disappear: no
  log, no retry, no notice. It is logged with Telegram's code, retried once as
  plain text, and reported in the topic if that also fails.
- **A permission error no longer silences a group.** A 400 "not enough rights"
  was classified as "bot is not a member", which marked the bot missing and
  blocked the chat for an hour; the main bot was never re-checked. Only real
  membership failures do that now.
- **Re-tapping the startgroup link no longer wipes a group.** Binding was not
  idempotent: a second tap deleted every topic in the group, disposed live
  agents mid-answer and dropped every binding. Re-linking the same workspace now
  just prints the dashboard, a group that hosts another workspace is refused
  instead of seized, and moving a workspace clears the old group's bindings
  without deleting its history.
- **A prompt refused after a take-over is queued, not lost.** When the refusal
  arrived as an `agent/error` (the agent already existed), the prompt was never
  journaled, so the Take over button delivered nothing. It is journaled now and
  the card is posted with the button.
- **`/sync` keeps a healthy topic.** Any probe error (429, 5xx, network) counted
  as "topic deleted" and unbound the topic, leaked the agent and created a
  duplicate. Only a definite "message thread not found" purges a binding now,
  the runtime is disposed before the binding goes, and the summary counts the
  ones it could not probe.
- **`/unarchive <id>` reuses the session's topic** instead of binding one session
  to two topics (the mirror kept posting to the archived one).
- **A stuck `/system update all` drain can be cleared.** The update gate blocked
  every message including `/system restart`; `/system cancel` and the recovery
  commands now pass, and `/system cancel` is a text command, not just a button.
- **A corrupt or older `bindings.json` is kept, not overwritten.** It used to be
  replaced by an empty document and then overwritten on the next save — every
  binding gone, silently. It is now set aside as `bindings.json.corrupt-<ts>`
  with a log line.
- **Long formatted replies stay formatted.** A chunk that fits 3,800 markdown
  characters can exceed Telegram's 4,096 once converted to HTML (`/man` did), and
  the whole chunk fell back to plain text. Splitting now checks the converted
  length; `SAFE_LENGTH` is 3,400.

### Added

- **`/web`** prints a signed link into the web UI for the same sessions, with
  what handing a session over means. It is only available in the bot chat, so
  the link never lands in a group. `/about` and `/system status` now name the web
  root (without the token) and the declared peer range.
- `<command> --help` works in session topics too, as `/help` promised.

### Tests

- `tests/binding.integration.test.ts`: re-linking a group changes nothing, a
  group hosting another workspace is refused, moving a workspace clears the old
  bindings, `/unarchive` reuses its topic, `/sync` keeps a topic on a 5xx.
- The harness can refuse a Bot API call (`failSend`), and `waitFor` awaits async
  predicates.

## 0.2.1-rc.2-0.4.11

- Diagnostics for the mirror: the user echo reaches Telegram but the answer does
  not, and the decision points are silent. `mirror:` logs whether the topic was
  claimed, and `flush:` logs every flush that actually sends. Temporary; remove
  once the cause is known.

## 0.2.1-rc.2-0.4.10

- A refused Telegram prompt is no longer lost. It is journaled and the reply
  offers **Take over**: the supervisor restarts the runtime, every write handle is
  released, and the boot replay delivers the queued text without a retype.
- The journal replay drops prompts older than an hour, so a take-over that was
  never taken does not resurface days later.

## 0.2.1-rc.2-0.4.9

- One delivery path for a topic. A mirrored web turn now feeds the same sink as
  a Telegram turn — buffer, flush, edits, splitting, rich/HTML fallback — instead
  of a second plain-text pipeline through the outbox. Net -219 lines.
- What differs is declared on the sink, not duplicated in code: the mirror echoes
  the prompt (Telegram never saw it) and shows no process card (the web UI
  already does).
- A session taken over by another client drops its stale agent, so the next
  Telegram prompt resumes instead of reusing a handle that owns nothing.
- `MirrorQueue` and the mirror process-card machinery are gone.

## 0.2.1-rc.2-0.4.8

- A failed Telegram prompt no longer silences the topic. The attempt created a
  runtime entry before the runtime refused it, and "this topic has a runtime"
  was enough to drop every web turn mirror. A topic is now claimed only by a
  runtime that actually holds an agent and has not been taken over.
- The leftover entry from a failed attempt is dropped, so it cannot claim the
  topic later either.

## 0.2.1-rc.2-0.4.7

- A session held by another client now says so from both paths. The refusal came
  from `resume` (the session exists on disk), which was outside the friendly
  mapping, so the raw runtime error leaked to the chat.
- The advice is the one that works: the write handle is a kernel lock with no
  expiry, and a closed tab does not always release it, so `/system restart now`
  clears every handle. "Close the tab" was wrong when there was no tab.

## 0.2.1-rc.2-0.4.6

- A session taken over by a web UI tab is mirrored into its topic again. The
  connector used to keep streaming into an agent handle it no longer owned, so
  the topic went silent while Telegram prompts failed with the ownership error
  under a misleading "Process interrupted" card.
- The takeover is detected from a prompt the connector did not send, and the
  session is marked foreign until a Telegram prompt lands again.
- The refusal now says what happened ("this session is open in a web UI tab,
  so prompts from Telegram are refused until it closes") instead of looking
  like a crash.

## 0.2.1-rc.2-0.4.5

Maintenance release for the setup fix that reaches Penpot over the shared
network and no longer fails a component change on an unreachable probe. No
connector behavior change.

## 0.2.1-rc.2-0.4.4

Maintenance release for the setup fix that stops a port change from starting a
stopped component. No connector behavior change.

## 0.2.1-rc.2-0.4.3

Maintenance release for the setup change that installs the Penpot plugin when
the design component is enabled. No connector behavior change.

## 0.2.1-rc.2-0.4.2

Maintenance release for the setup change that replaces the design MCP bridge
with the in-repo `penpot` CLI. No connector behavior change.

## 0.2.1-rc.2-0.4.1

Maintenance release for the setup's local-build fix of the design stack. No
connector behavior change.

## 0.2.1-rc.2-0.4.0

- `/system manage` lists the optional components the setup registers and posts a
  card with Enable / Disable and Port buttons. The text form
  `/system manage <component> <enable|disable|port> [<port>]` does the same
  without a tap. The updater applies the change, restarts the runtime and
  reports; the connector never touches Docker.

## 0.2.1-rc.2-0.3.1

- Process cards no longer wait for a rate-limited main bot. A summary falls back
  to the outbox, live-card creation is skipped instead of blocking the turn, and
  a stale card is left for the next start rather than delaying shutdown or
  startup for the 429 block to expire.

## 0.2.1-rc.2-0.3.0

- `processMode: live` is the new default. One process card is created on the
  first tool/command/skill row, edited during the turn, and finalised as a
  collapsed `<details>` summary. `summary` still sends only the collapsed
  summary after the turn; `off` hides process rows. Web-UI sessions follow the
  same mode.
- Live process-card refs are persisted in bindings, closed with a warning after
  a restart or graceful stop, and expired after 30 minutes of inactivity.
- Slash commands are detected only at the first non-whitespace character;
  slashes later in a prompt are literal. `/commands@bot` is accepted and a
  command addressed to another known bot is ignored. `//text` is a leading-only
  escape.
- `/run <command> [args]` executes a host command even when a connector name
  wins; `/skill <name> [args]` loads a user-invocable skill even when a host
  command owns the name.
- Media sent with a skill is attached to that turn, including reply references.
  Media sent with a command is staged for the next prompt instead of being
  dropped; unknown slash commands stage it too. Albums are debounced as one
  gesture.
- Failed command output and thrown command errors are redacted before posting;
  successful command output is unchanged. Command output still stays out of the
  model history, and replying to the result pulls it back in.
- `/commands` and `/skills` documentation now covers the collision escapes,
  leading-only slash rule and media behaviour.

## 0.2.1-rc.2-0.2.1

Maintenance release: ships with the setup's supervisor-test fix. No connector
behavior change.

## 0.2.1-rc.2-0.2.0

Maintenance release aligned with the setup's two-mode installer. No connector
behavior change: the same code runs under the container and under the new native
systemd deployment.

## 0.2.1-rc.2-0.1.19

- Tool calls, host commands and skill loads become short safe process rows.
  Telegram sessions append one collapsed `<details>` summary per turn
  (`processMode: summary`); web-UI-driven sessions get a live process card.
  Raw tool output is never mirrored; command/path/query previews are redacted and
  truncated, and credentials are masked.
- Session topics now bridge host commands dynamically with
  `ctx.commands.list()` / `ctx.commands.execute()`; no allowlist means a command
  from a newly installed plugin works without a connector release. The command
  result is posted without creating a model message.
- `/commands` lists host commands, `/skills` lists user-invocable skills, and
  `/<name>` loads a skill through the `dsh-tool-skill` gesture. Both lists are
  read live from the session, so new skills also work without a connector
  release.
- Connector commands keep precedence over host commands on a name collision.

## 0.2.1-rc.2-0.1.18

- Fix the `telegram-rich-text` skill never loading: the registration omitted the
  `source` field that the skills registry requires, so loading it failed with
  `source must be a string`.
- Send a Markdown table as a fenced monospaced block, or as bullets when it is
  too wide, instead of leaving the GFM table to the client. Clients that do not
  render tables showed the raw pipe syntax; a code block and a list work
  everywhere.

## 0.2.1-rc.2-0.1.17

- Forwarded messages are now processed as their own context turn with a
  `Forwarded from …` block. Forwarded rich messages are read from
  `rich_message.blocks`; forwarded media is re-downloaded and attached.
- A reply to a forwarded message adds `(forwarded from …)` to the reference
  block, so the model can tell that the quoted message was not written by the
  current user.
- The poll filter now admits forwarded and rich messages that carry no `text`.

## 0.2.1-rc.2-0.1.16

- Reply references now read `rich_message.blocks` as well as `text`/`caption`/
  `quote`. A reply to a message the connector sent as a rich message (for
  example the anchor test message) used to look like a plain prompt because
  Telegram puts the content in `rich_message`, not `text`.
- The rich-block extractor flattens headings, paragraphs, tables and nested
  inline text, skips layout metadata, and still truncates the quote to ~800
  characters.

## 0.2.1-rc.2-0.1.15

- Replying to an earlier message now adds it to the prompt as quoted reference
  context. Same-chat replies use `reply_to_message`; cross-chat/topic replies use
  `external_reply`.
- Referenced media is re-downloaded on every use (no cache), attached as
  `ImageBlock`/`FileBlock`, and deduped against staged or newly sent media by
  `file_id`.
- Download failures are written into the prompt, including the likely fixes
  (re-upload, send as a file, grant the bot access to the source chat).
- A text reply is a normal acknowledgment turn; a media reply is an immediate
  prompt with the new media as the task and the referenced media as context.
- Commands never attach referenced media.

## 0.2.1-rc.2-0.1.14

- Photos, image documents, videos, video notes, audio, voice notes and
  animations are downloaded through the Bot API and attached with DSH's
  attachment service: images become `ImageBlock`s, everything else becomes a
  `FileBlock` with a read-only path the agent can inspect.
- Captionless media is staged instead of starting a turn per file. Staged items
  get the **🙉** reaction, and the next caption or text prompt downloads and
  attaches the whole batch. The reaction is removed when the batch is used or
  after 15 minutes.
- Albums are debounced by `media_group_id`, so a multi-photo upload is one
  prompt, not one prompt per photo.
- `/reactions staged <emoji>` and `stagedReaction` configure the marker; the
  default is 🙉.

## 0.2.1-rc.2-0.1.13

- Every Telegram session gets a `telegram-surface` system-prompt section that
  tells the model the user is reading in Telegram and that replies are sent as
  rich messages. It asks for headings, lists, narrow tables, fenced code,
  details, math and `<tg-time>`, and warns against MarkdownV2 escaping and
  wrapping the whole answer in a code fence.
- The full formatting cheat sheet ships as `skills/telegram-rich-text/SKILL.md`
  and is registered as the `telegram-rich-text` runtime skill, so it is loadable
  on demand instead of inflating every prompt.
- The prompt section is installed on both newly created and resumed Telegram
  agents, including sessions adopted from the web UI.

## 0.2.1-rc.2-0.1.12

- Agent replies are sent as Telegram rich messages (Bot API 10.1+), so Markdown
  tables, headings and lists render natively instead of arriving as raw source.
  A rich message rejected by the API falls back to the HTML subset (a table
  becomes a monospaced block or a key/value list) and finally to plain text.
- Message splitting is table-aware: a table split across messages repeats its
  header and separator, so every chunk still renders as a table.
- The main bot sets a **read** reaction on an authorized prompt and a
  **streaming** reaction on each reply part that may still be edited; the
  streaming reaction is removed after the final flush, on agent error, and on
  shutdown. Both emoji are configurable online with `/reactions` and persisted
  in the bindings. Telegram's fixed reaction set is validated (`✓`, `✅` and
  `⏳` are not allowed; defaults are 👀 and ✍).
- A rejected HTML payload now falls back to rendered plain text instead of
  resending the Markdown source.

## 0.2.1-rc.2-0.1.11

- A failed topic operation no longer latches topic management off for the rest
  of the process. A transient 400/403 used to block `/new`, `/sync` and
  `/unarchive` even after the permission or topic was fixed.
- `/new` now reports Telegram's actual error instead of only guessing that
  `can_manage_topics` is missing.

## 0.2.1-rc.2-0.1.10

Maintenance release aligned with the setup fix for the web UI bind address. No
connector behavior change.

## 0.2.1-rc.2-0.1.9

- Mirror web-UI prompts and answers in log order; the answer used to read the
  event envelope instead of `event.data.message` and was never posted.
- Do not mirror harness-injected `user/message` context (time readings, runtime
  context, skill catalogs) as if the user had typed it.
- Match the claimed topic by group and thread, not thread id alone.

## 0.2.1-rc.2-0.1.8

Maintenance target for the web-UI drain/cancel test. No behavior change.

## 0.2.1-rc.2-0.1.7

- Boot fallback waits for a terminal update state instead of reading `applying`.
- Updater marks `reporting`/`reported`; the connector reports only if the updater
  could not, and closes the update card with the final result.

## 0.2.1-rc.2-0.1.6

- Fix the updater’s Telegram report (`fetch` option shadowed global `fetch`).
- If the updater cannot report, the booting connector sends the persisted result after 5s.
- Updater result files are written atomically.
- `/about` continues to show updater status.

## 0.2.1-rc.2-0.1.5

- `/about` reports updater status (`ready`, `unreachable`, `disabled`, or `apply unavailable`) and the checkout tag.

## 0.2.1-rc.2-0.1.4

Maintenance release for the self-reloading updater. No connector behavior change.

## 0.2.1-rc.2-0.1.3

- Editable setup-update card: target, live drain blockers, and a Cancel button.
- Cancel is removed once the updater accepts; callbacks after that are refused.
- `/about`, `/help`, `/man` and `/system status` stay available while draining.
- Updater sends a “dsh is down” notice and strips ANSI from report logs.
- `/about` no longer prints the old peer-range line.

## 0.2.1-rc.2-0.1.2

Maintenance target for the next setup-updater validation. No connector behavior
change.

## 0.2.1-rc.2-0.1.1

Maintenance release used as the first live target for the setup updater. No
connector behavior change.

## 0.2.1-rc.2-0.1.0

First DSH-aligned release with the updater sidecar. The DSH part matches the
tested runtime; the product part (`0.1.0`) is our compatible feature line.
Same-major updates may jump; crossing a major or DSH line requires the explicit
flag in the setup updater.

- Telegram sessions mount a DSH **agent preset** (default or `agentPreset`) on
  create and the header's recorded preset on resume.
- `/system` namespace: `status`, `restart [now]`, `update connector [now]`,
  `update all`, `confirm`, `rollback`; old commands removed.
- `/system update connector now` reinstalls without a trial.
- `/system update all` drains all agents (web UI included), blocks new prompts,
  calls the updater sidecar, and rejects the queued downtime batch with
  “update finished — send it again”.
- `/system status` lists sessions blocking a drain.

## 0.1.0-rc.1

First release candidate for 0.1.0.

First public shape of the connector.

- Groups map to workspaces, forum topics to sessions, the private chat to the
  control plane.
- Streaming replies, Markdown subset → Telegram HTML, fence-aware splitting.
- `/sync` adoption with per-session probing and history replay, paced to
  Telegram's per-chat limits and announced in the system chat while waiting.
- Durable bindings; sessions are resumed, never re-minted on restart.
- Plugin surface: list, info, add/remove with inspect + confirmation,
  enable/disable, build-script approval.
- Supervised restarts: `/restart` (trial), `/restart now`, `/confirm`,
  `/rollback`, live trials for HMR changes, automatic rollback on crash, boot
  failure, deadline or container restart.
- Self-update through the supervisor (`/update`).
- `/help`, `/man`, `<command> --help`, `/about`, `/timezone`.
- Per-group outbox: persisted FIFO with control priority, exactly-once delivery
  (ambiguous outcomes are quarantined, never duplicated), queue status line, a
  weekly saturation digest, and an owner notice when a message is lost so it is
  never silent.
- Logical bridge: durable out/in journals for turns and prompts, with a
  crash catch-up digest and prompt re-injection; the format is the boundary for
  a future standalone bridge process.
- Optional publisher bots (`DSH_TELEGRAM_PUBLISHER_TOKENS`): send-only, per-bot
  rate limits, proactive switching, membership checks and missing-member reports.
