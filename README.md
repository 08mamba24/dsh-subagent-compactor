# DSH Subagent Compactor

[简体中文](README.zh-CN.md) · [Changelog](CHANGELOG.md)

Manually compact the history of **direct subagents** from their parent session in DSH Desktop — children that are still live, and settled *continuable* children by resuming them first. The plugin uses each child's existing compaction engine and keeps the child usable on the same session ID.

**Use v1.3.4 for Harness 0.3.0-rc.1.** This version uses the public command API. The previous v1.3.3 fails to load on that host because the `./brand` import is no longer available.

Run `/subagent-compact-all` in the parent session to compact its direct children in one batch. No Desktop patch is needed.

## Install

Open **Plugins → Add plugin**, paste a Git source, and select **Install → Enable now**:

| Version | Git source |
| --- | --- |
| **Recommended for Harness 0.3.0-rc.1 and 0.2.2-rc.1 through rc.5** | `https://github.com/08mamba24/dsh-subagent-compactor.git#v1.3.4` |
| Previous version for Harness 0.2.2-rc.1 and 0.2.2-rc.2 | `https://github.com/08mamba24/dsh-subagent-compactor.git#v1.3.3` |
| Published 1.0.1, single live-child compaction | `https://github.com/08mamba24/dsh-subagent-compactor.git#v1.0.1` |
| Previous 1.3.2 source, Harness 0.2.2-rc.1 only | `https://github.com/08mamba24/dsh-subagent-compactor.git#20981ebade6a260bd4a497916b450baeebe5372d` |

Install from the [v1.3.4 Git tag](https://github.com/08mamba24/dsh-subagent-compactor/tree/v1.3.4). Publishing a tag does not update existing Desktop installations. This project distributes the plugin through Git and does not publish npm packages or GitHub Release assets.

Confirm that `@local/dsh-subagent-compactor` is enabled and shows the intended version. After replacing an existing installation, fully quit and reopen Desktop to load the new command definition. If the same package was installed from a local directory, remove that installation source before adding the Git source.

Desktop's plugin manager handles the bundle configuration. No manual profile edit, host patch, or npm publication is needed. The package's `private: true` prevents npm publication and permits Git installation.

## Use it

Run commands in the parent session that created the children:

```text
/subagent-compact
/subagent-compact <subagent-session-id>
/subagent-compact-all
/subagent-compact all
```

- **`/subagent-compact` without an argument:** lists the parent's persisted direct-child catalog. Each entry is marked `live` or `persisted (not loaded)`. The list is an observation, not a reservation.
- **`/subagent-compact <id>`:** compacts that direct child. A still-live child is compacted through its idle window (`waitForIdle: true` by default). A settled *continuable* child is resumed first — the plugin sends one real maintenance wake message, compacts at the resume edge, and the wake is answered by a normal turn afterwards. Children that cannot resume (one-shot, external, or unrestorable) return an explicit refusal such as `not-resumable`.
- **`/subagent-compact-all`** runs the batch with no arguments in v1.3.4. The existing `/subagent-compact all` and `/subagent-compact --all` run the same batch and remain available, including on v1.3.3.

The batch takes one catalog snapshot and starts all child attempts concurrently. Live children compact directly; settled continuable children wait for host capacity before resuming. Each admitted resume sends one wake message. Results retain catalog order. Settled non-continuable or unrestorable children are `skipped` with their reason; one child's failure does not hide the other results. Children created after the snapshot belong to the next run.

The new no-argument command uses the stock command path that releases the input box while compaction runs, so you can continue editing. The handler still waits for the whole batch, and the host records its actual result when it finishes. The existing parameterized command retains the host's input-waiting behavior. No application patch is needed for the new entry point; see the [validation record](docs/VALIDATION.md) for its verification status.

A successful two-child batch (both children had settled) ends with a result such as:

```text
<child-1>: resumed from settled state and compacted — replaced 3 items (...)
<child-2>: resumed from settled state and compacted — replaced 3 items (...)
Summary (completed) — total 2: compacted 2 (2 after resume), nothing-to-compact 0, skipped 0, failed 0, cancelled 0, not-started: 0.
```

`completed` allows skipped children but requires at least one compacted or nothing-to-compact result. A run where nothing was compacted at all reports `nothing-compacted` and is an error, never an implied success. Read the individual lines and the `compacted` count to see how much work ran. The batch covers direct children of this parent only, with no recursion into grandchildren.

**Resuming a settled child costs real conversation.** Each resume sends one maintenance wake message; the child's history is summarized (one summary-model request on its own route), then the wake is answered by one short acknowledgment turn. This is a live exchange, not an offline transaction: if the summary fails, the already-delivered wake message still runs, and the receipt says so. The wake text asks only for a maintenance acknowledgment — it never instructs new work. Set `resumeInactive: false` to restrict every surface to children that are live right now.

The parent model has one tool:

```text
compact_subagent({ "session_id": "<subagent-session-id>" })
```

It uses the same single-child path and follows the host's tool permissions. Batch compaction is available through the command; this version does not expose a batch model tool.

## Confirm the result

The slash command should execute as a command card. A successful item identifies the child, replaced history items, and summary sequence in that child's log. The model tool returns `outcome`, `target_session_id`, `summary_seq`, `replaced_items`, and `replaced_tokens` on success.

`replaced_tokens` estimates the old history span that was replaced. It is not the net context saving after adding the summary. Each actual compaction makes one summary-model request on the child's own route, and each resume adds the wake-acknowledgment turn afterwards. A child whose remaining history is too short for a useful summary fails honestly with the engine's `summary` code (the wake stays delivered); retrying after the child accumulates more history is the usual fix.

Compaction summaries persist through the host's session storage. Batch output is only the command result: this version has no separate receipt store or `report` command, and the host may discard a cancelled command's result.

## Requirements and limits

- A normal subagent-capable composition must provide `commands`, `tools`, `agents`, `subagents`, and the child's compaction engine. Listing and batch discovery require the host's persisted child catalog. On rc.2, single-target authorization also requires `sessionQuery` and its `subagentCatalog` projection.
- Only the exact live runtime parent may compact its direct child. Self, grandchildren, and another parent's children are rejected.
- Settled continuable children are resumed through the normal continuation lifecycle (one real wake message, one summary, one acknowledgment turn). One-shot, external, or unrestorable children get explicit refusals, never silent drops. A same-ID instance *swap* during an idle wait still refuses conservatively with `not-resident`.
- All live items enter their idle waits immediately. Resume attempts obey the host's shared pool, waiting for actual slot release after settlement and disposal. Model rate limits and non-capacity errors remain individual failures; they are not retried as capacity shortages.
- Missing engines, changed residency, contention, cancellation, and engine failures produce explicit outcomes. See [TECHNICAL.md](TECHNICAL.md).
- The plugin provides manual commands and one model tool. It adds no automatic compaction trigger, deletion, or handoff operation.

## Capacity waiting

When active children fill the host's pool, settled targets wait for a slot to be released. The same behavior applies to the batch, single-ID command, and model tool. Live children keep their concurrent idle waits. The plugin does not change the host limit or stop existing work.

If another message restores a target while it waits, compaction switches to the live path without sending a maintenance wake. If that restoration is still queued inside the host when a send begins, only the pending maintenance delivery is cancelled; the external task continues.

`resumeCapacityTimeoutMs` defaults to **120000** (two minutes), configurable from **1 to 600000** milliseconds in the plugin settings. The budget starts at the first capacity rejection and ends when admission succeeds; it does not limit an admitted summary or acknowledgment turn. A target still waiting at the deadline reports `capacity-timeout`, including the host's capacity diagnostic. Cancellation and plugin unload also stop the wait. A capacity-rejected attempt sends no accepted wake and makes no model request.

## Changes from the unreleased 1.1.0 candidate

The old candidate combined cold compaction with a host maintenance patch. The 1.2.0 preview moved to stock runtime capabilities and live-only compaction; the current branch keeps that base and adds settle-and-resume for continuable children (the comparison below is the historical 1.2.0 snapshot):

| Surface | Unreleased 1.1.0 candidate | 1.2.0 preview (historical) |
| --- | --- | --- |
| Finished, unloaded child | Cold restore through a candidate host patch | Single command refuses; batch skips |
| Batch execution | Serial | Concurrent, with output in catalog order |
| Model tools | `compact_subagent`, `compact_all_subagents` | `compact_subagent` only |
| Batch receipts | Plugin storage domain and `report <batch-id>` | Command result only |
| Host changes | Required for cold compaction | None on the validated stock runtime |

[host-patch/](host-patch/README.md), [the cold plan](docs/COLD_COMPACTION_PLAN.md), [host requirements](docs/HOST_MAINTENANCE_REQUIREMENTS.md), and the older acceptance records remain as **legacy documentation for that unreleased candidate**. They are not installation steps or supported APIs for the current branch. Upgrading from that candidate removes its cold path, batch tool, report syntax, and durable batch receipts.

## Validation and tests

The v1.3.4 plugin passed **131/131 tests** on an isolated Harness **0.3.0-rc.1** runtime. [CI on the reviewed source](https://github.com/08mamba24/dsh-subagent-compactor/actions/runs/48992213808) also passed on Harness 0.2.2-rc.1 through rc.5 and 0.2.3-alpha.2. These tests use scripted models. Desktop GUI behavior on 0.3.0-rc.1 remains unverified.

The [post-merge v1.3.3 CI run](https://github.com/08mamba24/dsh-subagent-compactor/actions/runs/43545680782) passed **110/110 tests on each of stock Harness rc.1 and rc.2**, with zero failures or skips and a successful package dry run for both. Coverage includes a 16-settled-child batch under the default eight-slot limit and direct-parent authorization. Earlier validation records remain available: **46/46** at the 1.2.0 preview point, **92/92** for 1.3.2 on rc.1, and **109/109** per runtime before the final v1.3.3 review regression was added.

The historical isolated run of the application's bundled Web UI compacted two live children, read both summaries back from disk, continued both original IDs, and confirmed the checkpoints in subsequent model requests.

The Web UI run used a local synthetic model endpoint. It verifies the command and persistence path, not real-model summary quality or operation of the user's daily Electron window. See [docs/VALIDATION.md](docs/VALIDATION.md) and the [live-only acceptance summary](docs/acceptance/2026-11-10-live-only/acceptance.md).

With Node **24.9.0 or newer**:

```sh
npm ci --include=dev
npm test
```

To test another extracted stock tree, run `node scripts/test-installed-runtime.mjs --modules /absolute/node_modules`. The fixed runner and CI cover rc.1 through rc.5 plus a locked **0.3.0-rc.1** host tree, and check that all required dsh packages agree on the exact version. The rc.1 host is installed from `@deepseek-ai/dsh` because its published closure no longer ships the old `dsh-tool-executor-native`. The watcher passes `--candidate-version <exact-version>` to test a newly discovered version before adding it to the fixed matrix. These module-level tests do not claim a new native Electron-window acceptance.

The five tracked suites use pinned stock runtime packages, isolated temporary storage, and a local fake model endpoint. They make no external model requests.

## Upstream compatibility watch

CI covers 0.2.2-rc.1 through rc.5 and uses separate locked **0.2.3-alpha.2** and **0.3.0-rc.1** host trees under `test/host-locks/`. Alpha.2 tests require Node `^24.22.3 || >=26.13.1`. CI uses 24.22.3.

[`upstream-compat.yml`](.github/workflows/upstream-compat.yml) can discover recent official `deepseek-ai/deepseek-harness` releases and tags, including prerelease and RC tags, then test only exact combinations that have not been recorded before. Draft releases are excluded. Every report records the Harness tag and tag commit, this repository's exact SHA, the resolved dependency-lock digest, and the runner digest. It also records the newest plugin `v*` source tag's name and commit and the host version the entrypoint probe actually read, so a report produced against a different tag or host is not reused as entrypoint evidence; a newly published or moved source tag runs the combination again.

The watcher is separate from `ci.yml` and never changes its pinned compatibility matrix. It attempts the full stock installed-runtime suite for every discovered candidate, including future RCs, using public npm packages, temporary HOME/DSH_HOME/JSONL storage and a loopback synthetic model. An unavailable dependency or a suite that cannot load is `NOT_VERIFIED`; only an executed passing suite establishes compatibility. Anomalies update one issue per upstream tag, and recovery closes it; healthy versions stay in Actions. See [the watch design and operator guide](docs/UPSTREAM_COMPAT_WATCH.md).

Scheduled execution starts only after this workflow reaches the default branch, at minute 23 of each hour. PR runs validate the read-only discovery/test/report path. Manual runs can select an exact official tag, force a recheck, and opt into anomaly notifications on main. No run upgrades, releases, tags or installs the plugin, or restarts Desktop.

## Source and license

This repository distributes the plugin source and installation instructions. A license has not yet been specified. Git installation remains the distribution method; no npm package is published.
