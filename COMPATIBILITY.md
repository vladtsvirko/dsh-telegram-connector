# Compatibility

The connector is a Cordis plugin: it imports the harness's service types and
must run inside a matching DSH runtime. This page is the matrix we maintain with
every release.

| Connector | DSH | Status | Notes |
|---|---|---|---|
| 0.30.0 | `0.3.0-rc.2` | needs UAT | DSH 0.3 session features: read/unread state and markers, Archive all, auto-resume notices, Telegram session panel; `/web` issues one-use remote-connection invitations and `/pairing` approves browser pairing; Git-source bundles direct to the Plugins page |
| 0.29.0 | `0.3.0-rc.1` | needs UAT | `/start` tries the HTML widget Home first and falls back to rich cards; only `/start` is advertised, with retired aliases redirecting; widget Home navigation opens rich detail screens |
| 0.28.0 | `0.3.0-rc.1` | needs UAT | HIG-informed private-chat Home: status-first summary, one-row menu with familiar icons and short summaries, clearer Workspaces label, safer System action order; dormant widget tiles gain icons and a press state |
| 0.27.0 | `0.3.0-rc.1` | needs UAT | packages Telegram's official LLM prompt for HTML widgets as the `telegram-widgets` runtime skill; both packaged skills register together |
| 0.26.1 | `0.3.0-rc.1` | needs UAT | `/sync` deletes topics for archived sessions, discovers sessions missing from the workspace index by cwd, and reports failed topic creation instead of stopping silently |
| 0.26.0 | `0.3.0-rc.1` | needs UAT | DSH 0.3 line: peers widened to `<0.4.0-0`; no code change; typecheck, 316 tests and build pass; VM mount on 0.3.0 |
| 0.25.1 | `0.2.2-rc.5` | needs UAT | durable model selection: `/model` records through the agent model API, an idle choice is applied when the agent starts, and a Web UI selection is adopted; dev dependencies on 0.2.2 |
| 0.25.0 | `0.2.1-rc.5` | needs UAT | uploads `present` deliverables as Telegram documents into the bound topic, workspace dashboard or control chat; 50 MB limit, workspace containment, per-turn dedupe |
| 0.24.1 | `0.2.1-rc.5` | needs UAT | adopts runtime workspaces that have no Telegram binding, so `/workspaces` and `/bind` see workspaces created in the Web UI; `/workspaces` refreshes on demand |
| 0.24.0 | `0.2.1-rc.5` | needs UAT | several workspaces per group with `[Workspace]` topic prefixes; `/sync` across every connected workspace, archived sessions skipped; `/new`/`/unbind`/`/unarchive` scoped per workspace; durable topic-name inventory |
| 0.23.1 | `0.2.1-rc.5` | needs UAT | SDK path prompt accepts absolute paths (0.23.0 cancelled any leading slash); otherwise the 0.23.0 toolchain card |
| 0.23.0 | `0.2.1-rc.5` | needs UAT | Mobile toolchains from System: status, install/remove of iOS and Android, SDK path prompt, Apple login instructions, logout; privileged actions go through the setup 0.18+ updater `/devtools` endpoint; no credentials in Telegram |
| 0.22.0 | `0.2.1-rc.5` | needs UAT | rich-first control app: Plugins, Updates, Components, System, Settings, Help, Web, Sessions/Workspaces management; text-entry actions use chat prompts; `/panel` remains legacy |
| 0.21.2 | `0.2.1-rc.5` | needs UAT | target-aware restart fallback (no plugin spec as connector ref); failed manager ops abort; updater 0.2.1 boot upgrade; non-connector updates refused on the older updater |
| 0.21.1 | `0.2.1-rc.5` | needs UAT | updater-only update path; no in-command updater upgrade (fixes `HMR transactions cannot be nested`); supervisor restart fallback; 0.1.x updater card fallback |
| 0.21.0 | `0.2.1-rc.5` | needs UAT | every plugin update routes through `pluginUpdater`; non-connector targets get one updater card, connector targets keep the reloaded connector's card; updater 0.2.0 upgrades itself from the connector package |
| 0.20.0 | `0.2.1-rc.5` | needs UAT | separate `dsh-plugin-updater` bundle installed once; connector updates remove/install through it with an HMR trial; automatic supervisor restart only on `restart-required`/failure |
| 0.19.3 | `0.2.1-rc.5` | needs UAT | trial card only after the web answers; early Commit refused; commit feedback falls back to a message |
| 0.19.2 | `0.2.1-rc.5` | needs UAT | rich-message card fallback (Home/Sessions/System, model, Forget, Restart) while Telegram has widgets disabled; widgets return automatically with a ten-minute probe |
| 0.19.1 | `0.2.1-rc.5` | needs UAT | `INPUT_MEDIA_WIDGET_NOT_ALLOWED` from Telegram's 2026-11-13 widget shutdown falls back to the text menu quietly, with a ten-minute probe interval |
| 0.19.0 | `0.2.1-rc.5` | needs UAT | private-chat card app: Home ↔ Sessions/workspace/session/System cards replace in place; model chips, topic links, inline Forget/Restart; legacy `/panel` during the update/plugins transition |
| 0.18.2 | `0.2.1-rc.5` | needs UAT | trial Commit is not gated by the callback toast or card edit; a stalled Telegram call cannot delay the supervisor commit |
| 0.18.1 | `0.2.1-rc.5` | needs UAT | commit/switch actions survive the plugin-layer reload: retry on timeout, visible working state, an already-ended trial is success |
| 0.18.0 | `0.2.1-rc.5` | needs UAT | control center updates in place: plugin switches with Commit / Roll back, web link Open/Copy, previous card replaced; `/schedules` stub removed |
| 0.17.0 | `0.2.1-rc.5` | needs UAT | `/start` opens a tabbed control-center widget (Status/Spaces/System); components toggle in-widget, destructive actions keep their chat confirmations and trials |
| 0.16.0 | `0.2.1-rc.5` | needs UAT | `/panel`: a live control-panel widget (Bot API 10.4) with background refresh through `widget_query`; widgets are private-chat only in production, and the text card is the fallback |
| 0.15.2 | `0.2.1-rc.5` | needs UAT | config page fixed: volatile fields expose the form, correct client inject, hooks run before loading returns, DSH theme tokens; saving a token starts polling without a reload |
| 0.15.1 | `0.2.1-rc.5` | previous | config page attempt; the form stayed hidden because the fields were not volatile and the client inject named a package that does not exist |
| 0.14.1 | `0.2.1-rc.5` | needs UAT | component actions no longer restart the runtime; the tools load on the next start |
| 0.14.0 | `0.2.1-rc.5` | needs UAT | one command surface: `/menu` card, `/plugins` subcommands, `/components`; aliases and `/man` removed |
| 0.13.1 | `0.2.1-rc.5` | needs UAT | `/system status` probes the advertised web address, so a LAN-only bind no longer reports loopback as unreachable |
| 0.13.0 | `0.2.1-rc.5` | needs UAT | independent semver; `/system update connector` resolves and installs the newest compatible connector tag; `/system update penpot` and `/system update plugin <name>` update bundles through the plugin manager; standalone mode documented |
| 0.2.1-rc.5-0.12.11 | `0.2.1-rc.5` | tested | maintenance: setup keeps the Penpot token in both env files |
| 0.2.1-rc.5-0.12.10 | `0.2.1-rc.5` | previous | maintenance: setup pins API-only penpot plugin 0.2.0 |
| 0.2.1-rc.5-0.12.9 | `0.2.1-rc.5` | previous | maintenance: setup ufw LAN-to-bridge route |
| 0.2.1-rc.5-0.12.8 | `0.2.1-rc.5` | previous | maintenance: setup Penpot URI fix |
| 0.2.1-rc.5-0.12.7 | `0.2.1-rc.5` | previous | maintenance: setup ProtectHome runtime path |
| 0.2.1-rc.5-0.12.6 | `0.2.1-rc.5` | previous | maintenance: setup UID/DESIGN-env fixes |
| 0.2.1-rc.5-0.12.5 | `0.2.1-rc.5` | previous | maintenance: setup /run/user BindPaths for rootless Podman |
| 0.2.1-rc.5-0.12.4 | `0.2.1-rc.5` | previous | maintenance: setup /run/dsh runtime dir for rootless Podman |
| 0.2.1-rc.5-0.12.3 | `0.2.1-rc.5` | previous | maintenance: setup passt/linger fix for rootless Podman |
| 0.2.1-rc.5-0.12.2 | `0.2.1-rc.5` | previous | maintenance: setup dsh-home fix for rootless Podman |
| 0.2.1-rc.5-0.12.1 | `0.2.1-rc.5` | previous | maintenance: setup ufw/Podman bridge rules |
| 0.2.1-rc.5-0.12.0 | `0.2.1-rc.5` | previous | words-only controls: no emoji on buttons, status lines, process rows or speaker markers; reactions remain the platform-limited exception |
| 0.2.1-rc.5-0.11.1 | `0.2.1-rc.5` | previous | typed `confirm` fallback for `/workspace remove` and `/unbind`, so scripts do not need the card |
| 0.2.1-rc.5-0.11.0 | `0.2.1-rc.5` | previous | confirmation cards with feedback, live `/sync` progress, runtime model list, admin markers, release notes on the update card, `/archived` fix |
| 0.2.1-rc.5-0.10.7 | `0.2.1-rc.5` | previous | maintenance: setup Penpot service-name fix |
| 0.2.1-rc.5-0.10.6 | `0.2.1-rc.5` | previous | maintenance: setup Podman DNS/.env-permission fixes |
| 0.2.1-rc.5-0.10.5 | `0.2.1-rc.5` | previous | maintenance: setup git-manifest reporting fix |
| 0.2.1-rc.5-0.10.4 | `0.2.1-rc.5` | previous | maintenance: no connector code change; aligned with the setup release that fixes the `apple-hig` skill and its release notes |
| 0.2.1-rc.5-0.10.3 | `0.2.1-rc.5` | previous | update confirmation card (target + running sessions), pending card expires after a restart |
| 0.2.1-rc.5-0.10.2 | `0.2.1-rc.5` | previous | take-over confirmation, actionable publisher error, explained unconfirmed delivery, update card lifecycle |
| 0.2.1-rc.5-0.10.1 | `0.2.1-rc.5` | previous | maintenance: test-only setup fix |
| 0.2.1-rc.5-0.10.0 | `0.2.1-rc.5` | previous | maintenance: aligned with the setup that removes Docker and runs Penpot on Podman |
| 0.2.1-rc.5-0.9.5 | `0.2.1-rc.5` | previous | Telegram prompts carry a `[via Telegram]` marker so the model can adapt its answer |
| 0.2.1-rc.5-0.9.4 | `0.2.1-rc.5` | previous | first batch after an update delivers plain prompts and refuses only commands |
| 0.2.1-rc.5-0.9.3 | `0.2.1-rc.5` | previous | maintenance: same connector code, aligned with the setup 0.9.3 cleanup |
| 0.2.1-rc.5-0.9.2 | `0.2.1-rc.5` | previous | dashboard Status is a runtime summary; Sessions lists sessions (they were identical) |
| 0.2.1-rc.5-0.9.1 | `0.2.1-rc.5` | previous | command renames (`update setup`, `components`, `dashboard`, `archived`), dashboard button card, admin-gated unbind/dashboard/cleanup |
| 0.2.1-rc.5-0.9.0 | `0.2.1-rc.5` | previous | help and error text no longer describe a Docker deployment; updater and held-session advice point at the systemd service |
| 0.2.1-rc.5-0.8.2 | `0.2.1-rc.5` | previous | maintenance: same connector code, aligned with the setup 0.8.2 installer fix |
| 0.2.1-rc.5-0.8.1 | `0.2.1-rc.5` | previous | maintenance: same connector code, aligned with the setup 0.8.1 CI/healthcheck fix |
| 0.2.1-rc.5-0.8.0 | `0.2.1-rc.5` | previous | maintenance: same connector code, aligned with the setup release that drops the Docker deployment mode and adds systemd resource limits |
| 0.2.1-rc.5-0.7.0 | `0.2.1-rc.5` | previous | inline buttons now require the admin account; `/commands --help`; aligned with the setup's multi-account git installer (connector code unchanged since 0.6.5) |
| 0.2.1-rc.5-0.6.4 | `0.2.1-rc.5` | tested | defensive instance-marker parsing; aligned with the setup marker fix |
| 0.2.1-rc.5-0.6.3 | `0.2.1-rc.5` | previous | maintenance: same connector code, aligned with the setup fixture fix |
| 0.2.1-rc.5-0.6.2 | `0.2.1-rc.5` | previous | maintenance: same connector code, aligned with the setup CI fix |
| 0.2.1-rc.5-0.6.1 | `0.2.1-rc.5` | previous | superseded: the setup tag had a red CI (fixture Docker + YAML dependency) |
| 0.2.1-rc.5-0.6.0 | `0.2.1-rc.5` | previous | held-session diagnosis (topic / client / second runtime), runtime registry repair at boot and in `/sync`, `/system status` registry + data-directory lines |
| 0.2.1-rc.5-0.5.1 | `0.2.1-rc.5` | previous | maintenance: same connector code, aligned with the setup release |
| 0.2.1-rc.5-0.5.0 | `0.2.1-rc.5` | previous | maintenance: same connector code, aligned with the installer release |
| 0.2.1-rc.5-0.4.0 | `0.2.1-rc.5` | previous | `/firewall` and `/firewall allow <port>`; the update report carries the advisory |
| 0.2.1-rc.5-0.3.0 | `0.2.1-rc.5` | previous | maintenance: same connector code, aligned with the setup release that warns about ufw on native hosts |
| 0.2.1-rc.5-0.2.2 | `0.2.1-rc.5` | previous | maintenance: same connector code, aligned with the setup fix |
| 0.2.1-rc.5-0.2.1 | `0.2.1-rc.5` | previous | maintenance: same connector code, aligned with the setup fix |
| 0.2.1-rc.5-0.2.0 | `0.2.1-rc.5` | previous | maintenance: same connector code, aligned with the installer release |
| 0.2.1-rc.5-0.1.2 | `0.2.1-rc.5` | previous | maintenance: same connector code, aligned with the setup release |
| 0.2.1-rc.5-0.1.1 | `0.2.1-rc.5` | previous | maintenance: same connector code, aligned with the installer fix |
| 0.2.1-rc.5-0.1.0 | `0.2.1-rc.5` | previous | maintenance: same connector code, aligned with the one-file install |
| 0.2.1-rc.5-0.0.0 | `0.2.1-rc.5` | previous | alignment release: same connector code as 0.8.0, rebuilt against rc.5 |
| 0.2.1-rc.2-0.8.0 | `0.2.1-rc.2` | previous | command menu, pinned control chat, admin-guarded binding, redacted errors, attachment notices |
| 0.2.1-rc.2-0.7.4 | `0.2.1-rc.2` | previous | maintenance: same connector code, aligned with the setup release |
| 0.2.1-rc.2-0.7.3 | `0.2.1-rc.2` | previous | maintenance: same connector code, aligned with the setup release |
| 0.2.1-rc.2-0.7.2 | `0.2.1-rc.2` | previous | maintenance: same connector code, aligned with the setup fix |
| 0.2.1-rc.2-0.7.1 | `0.2.1-rc.2` | previous | maintenance: same connector code as 0.7.0, aligned with the setup release |
| 0.2.1-rc.2-0.7.0 | `0.2.1-rc.2` | previous | one admin account, live status probes, bindings warning in chat |
| 0.2.1-rc.2-0.6.0 | `0.2.1-rc.2` | previous | the review release: mirror answers delivered, never-silent replies, idempotent group binding, `/web`, bot API timeouts, journaled mirrors, honest rollback/cancel, update-gate fix, `--uninstall` in the setup |
| 0.2.1-rc.2-0.4.11 | `0.2.1-rc.2` | previous | diagnostics for the mirror path (temporary); the setup repo ships `v0.2.1-rc.2-0.4.11` |
| 0.2.1-rc.2-0.4.10 | `0.2.1-rc.2` | previous | refused prompts are queued and delivered after a take-over restart |
| 0.2.1-rc.2-0.4.9 | `0.2.1-rc.2` | previous | one delivery path for Telegram turns and web mirrors |
| 0.2.1-rc.2-0.4.8 | `0.2.1-rc.2` | previous | a refused prompt no longer silences the topic mirror |
| 0.2.1-rc.2-0.4.7 | `0.2.1-rc.2` | previous | ownership refusals explained from create and resume |
| 0.2.1-rc.2-0.4.6 | `0.2.1-rc.2` | previous | web-UI takeover is mirrored again |
| 0.2.1-rc.2-0.4.5 | `0.2.1-rc.2` | previous | setup: shared design network, advisory probe |
| 0.2.1-rc.2-0.4.4 | `0.2.1-rc.2` | previous | a port change no longer starts a stopped component |
| 0.2.1-rc.2-0.4.3 | `0.2.1-rc.2` | previous | the setup installs dsh-penpot-plugin with the design component |
| 0.2.1-rc.2-0.4.2 | `0.2.1-rc.2` | previous | design stack uses the in-repo penpot CLI instead of an MCP bridge |
| 0.2.1-rc.2-0.4.1 | `0.2.1-rc.2` | previous | setup fix that built the design MCP bridge locally |
| 0.2.1-rc.2-0.4.0 | `0.2.1-rc.2` | previous | `/system components` for optional components |
| 0.2.1-rc.2-0.3.1 | `0.2.1-rc.2` | previous | avoids blocking shutdown on a rate-limited main bot |
| 0.2.1-rc.2-0.3.0 | `0.2.1-rc.2` | previous | live process mode by default, leading-only slash, `/run` and `/skill`, media/staging fixes |
| 0.2.1-rc.2-0.2.1 | `0.2.1-rc.2` | previous | maintenance release; setup supervisor-test fix |
| 0.2.1-rc.2-0.2.0 | `0.2.1-rc.2` | previous | two-mode installer release (no connector change) |
| 0.2.1-rc.2-0.1.19 | `0.2.1-rc.2` | previous | process summaries/live cards + live host-command and skill bridge |

**Declared peer range** (not a release, and not tested): `>=0.1.0-rc.6 <0.3.0-0`.
It is what the package declares for the harness packages; a runtime inside it but
outside a tested row is expected to drift, and `/system status` prints both values.

`/system status` in the bot chat prints the connector version, the detected runtime
version and the declared peer range.

## How the range is expressed

The connector declares peer ranges against the harness packages
(`@deepseek-ai/dsh-agent`, `dsh-llm`, `dsh-session`), not against the `dsh` CLI
package. That is the contract the loader enforces. The tested version is the one
the release was exercised against; it is narrower than the peer range on
purpose.

## Version line

Connector versions are `<dsh-version>-<major>.<minor>.<patch>`, for example
`0.2.1-rc.5-0.6.4`, and match the setup repo tag. The product part starts at
`0.0.0` for each new DSH alignment; `0.x` is the compatible line and a new major
(`1.0.0`) marks an incompatible change. Same-major updates may jump between
releases; crossing a major or a DSH line needs the explicit
`--i-know-versions-are-incompatible` flag.

The tag, connector `package.json` and setup `VERSION` must agree; the DSH
version is derived from `VERSION`. Tags are immutable. The full release checklist and the
coupling rules are in the setup repo's
[`docs/VERSIONS.md`](https://github.com/vladtsvirko/dsh-tg-docker-setup/blob/main/docs/VERSIONS.md).

## Release coupling

The two repositories ship as one tag even though only the connector contains
plugin code.

- The setup entrypoint forces
  `github:vladtsvirko/dsh-telegram-connector#v${DSH_SETUP_VERSION}` and installs
  that connector before the runtime starts.
- Therefore a setup release needs a connector tag with the same version, even
  when the setup change is the only code change.
- A connector change deployed through the image needs a setup release with the
  same version. A connector tag alone is not picked up by a reboot: the boot pin
  remains the setup tag.
- `/system update connector` reinstalls the **pinned** connector. It repairs that
  version; it does not select a newer connector tag.
- `/system update setup` moves the setup tag and lets the new entrypoint install
  the matching connector.

There is no `DSH_VERSION` environment knob. The tested DSH version is hardcoded
in the setup release (`ARG DSH_VERSION` and the image tag), and the image
exports `DSH_RUNTIME_VERSION` for `/system status`.

## Policy

- Every connector release states the DSH version it was tested with in this
  table; `/system status` and the README follow the same value.
- A DSH upgrade that changes a service we use (agents, sessions, workspace
  registry/controller, session query/title, plugin manager) is a **compatibility
  event**: test the connector, then either widen the range or cut a connector
  release that matches.
- The plugin manager's own version exemptions (`compatibility.json`) are a
  separate mechanism for installed plugins; they do not change this matrix. The
  entrypoint grants one only when the runtime is outside the declared peer
  ranges, and treats that as an explicit risk.
- The Docker deployment's connector and DSH versions are the same release tag.
  That pair is what this matrix describes.

## Update paths

| Command/operation | What moves | Guard |
|---|---|---|
| `/system update connector` | reinstalls the connector pinned to the current setup | supervisor trial; profile only |
| `/system update setup` | setup checkout, installed DSH, connector pin, profile snapshot | drains agents; automatic rollback on failed health |
| `/system update setup --i-know-versions-are-incompatible` | latest setup tag overall | explicit human flag; may cross DSH/product major |
| host `./update.sh --apply` | same as update setup, without draining | explicit host action |

`/system` never crosses a DSH line or product major without that flag. A
downgrade is not offered: a failed health gate restores the previous checkout
and snapshot automatically, and a manual rollback is a host operation.

## Reporting drift

If `/system status` shows a runtime outside the tested row, send the output plus
`docker compose logs --tail=100 dsh`. Most incompatibilities surface as a missing
service (reported, never faked) or a changed result shape (rendered thinner, not
crashed). The deployment boundaries — including what cannot be fixed from
Telegram — are in the setup repo's
[`docs/LIMITS.md`](https://github.com/vladtsvirko/dsh-tg-docker-setup/blob/main/docs/LIMITS.md).
