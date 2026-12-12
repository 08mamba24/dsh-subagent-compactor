# Upstream compatibility watch

This document describes `.github/workflows/upstream-compat.yml`. The workflow is an early compatibility signal for new official DeepSeek Harness versions. It does not approve or perform a plugin release, a daily Desktop installation, or a Harness upgrade.

## When it runs

- Scheduled at minute 23 of every hour. GitHub schedules can start late and run only from the default branch.
- Pull requests that change the watcher, runtime runner, tests, or plugin run the read-only discovery/test/report path before merge. They cannot publish issues.
- Manually through **Actions → Upstream compatibility watch → Run workflow**.
- Manual input `tag` accepts one exact official `dsh-v...` tag. `force_recheck` ignores an exact cached result for that manual run.
- Manual input `notify` defaults to false. Selecting it on main exercises the same anomaly/recovery notification path as a scheduled run.

There is deliberately no `release` trigger: a release event in this repository cannot observe releases in `deepseek-ai/deepseek-harness`.

## Discovery and identity

The discovery job reads both official GitHub releases and tags. It includes prereleases and RCs, excludes drafts, and enriches every selected release with the exact commit from its Git tag. The scheduled window contains the three highest DSH versions by semantic precedence, independent of API ordering; rc.10 sorts above rc.7, and a stable release above its own RCs. Newer versions enter the window even when published only as tags. Older backports outside that window can be selected manually by exact tag.

A result is deduplicated by all of the following:

1. this plugin repository's exact Git SHA;
2. the Harness tag and exact tag commit;
3. the public npm dependency-lock digest resolved for that Harness version;
4. the installed-runtime runner digest;
5. the entrypoint-probe identity: the newest plugin `v*` source tag's name and resolved commit, plus the checkout SHA and dependency lock the probe read.

Item 5 is a separate identity from items 1–4. A newly published or moved source tag changes what `entrypoints.latestTag` describes, so a cached report produced against a different tag must not be reused for the entrypoint facts. When it changes, `inspect` reports `skip=false` and the combination runs again; the business combination digest is untouched, so the aggregate report binding (#102) keeps its exact contract.

An exact GitHub Actions cache key stores the prior classified report. A matching combination becomes `SKIPPED`; its effective verdict can still be delivered if a prior notification failed. The cache entry is reused only when both the combination and the entrypoint-probe identity match. A manual forced recheck runs again and saves a fresh result-digest key when the verdict changes.

## Test boundary and classifications

The compatibility job has read-only repository permission and checks out with persisted Git credentials disabled. It receives no user credentials. Public dependency locks and installs use a fresh HOME and empty npm configuration; package lifecycle scripts are disabled. The stock suite then uses the repository's `scripts/test-installed-runtime.mjs`, which creates isolated temporary DSH_HOME, DSH_AGENTS_HOME and JSONL state. Runtime integration tests route model calls to their loopback synthetic endpoint.

Candidates install exactly `@deepseek-ai/dsh@<discovered version>` and let that host select its Cordis, Loader and auth dependency closure. The generated lock binds the full resolved tree; old plugin development pins are not mixed into a newer host. Reports include the host and core vendor/service versions. The workflow uses Node 24.22.3 for the alpha.2 floor. Fixed CI separately preserves rc.1–rc.5 and runs the checked-in alpha.2 and 0.3.0-rc.1 host locks; the watcher does not edit either gate.

The fixed runner and CI matrix cover rc.1–rc.5 plus the locked 0.3.0-rc.1 tree. rc.1 is installed from `@deepseek-ai/dsh` rather than the matrix devDependency pins because its published closure no longer ships `dsh-tool-executor-native`. The watcher supplies `--candidate-version <exact discovered version>` and attempts the complete suite even for a future rc.6, rc.7, or later tag. The runner verifies the installed version matches that candidate and that every required dsh package agrees before testing. A new tag does not require a manual allowlist edit. `runnerSupportedVersions` and `runnerSupportsVersion` in the plan describe the fixed baseline; they do not prevent candidate execution.

### Report stages and entrypoint facts

Every report carries the attribution fields below. They are additive; a cached report written before them is normalized to explicit `unknown`/`unavailable`, never dropped.

| Field | Values | Meaning |
| --- | --- | --- |
| `stage` | `install`, `test-framework`, `business-assertions`, `unknown` | Where the candidate stopped. `install` = dependency resolution; `test-framework` = the runner, fixture or host never reached this plugin's assertions; `business-assertions` = the suite executed. A stage is an attribution, not a severity. |
| `entrypoints.hostVersion` | installed host version string, omitted when unreadable | The Harness version the probes actually ran against. A report whose declared `version` differs from this value is not entrypoint evidence for the declared version. |
| `entrypoints.current` | `{ sha, status, code }` | Whether the checkout under test (`git archive HEAD`) loads its package entry against the installed host. `status` is `ok`, `failed` or `unavailable`. |
| `entrypoints.latestTag` | `{ tag, sha, status, code }` | The same probe for the highest `v*` source tag, or an explicit tag. A failed tag is a fact about that tag, never a regression of `current`. |

The probes import the real entry with its peer packages but do not mount the plugin. An entry that needs a Cordis context can therefore fail here without that being a product verdict, and `entrypoints` never changes `classification`. The `entrypoints.json` artifact holds the same facts for the compatibility job, and the locked rc.1 CI job uploads its own `entrypoints-rc1` artifact.

When the installed host is not the planned one, the probe facts are not attributable to the declared Harness version: `run` keeps the observed `hostVersion` for diagnosis but records both probe outcomes as `unavailable` with `HOST_VERSION_MISMATCH` (or `HOST_VERSION_UNKNOWN` when the host package itself is unreadable). The aggregate preserves `hostVersion`, so a consumer can bind the facts to their real host instead of re-labelling them with the planned tag. A host whose version or package closure disagrees with the plan is never reported as entrypoint evidence for that plan.

A matching host root is not sufficient either: the runner validates the whole required closure. When it refuses that closure (`DSH_TEST_RUNTIME_REJECTED`) — a required `dsh-*` dependency disagrees with the host root, or a required module is missing — the probe facts measured on the refused tree are not closure evidence for the planned version. `run` records both outcomes as `unavailable` with `RUNTIME_CLOSURE_REJECTED` instead of forwarding `ENTRY_LOAD_OK`; a probe that had already failed keeps its own observed code, and `sha`/`tag`/`hostVersion` stay visible for diagnosis.

`run` also pins the probe to the tag `prepare` keyed `probeDigest` by. If that tag is created or moved between `prepare` and `run`, the probe's `latestTag` fact describes a revision the prepared identity does not cover: it is recorded `unavailable` with `PROBE_TAG_DRIFT`, keeping the observed tag and commit visible, instead of being served back under the prepared `probeDigest`.

The report has three substantive outcomes:

| Classification | Meaning |
| --- | --- |
| `COMPATIBLE` | The stock installed-runtime suite ran and passed. |
| `INCOMPATIBLE` | The suite failed with assertion evidence attributable to the compatibility tests. |
| `NOT_VERIFIED` | The exact public dependency set is unavailable, the suite could not load, the published host could not be assembled by the test fixture, or execution evidence is missing or unattributable. This is not an incompatibility result. |

Dependency/network failures that prevent an otherwise testable run are `INFRA_ERROR`, and so is a test fixture that leaked its HTTP listeners. `INCOMPATIBLE` and `INFRA_ERROR` make the final watch gate red. `NOT_VERIFIED` produces an Actions warning and requires manual analysis, but is never rewritten as a green compatibility claim.

The report records the first failure, output tail, resolved package versions, lock digest, Harness tag/commit, plugin SHA, and workflow URL. Artifacts are retained for 30 days.

### Host assembly failures (2026-11-24)

The stock fixture composes the published host itself before it mounts the plugin. When a host row throws during that composition, the fixture prints one line on stderr from the failing call site:

```text
DSH_HOST_ASSEMBLY_FAILED <stage>: <error name> [<code>]: <first line of the message>
```

`<stage>` names the step that threw: `mount @deepseek-ai/cordis-plugin-loader`, `import @deepseek-ai/<package>`, `mount @deepseek-ai/<package>`, `compose preset` or `resolve preset`. The stage is cleared once the host is up, so a failure of the plugin under test is never announced this way.

On a failing run the classifier attributes in this order:

1. A `DSH_FIXTURE_LISTENER_LEAK` line gives `INFRA_ERROR` with the reason `test fixture leaked its HTTP listeners`. It outranks every other reading of the same output: a run with a broken fixture is evidence of nothing. `INFRA_ERROR` is never cached, so the next run re-tests the combination once the leak is fixed.
2. Otherwise an `AssertionError` that is this plugin's own gives `INCOMPATIBLE`. The fixture's announcement lines (a leading `DSH_…`) and the stack frames beneath them are set aside first. A host row that fails with an assertion is announced as `DSH_HOST_ASSEMBLY_FAILED <stage>: AssertionError [ERR_ASSERTION]: …` and thrown to the test as `HostAssemblyError`, so it is not this plugin's evidence. Unit, batch and authorization tests exercise the plugin without composing a host, so their assertion failures remain product evidence even when other tests report a host fault.
3. Otherwise a `DSH_TEST_RUNTIME_REJECTED` line gives `NOT_VERIFIED` with the reason `test runtime rejected the installed closure` and stage `test-framework`. The runner prints it before booting any test: the installed host does not match the planned candidate version, a required `dsh-*` package disagrees with the host root, or a required module is missing. A mixed dependency closure is refused here instead of being tested against a different package set, and the refusal is never attributed to this plugin's assertions. The line also becomes the report's first failure, and both entrypoint outcomes become `unavailable` (`RUNTIME_CLOSURE_REJECTED`) because the tree they were probed against is not the declared closure.
4. Otherwise a `DSH_HOST_ASSEMBLY_FAILED` line gives `NOT_VERIFIED` with the reason `upstream host failed to assemble before the plugin loaded`. The same line becomes the report's first failure.
5. Otherwise a module resolution or syntax error gives `NOT_VERIFIED`, `test entry failed to load`.
6. Otherwise the failure stays `NOT_VERIFIED` with an unattributed origin.

The report's first failure is the earliest line that matches. A run that both announces a host fault and leaks a listener is therefore classified `INFRA_ERROR` while its first failure names the host marker.

The two phase checks that need a working host (the fixture tests whose name ends in "is not announced") skip with `stock host does not assemble on this runtime (<stage>: <host error>)` instead of failing. They skip only when their precondition threw the fixture's `HostAssemblyError`; any other error is rethrown and fails the test. A run on such a host therefore reports two skipped tests beside the host failures.

Fixtures release what they start even when a composition throws. Every composition registers its listener and scratch-directory cleanup before it boots, and a root `after` hook closes any fixture HTTP listener that outlived its test, prints `DSH_FIXTURE_LISTENER_LEAK N fixture HTTP listener(s) outlived their test` and throws `FixtureListenerLeakError`. The watcher reports that as `INFRA_ERROR`, never as a verdict about the Harness version: the fixture is this repository's, and a leak must stay visible instead of becoming a timeout or a filed incompatibility.

When a composition throws before the plugin is mounted, the fixture disposes what it assembled and announces the failure before anything else can raise: the `DSH_HOST_ASSEMBLY_FAILED` line, the host's first six stack frames, and, if the disposal itself threw, a `DSH_FIXTURE_CLEANUP_FAILED <stage>` line. The test then receives a `HostAssemblyError` that keeps the host's own error. The reporter prints neither that error in full nor a cleanup error in its place.

Before this rule a host that could not be assembled kept its listeners open, `node --test` printed no failure details, and the run ended as `INFRA_ERROR` (`runtime regression timed out`) at the deadline. Such a run now ends as `NOT_VERIFIED` in well under the CLI's default six-minute deadline. `NOT_VERIFIED` is cached like `COMPATIBLE`, so later hourly runs reuse it until the plugin SHA, dependency lock or runner digest changes; the anomaly issue stays open as a request for analysis. The first such host is `0.2.3-alpha.1`: its `dsh-typert-protocol` reads `ctx[Context.root]`, a static that the Cordis 4.1.0 resolved by its own lock does not define, so mounting `dsh-llm` throws `cannot get property "undefined" without inject`. `0.2.2-rc.5` resolves the same Cordis 4.1.0 and assembles. alpha.1 is not a supported target: no fixture or product code is adapted to it.

## Notifications and permissions

Discovery and compatibility jobs have only `contents: read`. They never receive issue-write permission. A separate notification job runs only on the default branch, for scheduled runs or a manual run with `notify=true`, and has narrowly scoped `issues: write` plus `contents: read`.

An anomaly (`INCOMPATIBLE`, `NOT_VERIFIED`, or `INFRA_ERROR`) creates or updates one issue titled `[upstream-compat] <Harness tag>`. Healthy versions remain in the Actions report without creating issues. Recovery updates and closes an existing issue. Notifications compare a semantic fingerprint, so an unchanged result does not create comments or issue activity every hour. Re-testing the same Harness version after the plugin SHA changes updates the same issue rather than opening a duplicate. A discovery or incomplete-artifact failure stays a failed Actions run; it cannot be presented as a complete per-version result.

An issue is a request for analysis. Even `COMPATIBLE` does not authorize installing, tagging, releasing, or upgrading a daily Desktop environment.

## Relationship to fixed CI

`.github/workflows/ci.yml` remains the release-candidate gate for its explicit, pinned Harness matrix. The upstream watcher only discovers and classifies newer combinations. It does not edit the product implementation, the fixed CI matrix, or the installed-runtime runner's supported versions.

If a new upstream version is `INFRA_ERROR` with `test fixture leaked its HTTP listeners`, the fault is in this repository's fixture and says nothing about that version: fix the leak, and the next run re-tests the combination. If it is `NOT_VERIFIED`, inspect the unavailable package, load failure, `DSH_HOST_ASSEMBLY_FAILED` stage or missing evidence before changing the fixture. A host that cannot assemble is an upstream fault to report, not a plugin defect to patch around. If it is `INCOMPATIBLE`, diagnose the first failing stock test before changing product code; a fix requires a new SHA and normal review. Candidate results do not automatically change the fixed matrix, plugin dependencies, installation or published tags.

## Local verification

Run the deterministic watcher unit tests:

```sh
npm run test:upstream-watch
```

Exercise live discovery without changing GitHub state:

```sh
node scripts/discover-upstream.mjs \
  --repository deepseek-ai/deepseek-harness \
  --limit 3 \
  --output /tmp/dsh-upstream-discovery.json
```

Probe the checkout and its latest source tag against one installed host. This
writes only a JSON file and never mounts the plugin:

```sh
node scripts/probe-entrypoints.mjs \
  --repo "$PWD" \
  --modules /absolute/installed/node_modules \
  --current origin/main \
  --output /tmp/entrypoints.json
```

After the workflow has been merged, open the workflow run in **Actions** and download `upstream-compat-summary`. Its JSON is the machine-readable verdict; its Markdown is also written to the run summary. Per-version artifacts contain the dependency manifest, lockfile, plan, entrypoint probe, and detailed report.

## Result validation and delivery (2026-11-13 review fixes)

- **Terminal-state validation:** `aggregate` no longer trusts report counts alone. It validates every discovered target against exactly one report (`tag`/`version`/`commit` matching, plugin SHA present), rejects intermediate (`PREPARED`), unknown, missing, duplicate, or unexpected reports as infrastructure failures, and emits `complete=true` only when every target holds a terminal verdict. Gate flags (`has_incompatible`, `has_not_verified`) read the **effective** verdict — a cached `SKIPPED` run keeps the verdict it recorded — while `skipped_count` reports this run's cache hits separately.
- **Delivery decoupled from testing:** `notify` delivers the effective verdict of cached results too. A combination whose issue was never created (first manual run, or a failed earlier notification) gets its issue on the next scheduled run; an identical already-delivered fingerprint stays `unchanged`. Re-delivery never re-runs the stock suite.
- **Cache refresh under immutability:** save keys embed the result digest (`v2-<combo>-<resultDigest>`). Restores use the key prefix and `inspect` validates the restored report against the exact combination and the exact entrypoint-probe identity; a changed verdict or a new/moved plugin source tag saves a fresh entry and later runs pick it, without needing to overwrite an existing cache key.
- These fixes originated in the unmerged candidate; `schedule` activates only after merge to main. The 2026-11-22 revision adds future-version candidate execution and anomaly/recovery notifications. See the dated acceptance record for actual execution status.
