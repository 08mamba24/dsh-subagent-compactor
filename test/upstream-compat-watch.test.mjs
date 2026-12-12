import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
	alignEntrypoints,
	alignProbeTag,
	buildComboDigest,
	buildProbeDigest,
	classifyInstallFailure,
	classifyRunnerResult,
	extractSupportedVersions,
	normalizeHarnessVersion,
	refuseEntrypoints,
	renderIssueBody,
	selectUpstreamCandidates,
} from "../scripts/lib/upstream-compat-core.mjs";

const repository = fileURLToPath(new URL("../", import.meta.url));

function temporary(t) {
	const path = mkdtempSync(join(tmpdir(), "dsh-upstream-watch-test-"));
	t.after(() => rmSync(path, { recursive: true, force: true }));
	return path;
}

const releases = [
	{
		tag_name: "dsh-v0.2.2-rc.3",
		draft: false,
		prerelease: true,
		published_at: "2026-11-13T07:56:55Z",
		html_url: "https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.3",
	},
	{
		tag_name: "dsh-v0.2.2-rc.2",
		draft: true,
		prerelease: true,
		published_at: "2026-11-11T11:33:06Z",
		html_url: "https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.2",
	},
];

const tags = [
	{ name: "dsh-v0.2.2-rc.3", commit: { sha: "38a6a5c965aa99ab525161efb7cc5cf1fe62fced" } },
	{ name: "dsh-v0.2.2-rc.2", commit: { sha: "ddac96760b6edf8fa0fe17cbdcf0b512f4c12b2c" } },
	{ name: "dsh-v0.2.2-rc.1", commit: { sha: "66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db" } },
	{ name: "web-v9.9.9", commit: { sha: "1111111111111111111111111111111111111111" } },
];

test("discovers prereleases, excludes drafts, and preserves exact tag commits", () => {
	const candidates = selectUpstreamCandidates({ releases, tags, limit: 3 });
	assert.deepEqual(candidates.map(({ tag, version, commit, source, prerelease }) => ({ tag, version, commit, source, prerelease })), [
		{
			tag: "dsh-v0.2.2-rc.3",
			version: "0.2.2-rc.3",
			commit: "38a6a5c965aa99ab525161efb7cc5cf1fe62fced",
			source: "release",
			prerelease: true,
		},
		{
			tag: "dsh-v0.2.2-rc.1",
			version: "0.2.2-rc.1",
			commit: "66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db",
			source: "tag",
			prerelease: true,
		},
	]);
});

test("manual tag selection remains exact and rejects non-DSH tags", () => {
	assert.equal(normalizeHarnessVersion("dsh-v0.2.2-rc.3"), "0.2.2-rc.3");
	assert.equal(normalizeHarnessVersion("web-v9.9.9"), undefined);
	assert.deepEqual(selectUpstreamCandidates({ releases, tags, requestedTag: "dsh-v0.2.2-rc.1" }).map(item => item.tag), ["dsh-v0.2.2-rc.1"]);
	assert.throws(() => selectUpstreamCandidates({ releases, tags, requestedTag: "dsh-v9.9.9" }), /not found/);
});

test("the candidate window orders future RCs numerically and the stable release above its RCs", () => {
	const names = ["dsh-v0.2.2-rc.5", "dsh-v0.2.2-rc.7", "dsh-v0.2.2-rc.10", "dsh-v0.2.2-rc.6", "dsh-v0.2.2"];
	const unorderedTags = names.map(name => ({ name, commit: { sha: "a".repeat(40) } }));
	assert.deepEqual(selectUpstreamCandidates({ releases: [], tags: unorderedTags, limit: 3 }).map(item => item.tag), ["dsh-v0.2.2", "dsh-v0.2.2-rc.10", "dsh-v0.2.2-rc.7"]);
});

test("dedup digest changes for every compatibility identity input", () => {
	const base = {
		pluginSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		tag: "dsh-v0.2.2-rc.3",
		commit: "38a6a5c965aa99ab525161efb7cc5cf1fe62fced",
		dependencyDigest: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		runnerDigest: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
	};
	const first = buildComboDigest(base);
	assert.match(first, /^[a-f0-9]{64}$/);
	assert.equal(first, buildComboDigest({ ...base }));
	for (const [key, value] of [
		["pluginSha", "dddddddddddddddddddddddddddddddddddddddd"],
		["tag", "dsh-v0.2.2-rc.4"],
		["commit", "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"],
		["dependencyDigest", "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"],
		["runnerDigest", "1111111111111111111111111111111111111111111111111111111111111111"],
	]) assert.notEqual(first, buildComboDigest({ ...base, [key]: value }), key);
});

test("the probe identity follows the newest plugin source tag without moving the business combination", () => {
	const combo = {
		pluginSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		tag: "dsh-v0.2.2-rc.3",
		commit: "38a6a5c965aa99ab525161efb7cc5cf1fe62fced",
		dependencyDigest: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		runnerDigest: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
	};
	const business = buildComboDigest(combo);
	const base = { pluginSha: combo.pluginSha, dependencyDigest: combo.dependencyDigest, pluginTag: { tag: "v1.3.3", sha: "d".repeat(40) } };
	const first = buildProbeDigest(base);
	assert.match(first, /^[a-f0-9]{64}$/);
	assert.equal(first, buildProbeDigest({ ...base, pluginTag: { ...base.pluginTag } }), "identical inputs keep the identity");
	for (const pluginTag of [
		{ tag: "v1.3.4", sha: "d".repeat(40) },
		{ tag: "v1.3.3", sha: "e".repeat(40) },
		null,
	]) {
		assert.notEqual(buildProbeDigest({ ...base, pluginTag }), first, `a changed source tag must change the probe identity: ${JSON.stringify(pluginTag)}`);
		assert.equal(buildComboDigest(combo), business, "the business combination contract must not move with the probe tag");
	}
	assert.notEqual(buildProbeDigest({ ...base, dependencyDigest: "f".repeat(64) }), first, "a different installed closure is a different probe");
});

test("entrypoint facts are refused when the probe ran on a different host", () => {
	const probe = {
		hostVersion: "0.2.3-alpha.2",
		current: { sha: "a".repeat(40), status: "ok", code: "OK" },
		latestTag: { tag: "v1.3.3", sha: "b".repeat(40), status: "ok", code: "OK" },
	};
	const aligned = alignEntrypoints(probe, "0.3.0-rc.1");
	assert.equal(aligned.hostVersion, "0.2.3-alpha.2", "the observed host stays visible for diagnosis");
	assert.deepEqual(aligned.current, { sha: "a".repeat(40), status: "unavailable", code: "HOST_VERSION_MISMATCH" });
	assert.deepEqual(aligned.latestTag, { tag: "v1.3.3", sha: "b".repeat(40), status: "unavailable", code: "HOST_VERSION_MISMATCH" });
	assert.strictEqual(alignEntrypoints(probe, "0.2.3-alpha.2"), probe, "the planned host is returned unchanged");
	assert.equal(alignEntrypoints({ ...probe, hostVersion: null }, "0.3.0-rc.1").current.code, "HOST_VERSION_UNKNOWN");
});

test("a runner closure refusal withdraws entrypoint facts measured on that closure", () => {
	const probe = {
		hostVersion: "0.3.0-rc.1",
		current: { sha: "a".repeat(40), status: "ok", code: "OK" },
		latestTag: { tag: "v1.3.3", sha: "b".repeat(40), status: "failed", code: "ERR_PACKAGE_PATH_NOT_EXPORTED" },
	};
	const refused = refuseEntrypoints(probe);
	assert.equal(refused.hostVersion, "0.3.0-rc.1", "the observed host stays visible for diagnosis");
	assert.deepEqual(refused.current, { sha: "a".repeat(40), status: "unavailable", code: "RUNTIME_CLOSURE_REJECTED" });
	assert.deepEqual(
		refused.latestTag,
		{ tag: "v1.3.3", sha: "b".repeat(40), status: "unavailable", code: "ERR_PACKAGE_PATH_NOT_EXPORTED" },
		"an earlier probe failure keeps its observed code but no longer claims attributable evidence",
	);
	const hostRefused = { ...probe, current: { ...probe.current, status: "unavailable", code: "HOST_VERSION_MISMATCH" } };
	assert.equal(refuseEntrypoints(hostRefused).current.code, "HOST_VERSION_MISMATCH", "the more specific host refusal is preserved");
});

test("entrypoint facts filed under a different source tag than the prepared identity are refused", () => {
	const probe = {
		hostVersion: "0.3.0-rc.1",
		current: { sha: "a".repeat(40), status: "ok", code: "OK" },
		latestTag: { tag: "v1.3.4", sha: "e".repeat(40), status: "ok", code: "OK" },
	};
	assert.strictEqual(alignProbeTag(probe, { tag: "v1.3.4", sha: "e".repeat(40) }), probe, "the prepared tag is returned unchanged");
	assert.deepEqual(
		alignProbeTag(probe, { tag: "v1.3.4", sha: "d".repeat(40) }).latestTag,
		{ tag: "v1.3.4", sha: "e".repeat(40), status: "unavailable", code: "PROBE_TAG_DRIFT" },
		"a tag moved after prepare keeps its observed sha for diagnosis but is not filed under the prepared identity",
	);
	assert.equal(alignProbeTag(probe, null).latestTag.code, "PROBE_TAG_DRIFT", "a tag that appeared after a no-tag prepare is not covered by the probe identity");
	assert.strictEqual(alignProbeTag(probe, undefined), probe, "a legacy plan without a prepared identity is not checked");
	const probeFailed = { ...probe, latestTag: { tag: null, sha: null, status: "unavailable", code: "PROBE_FAILED" } };
	assert.deepEqual(
		alignProbeTag(probeFailed, { tag: "v1.3.4", sha: "e".repeat(40) }).latestTag,
		{ tag: null, sha: null, status: "unavailable", code: "PROBE_FAILED" },
		"a probe that produced no fact at all keeps its own diagnostic instead of being called tag drift",
	);
});

test("a runner refusal before any test is a typed pre-boot refusal, never a business assertion", () => {
	const refused = classifyRunnerResult({
		status: 1,
		output: "DSH_TEST_RUNTIME_REJECTED: Candidate runtime mismatch: expected 0.3.0-rc.1, found 0.2.3-alpha.2\n",
	});
	assert.deepEqual(
		{ classification: refused.classification, reason: refused.reason },
		{ classification: "NOT_VERIFIED", reason: "test runtime rejected the installed closure" },
	);
	assert.equal(classifyRunnerResult({ status: 1, output: "Unsupported test runtime: 0.2.3-alpha.1\n" }).reason, "runner unsupported");
});

test("recognizes both the fixed-version and supportedVersions runner contracts", () => {
	assert.deepEqual(extractSupportedVersions('const version = "0.2.2-rc.1";'), ["0.2.2-rc.1"]);
	assert.deepEqual(extractSupportedVersions('const supportedVersions = new Set(["0.2.2-rc.1", "0.2.2-rc.2"]);'), ["0.2.2-rc.1", "0.2.2-rc.2"]);
	assert.deepEqual(extractSupportedVersions("const version = process.env.VERSION;"), []);
});

test("a zero-exit runner without executed-test evidence is never COMPATIBLE", () => {
	const footer = (over = {}) => Object.entries({ tests: 10, pass: 10, fail: 0, cancelled: 0, skipped: 0, todo: 0, ...over })
		.map(([label, value]) => `\u2139 ${label} ${value}`).join("\n") + "\n";
	/* Exit code 0 alone proves nothing: empty output, a zero-test run, and a
	 * fully-skipped run must all stay unverified instead of passing. */
	assert.equal(classifyRunnerResult({ status: 0, output: "" }).classification, "NOT_VERIFIED");
	assert.equal(classifyRunnerResult({ status: 0, output: footer({ tests: 0, pass: 0 }) }).classification, "NOT_VERIFIED");
	assert.equal(classifyRunnerResult({ status: 0, output: footer({ pass: 0, skipped: 10 }) }).classification, "NOT_VERIFIED");
	/* All-TODO is Node's recorded "not actually finished" state: zero real
	 * passes must never certify compatibility (review 2026-11-14). */
	assert.equal(classifyRunnerResult({ status: 0, output: footer({ pass: 0, todo: 10 }) }).classification, "NOT_VERIFIED");
	/* Cancelled, contradictory counters, and an incomplete footer are not evidence either. */
	assert.equal(classifyRunnerResult({ status: 0, output: footer({ cancelled: 2 }) }).classification, "NOT_VERIFIED");
	assert.equal(classifyRunnerResult({ status: 0, output: footer({ fail: 1 }) }).classification, "NOT_VERIFIED");
	assert.equal(classifyRunnerResult({ status: 0, output: "\u2139 tests 10\n\u2139 pass 10\n\u2139 fail 0\n\u2139 skipped 0\n" }).classification, "NOT_VERIFIED");
	const real = classifyRunnerResult({ status: 0, output: footer() });
	assert.equal(real.classification, "COMPATIBLE");
	assert.deepEqual(real.testSummary, { tests: 10, pass: 10, fail: 0, cancelled: 0, skipped: 0, todo: 0 });
	/* A plain failing suite (real TODO bodies stay todo-counted by Node and
	 * are already rejected above by pass===0): ordinary failures with an
	 * assertion trace are the product verdict path. */
	assert.equal(classifyRunnerResult({ status: 1, output: footer({ pass: 0, fail: 10, todo: 0 }) + "AssertionError [ERR_ASSERTION]: boom" }).classification, "INCOMPATIBLE");
	/* A module/entry load failure is an environment problem, not a product
	 * compatibility verdict. */
	assert.equal(classifyRunnerResult({ status: 1, output: "node:internal/modules/cjs/loader Error: Cannot find module 'x'" }).classification, "NOT_VERIFIED");
	assert.equal(classifyRunnerResult({ status: 1, output: "Error [ERR_MODULE_NOT_FOUND]: Cannot find module" }).classification, "NOT_VERIFIED");
});

/** Run a REAL node --test child process over a throwaway entry file and
 * classify its genuine spec output — no fabricated footers here. */
function classifyRealRun(t, entrySource) {
	const directory = temporary(t);
	const entry = join(directory, "entry.test.mjs");
	writeFileSync(entry, entrySource);
	/* Strip NODE_TEST_CONTEXT: nested under our own --test run, the child
	 * would otherwise enter the subtest protocol mode and exit 0 silently. */
	const childEnv = { ...process.env };
	delete childEnv.NODE_TEST_CONTEXT;
	const run = spawnSync(process.execPath, ["--test", "--test-reporter=spec", "--test-reporter-destination=stdout", entry], { encoding: "utf8", cwd: directory, env: childEnv });
	return { classification: classifyRunnerResult({ status: run.status, output: `${run.stdout ?? ""}${run.stderr ?? ""}` }).classification, output: `${run.stdout ?? ""}${run.stderr ?? ""}`, status: run.status };
}

test("a real load-failure entry is never attributed to the product, but real assertion failures are", t => {
	/* A missing local test dependency: node --test still prints a complete
	 * footer with fail=1 — the verdict must stay unverified, not INCOMPATIBLE. */
	const missing = classifyRealRun(t, "import \"./missing-local-dep.mjs\";\nimport test from \"node:test\";\ntest(\"loads\", () => {});\n");
	assert.equal(missing.status, 1);
	assert.match(missing.output, /Cannot find module|ERR_MODULE_NOT_FOUND/);
	assert.equal(missing.classification, "NOT_VERIFIED", "a dependency load failure is an environment fault, not a product verdict");

	/* A syntax error in the entry itself. */
	const syntax = classifyRealRun(t, "this is not valid javascript !!!\n");
	assert.equal(syntax.status, 1);
	assert.match(syntax.output, /SyntaxError/);
	assert.equal(syntax.classification, "NOT_VERIFIED");

	/* A genuine assertion failure stays INCOMPATIBLE even when its message
	 * text mentions a load-error keyword (review counterexample). */
	const assertion = classifyRealRun(t, "import assert from \"node:assert/strict\";\nimport test from \"node:test\";\ntest(\"fails\", () => { assert.fail(\"expected 'Cannot find module' to be absent\"); });\n");
	assert.equal(assertion.status, 1);
	assert.match(assertion.output, /AssertionError/);
	assert.equal(assertion.classification, "INCOMPATIBLE");

	/* A plain passing control on the same real path. */
	const passing = classifyRealRun(t, "import test from \"node:test\";\ntest(\"passes\", () => {});\n");
	assert.equal(passing.status, 0);
	assert.equal(passing.classification, "COMPATIBLE");
});

test("classifies unavailable packages, infrastructure failures, unsupported runners, and compatibility failures distinctly", () => {
	assert.deepEqual(classifyInstallFailure("npm ERR! code ETARGET\nnpm ERR! notarget No matching version found"), {
		classification: "NOT_VERIFIED",
		reason: "dependency version unavailable",
	});
	assert.deepEqual(classifyInstallFailure("npm ERR! code ECONNRESET"), {
		classification: "INFRA_ERROR",
		reason: "dependency resolution failed",
	});
	assert.deepEqual(classifyRunnerResult({ status: 1, output: "Unsupported test runtime: 0.2.2-rc.3" }), {
		classification: "NOT_VERIFIED",
		reason: "runner unsupported",
	});
	assert.deepEqual(classifyRunnerResult({ status: 1, output: "\u2716 direct child compaction [fail]\n  AssertionError [ERR_ASSERTION]: expected 2 to equal 3" }), {
		classification: "INCOMPATIBLE",
		reason: "stock compatibility suite failed",
	});
	/* A failure with neither an assertion trace nor a loader fault is not
	 * attributable: it must not become a compatibility claim. */
	assert.equal(classifyRunnerResult({ status: 1, output: "Error: something exploded" }).classification, "NOT_VERIFIED");
	assert.equal(classifyRunnerResult({ status: 1, output: "\u2716 odd [fail]\n  Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'x'" }).classification, "NOT_VERIFIED");
	/* Exit code 0 without a complete spec footer is not evidence: the same
	 * call now stays unverified instead of passing (2026-11-13 review). */
	assert.deepEqual(classifyRunnerResult({ status: 0, output: "tests 92\npass 92\nfail 0" }), {
		classification: "NOT_VERIFIED",
		reason: "runner produced no test evidence",
	});
	assert.deepEqual(classifyRunnerResult({ status: 0, output: "\u2139 tests 92\n\u2139 pass 92\n\u2139 fail 0\n\u2139 cancelled 0\n\u2139 skipped 0\n\u2139 todo 0\n" }), {
		classification: "COMPATIBLE",
		reason: "stock compatibility suite passed",
		testSummary: { tests: 92, pass: 92, fail: 0, cancelled: 0, skipped: 0, todo: 0 },
	});
});

test("a host that fails to assemble before the plugin is mounted is attributed to the host, never to the plugin, the runner, or a timeout", () => {
	/* The stock fixture announces the failing host row on one stable line once
	 * its own composition throws, before ../index.js is imported: the published
	 * Harness tree could not be composed, so nothing about this plugin ran
	 * (alpha.1's own dsh-typert-protocol reads a Context.root static that the
	 * Cordis 4.1.0 in its lock does not define). */
	const marker = 'DSH_HOST_ASSEMBLY_FAILED mount @deepseek-ai/dsh-llm: Error: cannot get property "undefined" without inject';
	const output = `${marker}\n✖ integration: live-window compaction of a real continuable subagent (650.0ms)\n`;
	assert.deepEqual(classifyRunnerResult({ status: 1, output }), {
		classification: "NOT_VERIFIED",
		reason: "upstream host failed to assemble before the plugin loaded",
	});
	/* A product assertion anywhere in the same run still wins: a real product
	 * failure must never hide behind a non-red host attribution. */
	assert.equal(classifyRunnerResult({ status: 1, output: `${output}✖ unit [fail]\n  AssertionError [ERR_ASSERTION]: expected 2 to equal 3` }).classification, "INCOMPATIBLE");
	/* The host row's own error may be an assertion. The fixture announces it
	 * and throws its HostAssemblyError instead, so neither the announcement
	 * line nor a frame under it is this plugin's evidence. */
	assert.deepEqual(classifyRunnerResult({ status: 1, output: 'DSH_HOST_ASSEMBLY_FAILED mount @deepseek-ai/dsh-llm: AssertionError [ERR_ASSERTION]: host config rejected\n    at new AssertionError (node:internal/assert/assertion_error:380:5)\n✖ integration: live-window compaction of a real continuable subagent (650.0ms)\n  Error [HostAssemblyError]: the stock host could not be assembled: mount @deepseek-ai/dsh-llm\n' }), {
		classification: "NOT_VERIFIED",
		reason: "upstream host failed to assemble before the plugin loaded",
	});
	/* The specific phase outranks the generic loader wording it may contain. */
	assert.equal(classifyRunnerResult({ status: 1, output: "DSH_HOST_ASSEMBLY_FAILED import @deepseek-ai/dsh-llm: Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: Package subpath './brand' is not defined" }).reason, "upstream host failed to assemble before the plugin loaded");
	/* Only the exact leading marker counts; prose that merely mentions it stays unattributed. */
	assert.equal(classifyRunnerResult({ status: 1, output: `  at DSH_HOST_ASSEMBLY_FAILED (fixture.mjs:1:1)\nError: something exploded` }).reason, "test failure origin could not be attributed");
});

test("a fixture listener leak is the fixture's own failure: INFRA_ERROR, never a verdict about the upstream version", () => {
	const leak = "DSH_FIXTURE_LISTENER_LEAK 1 fixture HTTP listener(s) outlived their test\n✖ test/integration.test.mjs (0.8355ms)\n  Error [FixtureListenerLeakError]: 1 fixture HTTP listener(s) outlived their test\n";
	/* The leak used to be reported with an AssertionError, which read as this plugin's. */
	assert.deepEqual(classifyRunnerResult({ status: 1, output: leak }), {
		classification: "INFRA_ERROR",
		reason: "test fixture leaked its HTTP listeners",
	});
	/* A run with a broken fixture is not evidence of anything, so the leak
	 * outranks a host announcement and a product assertion alike. INFRA_ERROR
	 * is never cached: the verdict returns by itself once the leak is fixed. */
	assert.equal(classifyRunnerResult({ status: 1, output: `DSH_HOST_ASSEMBLY_FAILED mount @deepseek-ai/dsh-llm: Error: cannot get property "undefined" without inject\n${leak}` }).classification, "INFRA_ERROR");
	assert.equal(classifyRunnerResult({ status: 1, output: `${leak}✖ unit [fail]\n  AssertionError [ERR_ASSERTION]: expected 2 to equal 3` }).classification, "INFRA_ERROR");
});

/** The real fixture under the real reporter, for the failures whose whole point is what the reporter prints. */
function classifyRealFixtureRun(t, entrySource) {
	return classifyRealRun(t, `import { ${entrySource.names} } from ${JSON.stringify(new URL("./runtime-fixture.mjs", import.meta.url).href)};\n${entrySource.body}`);
}

test("on the real reporter, a host row that fails with an assertion and a fixture leak are attributed to their source", t => {
	const hostAssertion = classifyRealFixtureRun(t, { names: "HostAssemblyError, reportHostAssemblyFailure", body: `import assert from "node:assert/strict";
import test from "node:test";
test("composition", () => {
	const failure = new assert.AssertionError({ message: "host config rejected" });
	reportHostAssemblyFailure("mount @deepseek-ai/dsh-llm", failure);
	throw new HostAssemblyError("mount @deepseek-ai/dsh-llm", failure);
});
` });
	assert.equal(hostAssertion.status, 1);
	/* The host's AssertionError is on the announcement line only; the test's own error names no assertion. */
	const hostVerdict = classifyRunnerResult({ status: hostAssertion.status, output: hostAssertion.output });
	assert.equal(hostVerdict.classification, "NOT_VERIFIED");
	assert.equal(hostVerdict.reason, "upstream host failed to assemble before the plugin loaded");
	/* The hook closes the leaked listener itself, so the child ends; what it
	 * leaves behind is its announcement and a typed error, never an assertion. */
	const leak = classifyRealFixtureRun(t, { names: "releaseLeakedFixtureListeners, trackFixtureListener", body: `import http from "node:http";
import test, { after } from "node:test";
test("leaves its listener open", async () => { await new Promise((resolve) => trackFixtureListener(http.createServer()).listen(0, "127.0.0.1", resolve)); });
after(releaseLeakedFixtureListeners);
` });
	assert.equal(leak.status, 1);
	assert.match(leak.output, /Error \[FixtureListenerLeakError\]: 1 fixture HTTP listener\(s\) outlived their test/);
	assert.doesNotMatch(leak.output, /AssertionError/);
	assert.deepEqual(classifyRunnerResult({ status: leak.status, output: leak.output }), {
		classification: "INFRA_ERROR",
		reason: "test fixture leaked its HTTP listeners",
	});
});

test("a real runner that announces a host-assembly failure settles NOT_VERIFIED and keeps the marker as its first failure", t => {
	const { directory, modules, env } = candidateFixture(t), report = join(directory, "report.json");
	/* The other four synthetic files still pass: unit-level plugin behavior is
	 * evidence, but it cannot certify a host whose composition never came up. */
	writeFileSync(join(directory, "test/integration.test.mjs"), `import test from "node:test";
console.error(${JSON.stringify('DSH_HOST_ASSEMBLY_FAILED mount @deepseek-ai/dsh-llm: Error: cannot get property "undefined" without inject')});
test("composition", () => { throw new Error('cannot get property "undefined" without inject'); });
`);
	const plan = join(directory, "plan.json");
	writeFileSync(plan, JSON.stringify({ version: "99.0.0-rc.1", runnerSupportsVersion: false, runnerSupportedVersions: ["0.2.2-rc.1"], dependenciesDirectory: dirname(modules), home: join(directory, "home"), dependencies: {} }));
	const result = spawnSync(process.execPath, [join(directory, "scripts/upstream-compat.mjs"), "run", "--plan", plan, "--report", report], { encoding: "utf8", env });
	assert.equal(result.status, 0, result.stderr);
	const verdict = JSON.parse(readFileSync(report, "utf8"));
	assert.equal(verdict.classification, "NOT_VERIFIED", result.stdout);
	assert.equal(verdict.reason, "upstream host failed to assemble before the plugin loaded");
	assert.equal(verdict.testExitCode, 1);
	assert.deepEqual(verdict.testSummary, { tests: 5, pass: 4, fail: 1, cancelled: 0, skipped: 0, todo: 0 });
	assert.equal(verdict.firstFailure, 'DSH_HOST_ASSEMBLY_FAILED mount @deepseek-ai/dsh-llm: Error: cannot get property "undefined" without inject');
	assert.equal(verdict.candidateRuntime, true);
});

/** The real CLI over the candidate fixture, with `integrationSource` as its composition test file. */
function runCandidate(t, integrationSource) {
	const { directory, modules, env } = candidateFixture(t), report = join(directory, "report.json");
	writeFileSync(join(directory, "test/integration.test.mjs"), integrationSource);
	const plan = join(directory, "plan.json");
	writeFileSync(plan, JSON.stringify({ version: "99.0.0-rc.1", runnerSupportsVersion: false, runnerSupportedVersions: ["0.2.2-rc.1"], dependenciesDirectory: dirname(modules), home: join(directory, "home"), dependencies: {} }));
	const result = spawnSync(process.execPath, [join(directory, "scripts/upstream-compat.mjs"), "run", "--plan", plan, "--report", report], { encoding: "utf8", env });
	assert.equal(result.status, 0, result.stderr);
	return { result, verdict: JSON.parse(readFileSync(report, "utf8")) };
}

test("a real runner that announces a host row's own assertion settles NOT_VERIFIED, the same as any other host failure", t => {
	const { result, verdict } = runCandidate(t, `import assert from "node:assert/strict";
import test from "node:test";
import { HostAssemblyError, reportHostAssemblyFailure } from "./runtime-fixture.mjs";
test("composition", () => {
	const failure = new assert.AssertionError({ message: "host config rejected" });
	reportHostAssemblyFailure("mount @deepseek-ai/dsh-llm", failure);
	throw new HostAssemblyError("mount @deepseek-ai/dsh-llm", failure);
});
`);
	assert.equal(verdict.classification, "NOT_VERIFIED", result.stdout);
	assert.equal(verdict.reason, "upstream host failed to assemble before the plugin loaded");
	assert.deepEqual(verdict.testSummary, { tests: 5, pass: 4, fail: 1, cancelled: 0, skipped: 0, todo: 0 });
	assert.equal(verdict.firstFailure, "DSH_HOST_ASSEMBLY_FAILED mount @deepseek-ai/dsh-llm: AssertionError [ERR_ASSERTION]: host config rejected");
});

test("a real runner with a leaked fixture listener settles INFRA_ERROR and keeps the leak line as its first failure", t => {
	const { result, verdict } = runCandidate(t, `import http from "node:http";
import test, { after } from "node:test";
import { releaseLeakedFixtureListeners, trackFixtureListener } from "./runtime-fixture.mjs";
test("leaves its listener open", async () => { await new Promise((resolve) => trackFixtureListener(http.createServer()).listen(0, "127.0.0.1", resolve)); });
after(releaseLeakedFixtureListeners);
`);
	assert.equal(verdict.classification, "INFRA_ERROR", result.stdout);
	assert.equal(verdict.reason, "test fixture leaked its HTTP listeners");
	assert.equal(verdict.testExitCode, 1);
	assert.equal(verdict.testSummary, undefined, "a run with a broken fixture is not recorded as test evidence");
	assert.equal(verdict.firstFailure, "DSH_FIXTURE_LISTENER_LEAK 1 fixture HTTP listener(s) outlived their test");
});

test("issue body records provenance, classification, first failure, and report link without executable HTML", () => {
	const body = renderIssueBody({
		classification: "INCOMPATIBLE",
		reason: "stock compatibility suite failed",
		tag: "dsh-v0.2.2-rc.3",
		version: "0.2.2-rc.3",
		commit: "38a6a5c965aa99ab525161efb7cc5cf1fe62fced",
		pluginSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		dependencyDigest: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		firstFailure: "<script>alert(1)</script>\nsecond line",
		runUrl: "https://github.com/08mamba24/dsh-subagent-compactor/actions/runs/123",
		fingerprint: "c".repeat(64),
	});
	assert.match(body, /INCOMPATIBLE/);
	assert.match(body, /38a6a5c965aa99ab525161efb7cc5cf1fe62fced/);
	assert.match(body, /actions\/runs\/123/);
	assert.doesNotMatch(body, /<script>/);
	assert.match(body, /alert\(1\)/);
	assert.match(body, /upstream-compat-fingerprint:c{64}/);
});

test("discovery CLI emits a GitHub matrix from fixtures without network access", t => {
	const directory = temporary(t);
	const releasesPath = join(directory, "releases.json"), tagsPath = join(directory, "tags.json");
	const output = join(directory, "discovery.json"), githubOutput = join(directory, "github-output.txt");
	writeFileSync(releasesPath, JSON.stringify(releases));
	writeFileSync(tagsPath, JSON.stringify(tags));
	const result = spawnSync(process.execPath, [
		join(repository, "scripts/discover-upstream.mjs"),
		"--releases-file", releasesPath,
		"--tags-file", tagsPath,
		"--limit", "3",
		"--output", output,
		"--github-output", githubOutput,
	], { encoding: "utf8", cwd: repository });
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(readFileSync(output, "utf8")).candidates.map(item => item.tag), ["dsh-v0.2.2-rc.3", "dsh-v0.2.2-rc.1"]);
	const values = Object.fromEntries(readFileSync(githubOutput, "utf8").trim().split("\n").map(line => {
		const at = line.indexOf("=");
		return [line.slice(0, at), line.slice(at + 1)];
	}));
	assert.equal(values.has_candidates, "true");
	assert.deepEqual(JSON.parse(values.matrix).include.map(item => item.commit), [
		"38a6a5c965aa99ab525161efb7cc5cf1fe62fced",
		"66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db",
	]);
});

test("aggregate CLI preserves NOT_VERIFIED as a distinct non-compatible result", t => {
	const directory = temporary(t), reports = join(directory, "reports");
	for (const [name, classification, reason] of [
		["rc1", "COMPATIBLE", "stock compatibility suite passed"],
		["rc3", "NOT_VERIFIED", "runner unsupported"],
		["rc4", "SKIPPED", "combination already tested"],
	]) {
		const target = join(reports, name, "report.json");
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, JSON.stringify({ tag: `dsh-v0.2.2-${name}`, commit: "a".repeat(40), classification, reason, ...(classification === "SKIPPED" ? { previousClassification: "INCOMPATIBLE" } : {}) }));
	}
	/* One report exercises the typed fields; the other two predate them and
	 * must be normalized to explicit `unknown`/`unavailable`, never dropped. */
	const typed = join(reports, "rc1", "report.json");
	const typedReport = JSON.parse(readFileSync(typed, "utf8"));
	writeFileSync(typed, JSON.stringify({
		...typedReport,
		pluginSha: "b".repeat(40),
		stage: "business-assertions",
		entrypoints: {
			current: { sha: "b".repeat(40), status: "ok", code: "OK" },
			latestTag: { tag: "v1.3.3", sha: "c".repeat(40), status: "failed", code: "ERR_PACKAGE_PATH_NOT_EXPORTED" },
		},
	}));
	const output = join(directory, "summary.json"), markdown = join(directory, "summary.md"), githubOutput = join(directory, "github-output.txt");
	const result = spawnSync(process.execPath, [
		join(repository, "scripts/upstream-compat.mjs"), "aggregate",
		"--reports-directory", reports,
		"--output", output,
		"--markdown", markdown,
		"--github-output", githubOutput,
	], { encoding: "utf8", cwd: repository });
	assert.equal(result.status, 0, result.stderr);
	const aggregate = JSON.parse(readFileSync(output, "utf8"));
	assert.deepEqual(aggregate.counts, { COMPATIBLE: 1, NOT_VERIFIED: 1, SKIPPED: 1 });
	assert.deepEqual(aggregate.effectiveCounts, { COMPATIBLE: 1, NOT_VERIFIED: 1, INCOMPATIBLE: 1 });
	assert.match(readFileSync(markdown, "utf8"), /NOT_VERIFIED.*runner unsupported/);
	assert.match(readFileSync(githubOutput, "utf8"), /has_not_verified=true/);
	/* The gate flag reads the EFFECTIVE verdict: this run skipped a target
	 * whose cached verdict was INCOMPATIBLE, so the gate must stay red. */
	assert.match(readFileSync(githubOutput, "utf8"), /has_incompatible=true/);
	assert.match(readFileSync(githubOutput, "utf8"), /skipped_count=1/);
	const byTag = Object.fromEntries(aggregate.reports.map(report => [report.tag, report]));
	assert.equal(byTag["dsh-v0.2.2-rc1"].stage, "business-assertions");
	assert.deepEqual(byTag["dsh-v0.2.2-rc1"].entrypoints, {
		current: { sha: "b".repeat(40), status: "ok", code: "OK" },
		latestTag: { tag: "v1.3.3", sha: "c".repeat(40), status: "failed", code: "ERR_PACKAGE_PATH_NOT_EXPORTED" },
	});
	assert.equal(byTag["dsh-v0.2.2-rc3"].stage, "unknown", "an older report must not invent a stage");
	assert.deepEqual(byTag["dsh-v0.2.2-rc3"].entrypoints, {
		current: { sha: null, status: "unavailable", code: "UNRECORDED" },
		latestTag: { tag: null, sha: null, status: "unavailable", code: "UNRECORDED" },
	});
});

test("aggregate keeps the host the entrypoint probe actually read", t => {
	const directory = temporary(t), reports = join(directory, "reports");
	writeReport(reports, "mismatch", {
		tag: "dsh-v0.2.2-rc1", version: "0.2.2-rc1", commit: "a".repeat(40), pluginSha: "b".repeat(40),
		classification: "NOT_VERIFIED", reason: "test runtime rejected the installed closure", stage: "test-framework",
		entrypoints: {
			hostVersion: "0.2.3-alpha.2",
			current: { sha: "b".repeat(40), status: "unavailable", code: "HOST_VERSION_MISMATCH" },
			latestTag: { tag: "v1.3.3", sha: "c".repeat(40), status: "unavailable", code: "HOST_VERSION_MISMATCH" },
		},
	});
	/* A report written before hostVersion existed must not gain one: the
	 * aggregate carries what the probe recorded, it never invents a host. */
	writeReport(reports, "legacy", {
		tag: "dsh-v0.2.2-rc2", version: "0.2.2-rc2", commit: "d".repeat(40), pluginSha: "b".repeat(40),
		classification: "NOT_VERIFIED", reason: "runner unsupported",
		entrypoints: {
			current: { sha: "b".repeat(40), status: "ok", code: "OK" },
			latestTag: { tag: "v1.3.3", sha: "c".repeat(40), status: "ok", code: "OK" },
		},
	});
	const output = join(directory, "summary.json");
	const result = spawnSync(process.execPath, [
		join(repository, "scripts/upstream-compat.mjs"), "aggregate",
		"--reports-directory", reports,
		"--output", output,
		"--markdown", join(directory, "summary.md"),
	], { encoding: "utf8", cwd: repository });
	assert.equal(result.status, 0, result.stderr);
	const byTag = Object.fromEntries(JSON.parse(readFileSync(output, "utf8")).reports.map(report => [report.tag, report]));
	assert.equal(byTag["dsh-v0.2.2-rc1"].entrypoints.hostVersion, "0.2.3-alpha.2");
	assert.equal(byTag["dsh-v0.2.2-rc1"].entrypoints.current.code, "HOST_VERSION_MISMATCH");
	assert.equal("hostVersion" in byTag["dsh-v0.2.2-rc2"].entrypoints, false, "a report that recorded no host must not gain one");
});

test("prepare CLI uses the exact stock host closure and records runner support", t => {
	const directory = temporary(t), bin = join(directory, "bin");
	mkdirSync(bin);
	const fakeNpm = join(bin, "npm");
	writeFileSync(fakeNpm, "#!/bin/sh\nprintf '%s\\n' '{\"lockfileVersion\":3,\"packages\":{}}' > package-lock.json\n");
	chmodSync(fakeNpm, 0o755);
	for (const [version, expected] of [["0.2.2-rc.1", true], ["0.2.2-rc.5", true], ["0.3.0-rc.1", true], ["0.2.3-alpha.2", false], ["99.0.0-rc.1", false]]) {
		const scratch = join(directory, version), report = join(scratch, "report.json");
		const result = spawnSync(process.execPath, [
			join(repository, "scripts/upstream-compat.mjs"), "prepare",
			"--version", version,
			"--tag", `dsh-v${version}`,
			"--commit", "a".repeat(40),
			"--plugin-sha", "b".repeat(40),
			"--scratch", scratch,
			"--report", report,
		], { encoding: "utf8", cwd: repository, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
		assert.equal(result.status, 0, result.stderr);
		const plan = JSON.parse(readFileSync(join(scratch, "plan.json"), "utf8"));
		assert.deepEqual(plan.dependencies, { "@deepseek-ai/dsh": version }, "the candidate host must select its own vendor versions instead of mixing old devDependencies");
		assert.deepEqual(plan.runnerSupportedVersions, ["0.2.2-rc.1", "0.2.2-rc.2", "0.2.2-rc.3", "0.2.2-rc.4", "0.2.2-rc.5", "0.3.0-rc.1"]);
		assert.equal(plan.runnerSupportsVersion, expected);
	}
});

/** A synthetic future package tree exercises the wrapper, not Harness compatibility. */
function candidateFixture(t) {
	const directory = temporary(t), modules = join(directory, "dependencies/node_modules");
	for (const part of ["scripts/lib", "test", "bin", "home"]) mkdirSync(join(directory, part), { recursive: true });
	for (const file of ["scripts/test-installed-runtime.mjs", "scripts/upstream-compat.mjs", "scripts/lib/upstream-compat-core.mjs", "scripts/lib/plugin-tags.mjs", "scripts/probe-entrypoints.mjs"])
		copyFileSync(join(repository, file), join(directory, file));
	writeFileSync(join(directory, "package.json"), JSON.stringify({ type: "module" }));
	writeFileSync(join(directory, "index.js"), "");
	// The real fixture: the synthetic composition tests announce failures with its own error types.
	copyFileSync(join(repository, "test/runtime-fixture.mjs"), join(directory, "test/runtime-fixture.mjs"));
	for (const name of ["authorization", "unit", "batch", "integration", "preset-integration"])
		writeFileSync(join(directory, `test/${name}.test.mjs`), 'import test from "node:test"; test("synthetic runner probe", () => {});\n');
	const pkg = JSON.parse(readFileSync(join(repository, "package.json"), "utf8"));
	for (const name of Object.keys(pkg.devDependencies)) {
		const path = join(modules, name);
		mkdirSync(path, { recursive: true });
		writeFileSync(join(path, "package.json"), JSON.stringify({ name, version: name.startsWith("@deepseek-ai/dsh-") ? "99.0.0-rc.1" : "1.0.0" }));
	}
	writeFileSync(join(directory, "bin/npm"), "#!/bin/sh\nexit 0\n");
	chmodSync(join(directory, "bin/npm"), 0o755);
	return { directory, modules, env: { ...process.env, PATH: `${join(directory, "bin")}:${process.env.PATH}`, NODE_TEST_CONTEXT: undefined } };
}

test("candidate mode runs a future runtime while the fixed runner still rejects it and mismatched packages", t => {
	const { directory, modules, env } = candidateFixture(t);
	const entry = join(directory, "scripts/test-installed-runtime.mjs"), args = [entry, "--modules", modules];
	const fixed = spawnSync(process.execPath, args, { encoding: "utf8", env });
	assert.equal(fixed.status, 1);
	assert.match(fixed.stderr, /Unsupported test runtime: 99\.0\.0-rc\.1/);
	const candidate = spawnSync(process.execPath, [...args, "--candidate-version", "99.0.0-rc.1"], { encoding: "utf8", env });
	assert.equal(candidate.status, 0, candidate.stderr);
	assert.match(candidate.stdout, /tests 5/);
	const mismatched = spawnSync(process.execPath, [...args, "--candidate-version", "99.0.0-rc.2"], { encoding: "utf8", env });
	assert.equal(mismatched.status, 1);
	assert.match(mismatched.stderr, /Candidate runtime mismatch/);
	writeFileSync(join(modules, "@deepseek-ai/dsh-agent/package.json"), JSON.stringify({ name: "@deepseek-ai/dsh-agent", version: "99.0.0-rc.2" }));
	const mixed = spawnSync(process.execPath, [...args, "--candidate-version", "99.0.0-rc.1"], { encoding: "utf8", env });
	assert.equal(mixed.status, 1);
	assert.match(mixed.stderr, /expected 99\.0\.0-rc\.1, found 99\.0\.0-rc\.2/);
});

test("the watcher executes an unknown candidate instead of stopping at the baseline allowlist", t => {
	const { directory, modules, env } = candidateFixture(t), report = join(directory, "report.json");
	const plan = join(directory, "plan.json");
	writeFileSync(plan, JSON.stringify({ version: "99.0.0-rc.1", runnerSupportsVersion: false, runnerSupportedVersions: ["0.2.2-rc.1"], dependenciesDirectory: dirname(modules), home: join(directory, "home"), dependencies: {} }));
	const result = spawnSync(process.execPath, [join(directory, "scripts/upstream-compat.mjs"), "run", "--plan", plan, "--report", report], { encoding: "utf8", env });
	assert.equal(result.status, 0, result.stderr);
	const verdict = JSON.parse(readFileSync(report, "utf8"));
	assert.equal(verdict.classification, "COMPATIBLE", result.stdout);
	assert.equal(verdict.testSummary.pass, 5, "real node --test bodies ran in the synthetic fixture");
});

function gitIn(directory, ...args) {
	const result = spawnSync("git", ["-C", directory, ...args], { encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	return result.stdout.trim();
}

/**
 * The same synthetic tree, but a real Git repository with a tagged source
 * history, a lock-writing npm stub, and the root host package `prepare`
 * installs. This lets the real `prepare`/`run`/`inspect` path read and
 * re-read the newest source tag instead of asserting around it.
 */
function taggedCandidateFixture(t) {
	const fixture = candidateFixture(t), { directory, modules } = fixture;
	mkdirSync(join(modules, "@deepseek-ai/dsh"), { recursive: true });
	writeFileSync(join(modules, "@deepseek-ai/dsh/package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", version: "99.0.0-rc.1" }));
	writeFileSync(join(directory, "bin/npm"), "#!/bin/sh\nprintf '%s\\n' '{\"lockfileVersion\":3,\"packages\":{}}' > package-lock.json\n");
	chmodSync(join(directory, "bin/npm"), 0o755);
	gitIn(directory, "init", "--quiet");
	gitIn(directory, "config", "user.email", "test@example.invalid");
	gitIn(directory, "config", "user.name", "Test");
	gitIn(directory, "add", "package.json", "index.js");
	gitIn(directory, "commit", "--quiet", "-m", "plugin source");
	gitIn(directory, "tag", "v1.3.3");
	return fixture;
}

test("a new plugin source tag invalidates the cached entrypoint facts without moving the combination", t => {
	const { directory, env } = taggedCandidateFixture(t);
	const prepare = (report, output) => spawnSync(process.execPath, [
		join(directory, "scripts/upstream-compat.mjs"), "prepare",
		"--version", "99.0.0-rc.1",
		"--tag", "dsh-v99.0.0-rc.1",
		"--commit", "a".repeat(40),
		"--plugin-sha", "b".repeat(40),
		"--scratch", directory,
		"--report", report,
		"--github-output", output,
	], { encoding: "utf8", cwd: directory, env });
	const run = (report) => spawnSync(process.execPath, [join(directory, "scripts/upstream-compat.mjs"), "run", "--plan", join(directory, "plan.json"), "--report", report], { encoding: "utf8", cwd: directory, env });
	const firstPrepare = prepare(join(directory, "prepare-1.json"), join(directory, "prepare-1.out"));
	assert.equal(firstPrepare.status, 0, firstPrepare.stderr);
	const firstPlan = JSON.parse(readFileSync(join(directory, "plan.json"), "utf8"));
	assert.deepEqual(firstPlan.probeTag, { tag: "v1.3.3", sha: gitIn(directory, "rev-parse", "v1.3.3^{commit}") });
	assert.match(firstPlan.probeDigest, /^[a-f0-9]{64}$/);

	const firstReportPath = join(directory, "report-1.json");
	const firstRun = run(firstReportPath);
	assert.equal(firstRun.status, 0, firstRun.stderr);
	const firstReport = JSON.parse(readFileSync(firstReportPath, "utf8"));
	const firstSourceCommit = gitIn(directory, "rev-parse", "HEAD");
	assert.equal(firstReport.classification, "COMPATIBLE", firstRun.stdout);
	assert.equal(firstReport.probeDigest, firstPlan.probeDigest);
	assert.equal(firstReport.comboDigest, firstPlan.comboDigest);
	assert.deepEqual(
		{ tag: firstReport.entrypoints.latestTag.tag, sha: firstReport.entrypoints.latestTag.sha, status: firstReport.entrypoints.latestTag.status },
		{ tag: "v1.3.3", sha: firstSourceCommit, status: "ok" },
	);

	const cache = join(directory, "cache");
	mkdirSync(cache, { recursive: true });
	copyFileSync(firstReportPath, join(cache, "report.json"));
	let inspected = 0;
	const inspect = (probeDigest) => {
		const output = join(directory, `inspect-${inspected++}.txt`);
		const result = spawnSync(process.execPath, [
			join(directory, "scripts/upstream-compat.mjs"), "inspect",
			"--cache-directory", cache,
			"--combo-digest", firstPlan.comboDigest,
			"--probe-digest", probeDigest,
			"--github-output", output,
		], { encoding: "utf8", cwd: directory });
		assert.equal(result.status, 0, result.stderr);
		return readFileSync(output, "utf8");
	};
	assert.match(inspect(firstPlan.probeDigest), /skip=true/);
	const legacy = JSON.parse(readFileSync(join(cache, "report.json"), "utf8"));
	delete legacy.probeDigest;
	writeFileSync(join(cache, "report.json"), JSON.stringify(legacy));
	assert.match(inspect(firstPlan.probeDigest), /skip=false/, "a legacy cache entry without the probe identity is not reused");
	copyFileSync(firstReportPath, join(cache, "report.json"));

	/* A new tag on the existing source commit: the checkout, the Harness
	 * target, the lock and the runner are unchanged, so the business
	 * combination keeps its digest. The probe facts for v1.3.3 must not answer
	 * for v1.3.4. */
	gitIn(directory, "tag", "v1.3.4", firstSourceCommit);
	const addedPrepare = prepare(join(directory, "prepare-added.json"), join(directory, "prepare-added.out"));
	assert.equal(addedPrepare.status, 0, addedPrepare.stderr);
	const addedPlan = JSON.parse(readFileSync(join(directory, "plan.json"), "utf8"));
	assert.equal(addedPlan.comboDigest, firstPlan.comboDigest, "a new source tag must not change the business combination");
	assert.notEqual(addedPlan.probeDigest, firstPlan.probeDigest, "the probe identity follows the newest source tag");
	assert.deepEqual(addedPlan.probeTag, { tag: "v1.3.4", sha: firstSourceCommit });
	assert.match(inspect(addedPlan.probeDigest), /skip=false/, "the v1.3.3 report must not supply v1.3.4 entrypoint facts");

	const addedReportPath = join(directory, "report-added.json");
	const addedRun = run(addedReportPath);
	assert.equal(addedRun.status, 0, addedRun.stderr);
	const addedReport = JSON.parse(readFileSync(addedReportPath, "utf8"));
	assert.equal(addedReport.entrypoints.latestTag.tag, "v1.3.4");
	assert.equal(addedReport.probeDigest, addedPlan.probeDigest);
	assert.equal(addedReport.comboDigest, firstPlan.comboDigest);

	/* The same tag moved to another commit with an identical tree: the working
	 * tree, lock and runner digest stay the same, only the tag's commit moves. */
	gitIn(directory, "commit", "--allow-empty", "--quiet", "-m", "retag target with the same tree");
	const retagTarget = gitIn(directory, "rev-parse", "HEAD");
	gitIn(directory, "checkout", "--quiet", firstSourceCommit);
	gitIn(directory, "tag", "-f", "v1.3.4", retagTarget);
	const movedPrepare = prepare(join(directory, "prepare-moved.json"), join(directory, "prepare-moved.out"));
	assert.equal(movedPrepare.status, 0, movedPrepare.stderr);
	const movedPlan = JSON.parse(readFileSync(join(directory, "plan.json"), "utf8"));
	assert.equal(movedPlan.comboDigest, firstPlan.comboDigest, "moving a source tag must not change the business combination");
	assert.notEqual(movedPlan.probeDigest, addedPlan.probeDigest, "moving a source tag must invalidate the probe facts");
	assert.deepEqual(movedPlan.probeTag, { tag: "v1.3.4", sha: retagTarget });
	assert.match(inspect(movedPlan.probeDigest), /skip=false/, "the old tag commit must not answer for the moved tag");
});

test("a probe on a different installed host is unavailable evidence for the planned version", t => {
	const { directory, modules, env } = taggedCandidateFixture(t);
	const plan = join(directory, "mismatch-plan.json"), report = join(directory, "mismatch-report.json");
	writeFileSync(plan, JSON.stringify({
		tag: "dsh-v99.0.0-rc.2", version: "99.0.0-rc.2", commit: "a".repeat(40), pluginSha: "b".repeat(40),
		runnerSupportsVersion: false, runnerSupportedVersions: ["0.2.2-rc.1"],
		dependenciesDirectory: dirname(modules), home: join(directory, "home"), dependencies: {},
	}));
	const result = spawnSync(process.execPath, [join(directory, "scripts/upstream-compat.mjs"), "run", "--plan", plan, "--report", report], { encoding: "utf8", cwd: directory, env });
	assert.equal(result.status, 0, result.stderr);
	const verdict = JSON.parse(readFileSync(report, "utf8"));
	assert.equal(verdict.classification, "NOT_VERIFIED");
	assert.equal(verdict.reason, "test runtime rejected the installed closure");
	assert.equal(verdict.stage, "test-framework", "a refusal before boot is never a business-assertion failure");
	assert.match(verdict.firstFailure, /DSH_TEST_RUNTIME_REJECTED/, "the refusal is the report's first failure");
	assert.equal(verdict.entrypoints.hostVersion, "99.0.0-rc.1", "the actual host stays visible for diagnosis");
	for (const key of ["current", "latestTag"]) {
		assert.equal(verdict.entrypoints[key].status, "unavailable", `${key} must not claim ENTRY_LOAD_OK on an unplanned host`);
		assert.equal(verdict.entrypoints[key].code, "HOST_VERSION_MISMATCH");
	}
	assert.equal(verdict.entrypoints.latestTag.tag, "v1.3.3", "the probed tag stays visible even when the facts are refused");
});

test("a closure refused after a matching-host probe withdraws the entrypoint facts", t => {
	const { directory, modules, env } = taggedCandidateFixture(t);
	/* The host root matches the planned version, so `alignEntrypoints` keeps
	 * the probe's ENTRY_LOAD_OK; the refusal comes from a required dependency
	 * whose version disagrees with that root. This is the mixed closure from
	 * the #102 replay that still claimed `currentEntrypoint ENTRY_LOAD_OK`. */
	writeFileSync(join(modules, "@deepseek-ai/dsh-llm/package.json"), JSON.stringify({ name: "@deepseek-ai/dsh-llm", version: "0.2.2-rc.5" }));
	const prepare = spawnSync(process.execPath, [
		join(directory, "scripts/upstream-compat.mjs"), "prepare",
		"--version", "99.0.0-rc.1",
		"--tag", "dsh-v99.0.0-rc.1",
		"--commit", "a".repeat(40),
		"--plugin-sha", "b".repeat(40),
		"--scratch", directory,
		"--report", join(directory, "prepare-mixed.json"),
	], { encoding: "utf8", cwd: directory, env });
	assert.equal(prepare.status, 0, prepare.stderr);
	const report = join(directory, "mixed-report.json");
	const result = spawnSync(process.execPath, [join(directory, "scripts/upstream-compat.mjs"), "run", "--plan", join(directory, "plan.json"), "--report", report], { encoding: "utf8", cwd: directory, env });
	assert.equal(result.status, 0, result.stderr);
	const verdict = JSON.parse(readFileSync(report, "utf8"));
	assert.equal(verdict.classification, "NOT_VERIFIED", result.stdout);
	assert.equal(verdict.reason, "test runtime rejected the installed closure");
	assert.equal(verdict.stage, "test-framework");
	assert.match(verdict.firstFailure, /DSH_TEST_RUNTIME_REJECTED: @deepseek-ai\/dsh-llm: expected 99\.0\.0-rc\.1, found 0\.2\.2-rc\.5/);
	assert.equal(verdict.entrypoints.hostVersion, "99.0.0-rc.1", "the host root matches the plan, so only the closure check can catch this");
	assert.equal(verdict.entrypoints.current.status, "unavailable", "a probe that ran on a refused closure is never ENTRY_LOAD_OK evidence");
	assert.equal(verdict.entrypoints.current.code, "RUNTIME_CLOSURE_REJECTED");
	assert.equal(verdict.entrypoints.latestTag.code, "RUNTIME_CLOSURE_REJECTED", "the tag probe ran against the same refused closure");
});

test("a source tag moved between prepare and run withdraws the latest-tag probe facts", t => {
	const { directory, env } = taggedCandidateFixture(t);
	const prepare = spawnSync(process.execPath, [
		join(directory, "scripts/upstream-compat.mjs"), "prepare",
		"--version", "99.0.0-rc.1",
		"--tag", "dsh-v99.0.0-rc.1",
		"--commit", "a".repeat(40),
		"--plugin-sha", "b".repeat(40),
		"--scratch", directory,
		"--report", join(directory, "prepare.json"),
	], { encoding: "utf8", cwd: directory, env });
	assert.equal(prepare.status, 0, prepare.stderr);
	const planned = JSON.parse(readFileSync(join(directory, "plan.json"), "utf8"));
	assert.equal(planned.probeTag.tag, "v1.3.3");
	/* Move the tag without moving HEAD: prepare keyed the report to the old
	 * commit, so the run's probe must not file the new commit's facts under
	 * that same probe identity. */
	gitIn(directory, "commit", "--allow-empty", "--quiet", "-m", "retag target");
	const retagTarget = gitIn(directory, "rev-parse", "HEAD");
	gitIn(directory, "checkout", "--quiet", planned.probeTag.sha);
	gitIn(directory, "tag", "-f", "v1.3.3", retagTarget);
	const report = join(directory, "drift-report.json");
	const result = spawnSync(process.execPath, [join(directory, "scripts/upstream-compat.mjs"), "run", "--plan", join(directory, "plan.json"), "--report", report], { encoding: "utf8", cwd: directory, env });
	assert.equal(result.status, 0, result.stderr);
	const verdict = JSON.parse(readFileSync(report, "utf8"));
	assert.equal(verdict.classification, "COMPATIBLE", result.stdout);
	assert.equal(verdict.entrypoints.current.status, "ok", "the checkout itself is unchanged and stays attributable");
	assert.deepEqual(
		verdict.entrypoints.latestTag,
		{ tag: "v1.3.3", sha: retagTarget, status: "unavailable", code: "PROBE_TAG_DRIFT" },
		"a tag moved after prepare keeps its observed commit for diagnosis, but is not filed under the prepared probe identity",
	);
});

test("a hung runtime settles an infrastructure report and stops descendants before the job deadline", async t => {
	const { directory, modules, env } = candidateFixture(t);
	const heartbeat = join(directory, "heartbeat"), pidFile = join(directory, "runner-pid");
	const nested = `import { appendFileSync } from "node:fs"; setInterval(() => appendFileSync(${JSON.stringify(heartbeat)}, "."), 20);`;
	writeFileSync(join(directory, "scripts/test-installed-runtime.mjs"), `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); console.error("Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: fixture export removed"); console.log("runtime fixture started"); spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(nested)}], { stdio: "inherit" }); setInterval(() => {}, 1000);\n`);
	const report = join(directory, "report.json"), plan = join(directory, "plan.json");
	const identity = { tag: "dsh-v99.0.0-rc.1", version: "99.0.0-rc.1", commit: "a".repeat(40), pluginSha: "b".repeat(40) };
	writeFileSync(plan, JSON.stringify({ ...identity, runnerSupportsVersion: false, dependenciesDirectory: dirname(modules), home: join(directory, "home"), dependencies: {} }));
	writeFileSync(report, JSON.stringify({ ...identity, classification: "PREPARED" }));
	const child = spawn(process.execPath, [join(directory, "scripts/upstream-compat.mjs"), "run", "--plan", plan, "--report", report, "--timeout-ms", "600"], { env, detached: process.platform !== "win32" });
	let output = "", guardExpired = false;
	child.stdout.on("data", chunk => output += chunk);
	child.stderr.on("data", chunk => output += chunk);
	const stop = pid => { try { process.platform === "win32" ? process.kill(pid, "SIGKILL") : process.kill(-pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; } };
	t.after(() => { stop(child.pid); try { stop(Number(readFileSync(pidFile, "utf8"))); } catch (error) { if (error.code !== "ENOENT") throw error; } });
	const guard = setTimeout(() => { guardExpired = true; stop(child.pid); }, 5000);
	await new Promise((resolve, reject) => { child.on("close", resolve); child.on("error", reject); }).finally(() => clearTimeout(guard));
	const verdict = JSON.parse(readFileSync(report, "utf8"));
	assert.equal(verdict.classification, "INFRA_ERROR", "a runtime deadline must settle INFRA_ERROR instead of leaving PREPARED");
	assert.equal(guardExpired, false, "the command must finish before the outer job guard");
	assert.match(verdict.reason, /timed out/);
	assert.match(verdict.firstFailure, /ERR_PACKAGE_PATH_NOT_EXPORTED/, "keep the original loader diagnostic ahead of the later timeout");
	assert.match(output, /runtime fixture started/, "partial runtime output must survive the timeout");
	assert.match(verdict.outputTail, /runtime fixture started/);
	assert.equal(verdict.pluginSha, identity.pluginSha);
	const before = readFileSync(heartbeat, "utf8");
	await new Promise(resolve => setTimeout(resolve, 100));
	assert.equal(readFileSync(heartbeat, "utf8"), before, "the descendant must stop writing after the timed-out runtime settles");
});

function workflowJobs() {
	const source = readFileSync(join(repository, ".github/workflows/upstream-compat.yml"), "utf8").split("\njobs:\n")[1];
	const headers = [...source.matchAll(/^  ([\w-]+):\s*$/gm)];
	return Object.fromEntries(headers.map((header, index) => {
		const block = source.slice(header.index, headers[index + 1]?.index);
		return [header[1], {
			needs: (/^    needs: (.+)$/m.exec(block)?.[1] ?? "").replace(/[\[\]\s]/g, "").split(",").filter(Boolean),
			condition: /^    if: (.+)$/m.exec(block)?.[1] ?? "true",
			minutes: Number(/^    timeout-minutes: (\d+)$/m.exec(block)?.[1]),
		}];
	}));
}

for (const outcome of ["failure", "cancelled"]) {
	test(`the ${outcome} dependency chain can reach notification while permission gates remain closed elsewhere`, () => {
		const jobs = workflowJobs();
		const results = { discover: "success", compatibility: outcome, aggregate: "success" };
		const parents = id => jobs[id].needs.flatMap(parent => [parent, ...parents(parent)]);
		const ready = (id, { event = "workflow_dispatch", ref = "refs/heads/main", notify = true, candidates = "true", aggregate = "success" } = {}) => {
			const states = { ...results, aggregate };
			const success = () => parents(id).every(parent => states[parent] === "success");
			const condition = jobs[id].condition;
			// Model GitHub's documented implicit success() and transitive needs rule.
			// This evaluates the actual job expression; it is not a hosted Actions run.
			if (!/\b(?:always|success|failure|cancelled)\s*\(/.test(condition) && !success()) return false;
			const needs = Object.fromEntries(jobs[id].needs.map(parent => [parent, { result: states[parent], outputs: { has_candidates: candidates } }]));
			return Function("always", "success", "failure", "cancelled", "github", "inputs", "needs", `return (${condition});`)(
				() => true, success, () => parents(id).some(parent => states[parent] === "failure"), () => parents(id).some(parent => states[parent] === "cancelled"),
				{ event_name: event, ref }, { notify }, needs,
			);
		};
		assert.equal(ready("aggregate"), true, "aggregate can finish after the compatibility ancestor fails");
		assert.equal(ready("notify"), true, "a successful aggregate must still deliver the failed ancestor's alert");
		assert.equal(ready("notify", { event: "schedule", notify: false }), true);
		for (const blocked of [{ event: "pull_request" }, { ref: "refs/heads/feature" }, { notify: false }, { candidates: "false" }, { aggregate: "failure" }])
			assert.equal(ready("notify", blocked), false, JSON.stringify(blocked));
	});
}

test("slow prepare and install leave a hung runtime enough time to settle before the shared job limit", t => {
	const { directory, env } = candidateFixture(t);
	const entry = join(directory, "scripts/upstream-compat.mjs"), source = readFileSync(entry, "utf8");
	const minutes = [...source.matchAll(/commandTimeout\(args, (\d+) \* 60_000\)/g)].map(match => Number(match[1]));
	assert.equal(minutes.length, 3, "prepare, install and runtime share one compatibility job");
	const scale = 600, jobLimit = workflowJobs().compatibility.minutes * scale;
	// Scale only the three production constants in a copied CLI. Exercise its real
	// serial prepare/install/run/report path without adding production test knobs.
	writeFileSync(entry, source.replace(/commandTimeout\(args, (\d+) \* 60_000\)/g, (_, value) => `commandTimeout(args, ${Number(value) * scale})`));
	writeFileSync(join(directory, "package.json"), JSON.stringify({ type: "module", devDependencies: {} }));
	writeFileSync(join(directory, "bin/npm"), `#!${process.execPath}
import { mkdirSync, writeFileSync } from "node:fs";
const prepare = process.argv.includes("--package-lock-only");
setTimeout(() => {
  if (prepare) writeFileSync("package-lock.json", '{"lockfileVersion":3,"packages":{}}');
  else {
    mkdirSync("node_modules/@deepseek-ai/dsh", { recursive: true });
    writeFileSync("node_modules/@deepseek-ai/dsh/package.json", '{"name":"@deepseek-ai/dsh","version":"99.0.0-rc.1"}');
  }
  console.log(prepare ? "slow prepare completed" : "slow install completed");
}, prepare ? ${minutes[0] * scale * 0.85} : ${minutes[1] * scale * 0.85});
`);
	writeFileSync(join(directory, "scripts/test-installed-runtime.mjs"), 'const supportedVersions = new Set(["99.0.0-rc.1"]); console.log("hung runtime started"); setInterval(() => {}, 1000);\n');
	const report = join(directory, "report.json"), start = performance.now();
	const prepared = spawnSync(process.execPath, [entry, "prepare", "--tag", "dsh-v99.0.0-rc.1", "--version", "99.0.0-rc.1", "--commit", "a".repeat(40), "--plugin-sha", "b".repeat(40), "--scratch", directory, "--report", report], { encoding: "utf8", env, timeout: 20_000, killSignal: "SIGTERM" });
	assert.equal(prepared.status, 0, prepared.stderr);
	assert.match(prepared.stdout, /slow prepare completed/, prepared.stderr);
	assert.equal(JSON.parse(readFileSync(report, "utf8")).classification, "PREPARED");
	const run = spawnSync(process.execPath, [entry, "run", "--plan", join(directory, "plan.json"), "--report", report], { encoding: "utf8", env, timeout: 20_000, killSignal: "SIGTERM" });
	const elapsed = performance.now() - start, verdict = JSON.parse(readFileSync(report, "utf8"));
	t.diagnostic(JSON.stringify({ stageMinutes: minutes, scaledElapsedMs: Math.round(elapsed), scaledJobLimitMs: jobLimit, classification: verdict.classification }));
	assert.equal(run.status, 0, run.stderr);
	assert.match(run.stdout, /slow install completed[\s\S]*hung runtime started/);
	assert.equal(verdict.classification, "INFRA_ERROR");
	assert.match(verdict.reason, /timed out/);
	assert.ok(elapsed < jobLimit, `terminal report took ${Math.round(elapsed)}ms; the outer job ends at ${jobLimit}ms`);
	assert.ok(minutes.reduce((sum, value) => sum + value, 0) + 5 <= workflowJobs().compatibility.minutes, "leave at least five minutes for setup, caching and artifact upload");
});

test("workflow keeps execution read-only and isolates issue write permission", () => {
	const workflow = readFileSync(join(repository, ".github/workflows/upstream-compat.yml"), "utf8");
	assert.match(workflow, /cron: "23 \* \* \* \*"/);
	assert.match(workflow, /workflow_dispatch:/);
	assert.doesNotMatch(workflow, /^\s+release:/m);
	assert.match(workflow, /permissions:\n  contents: read/);
	assert.match(workflow, /notify:[\s\S]*?permissions:\n      contents: read\n      issues: write/);
	assert.match(workflow, /persist-credentials: false/);
	assert.doesNotMatch(workflow, /needs\.aggregate\.outputs\.complete == 'true'/, "incomplete reports must not suppress infrastructure notifications");
	assert.match(workflow, /dsh-upstream-compat-v2-\$\{\{ steps.prepare.outputs.combo_digest \}\}-\$\{\{ steps.cache.outputs.result_digest \}\}/, "cache keys embed the result digest so a changed verdict gets a fresh entry");
	assert.match(workflow, /restore-keys: dsh-upstream-compat-v2-/, "restore uses the prefix and lets inspect validate the entry");
	assert.match(workflow, /upstream-compat.mjs inspect/, "a restored verdict is validated against the exact combination before skipping");
	assert.match(workflow, /--probe-digest '\$\{\{ steps\.prepare\.outputs\.probe_digest \}\}'/, "cache inspection also validates the entrypoint-probe identity");
	assert.match(workflow, /--expected-targets/, "aggregate validates reports against the discovered targets");
	/* Saving must follow what this run executed (run.outcome), never the
	 * pre-run skip decision: a forced recheck over a valid cache still saves
	 * its fresh verdict. */
	const saveBlocks = workflow.split("- name: Prepare a reusable result marker")[1] ?? "";
	assert.match(saveBlocks, /steps\.run\.outcome == 'success'/, "the cache step saves only what this run actually executed");
	assert.doesNotMatch(saveBlocks, /inspect\.outputs\.skip != 'true'/, "a pre-run skip decision must never block saving a forced recheck's result");
	assert.match(saveBlocks, /--plugin-sha/);
});

/** A gh stand-in that records every call and replays a configurable issue list. */
function fakeGh(t, directory, issues) {
	const bin = join(directory, "bin"), record = join(directory, "gh-calls.log"), body = join(directory, "gh-body.md");
	mkdirSync(bin, { recursive: true });
	/* The issue list travels through the environment so no shell quoting
	 * can corrupt the JSON the real gh would print. */
	writeFileSync(join(bin, "gh"), "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '" + record + "'\nif [ \"$1 $2\" = \"issue list\" ]; then printf '%s' \"$ISSUES_JSON\"; exit 0; fi\nfor arg do\n  if [ \"$prev\" = \"--body-file\" ]; then cp \"$arg\" '" + body + "'; fi\n  prev=$arg\ndone\nif [ \"$1 $2\" = \"issue create\" ]; then echo \"https://example.invalid/issues/1\"; exit 0; fi\nexit 0\n");
	chmodSync(join(bin, "gh"), 0o755);
	const withIssues = { ...process.env, ISSUES_JSON: JSON.stringify(issues), PATH: `${bin}:${process.env.PATH}` };
	return { record, body, env: withIssues };
}

function writeReport(reports, name, report) {
	const target = join(reports, name, "report.json");
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, JSON.stringify(report));
}

const targetFixture = [{ tag: "dsh-v0.2.2-rc1", version: "0.2.2-rc1", commit: "a".repeat(40), pluginSha: "b".repeat(40) }];

function runAggregate(t, reports, expectedTargets, pluginSha, expectedCount = expectedTargets.length) {
	const directory = temporary(t);
	const output = join(directory, "summary.json"), markdown = join(directory, "summary.md"), githubOutput = join(directory, "github-output.txt");
	const args = [
		join(repository, "scripts/upstream-compat.mjs"), "aggregate",
		"--reports-directory", reports,
		"--output", output,
		"--markdown", markdown,
		"--github-output", githubOutput,
		"--expected-count", String(expectedCount),
		"--expected-targets", JSON.stringify(expectedTargets),
		...(pluginSha !== undefined ? ["--plugin-sha", pluginSha] : []),
	];
	const result = spawnSync(process.execPath, args, { encoding: "utf8", cwd: repository });
	return { result, output, markdown, githubOutput };
}

for (const fault of ["missing-directory", "tagless-extra", "count-mismatch", "healthy"]) {
	test(`aggregate-to-notify preserves the existing issue correctly for ${fault}`, t => {
		const directory = temporary(t), reports = join(directory, "reports");
		const healthy = { ...targetFixture[0], classification: "COMPATIBLE", reason: "stock compatibility suite passed", testExitCode: 0, testSummary: { tests: 1, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0 } };
		if (fault !== "missing-directory") writeReport(reports, "rc1", healthy);
		if (fault === "tagless-extra") {
			const { tag, ...unowned } = healthy;
			writeReport(reports, "unowned", unowned);
		}
		const { result, output, githubOutput } = runAggregate(t, reports, targetFixture, targetFixture[0].pluginSha, fault === "count-mismatch" ? 2 : 1);
		assert.equal(result.status, 0, result.stderr);
		const existing = [{ number: 7, title: `[upstream-compat] ${healthy.tag}`, state: "OPEN", body: "previous anomaly" }];
		const gh = fakeGh(t, directory, existing), notification = join(directory, "notification.json");
		const notified = spawnSync(process.execPath, [join(repository, "scripts/notify-upstream-compat.mjs"), "--aggregate", output, "--repository", "example/invalid", "--run-url", "https://example.invalid/runs/1", "--output", notification], { encoding: "utf8", env: gh.env });
		assert.equal(notified.status, 0, notified.stderr);
		const actions = JSON.parse(readFileSync(notification, "utf8")).actions;
		const valid = fault === "healthy";
		assert.deepEqual(actions.map(({ classification, action }) => ({ classification, action })), [{ classification: valid ? "COMPATIBLE" : "INFRA_ERROR", action: valid ? "resolved" : "updated" }], "an invalid report collection cannot resolve the previous anomaly");
		assert.equal(/issue close/.test(readFileSync(gh.record, "utf8")), valid);
		assert.equal(JSON.parse(readFileSync(output, "utf8")).complete, valid);
		assert.match(readFileSync(githubOutput, "utf8"), new RegExp(`has_infra_error=${!valid}`), "notification delivery does not turn the gate green");
	});
}

test("aggregate refuses to call a PREPARED-only run complete", t => {
	const directory = temporary(t), reports = join(directory, "reports");
	writeReport(reports, "rc1", { tag: "dsh-v0.2.2-rc1", version: "0.2.2-rc1", commit: "a".repeat(40), pluginSha: "b".repeat(40), classification: "PREPARED", reason: "dependency lock resolved" });
	const { result, output, githubOutput } = runAggregate(t, reports, targetFixture);
	assert.equal(result.status, 0, result.stderr);
	const aggregate = JSON.parse(readFileSync(output, "utf8"));
	assert.equal(aggregate.complete, false, "an intermediate PREPARED report must never count as a complete result");
	assert.match(readFileSync(githubOutput, "utf8"), /has_infra_error=true/);
	assert.equal(aggregate.effectiveCounts.INFRA_ERROR, 1);
});

for (const fault of ["PREPARED", "missing", "wrong-sha", "unexpected"]) {
	test(`an incomplete ${fault} report still delivers one infrastructure alert for the discovered target`, t => {
		const directory = temporary(t), reports = join(directory, "reports");
		mkdirSync(reports);
		if (fault !== "missing") writeReport(reports, "rc1", {
			...targetFixture[0], pluginSha: (fault === "wrong-sha" ? "c" : "b").repeat(40), classification: fault === "PREPARED" ? "PREPARED" : "COMPATIBLE", reason: "dependency lock resolved",
			...(fault === "unexpected" ? { testExitCode: 0, testSummary: { tests: 1, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0 } } : {}),
		});
		if (fault === "unexpected") writeReport(reports, "foreign", { ...targetFixture[0], tag: "dsh-v0.2.2-rc9", classification: "PREPARED" });
		const { result, output } = runAggregate(t, reports, targetFixture, "b".repeat(40));
		assert.equal(result.status, 0, result.stderr);
		assert.equal(JSON.parse(readFileSync(output, "utf8")).complete, false, "the gate must remain red");
		const gh = fakeGh(t, directory, []), notification = join(directory, "notification.json");
		const notify = spawnSync(process.execPath, [join(repository, "scripts/notify-upstream-compat.mjs"), "--aggregate", output, "--repository", "example/invalid", "--run-url", "https://example.invalid/runs/1", "--output", notification], { encoding: "utf8", env: gh.env });
		assert.equal(notify.status, 0, notify.stderr);
		const actions = JSON.parse(readFileSync(notification, "utf8")).actions;
		assert.deepEqual(actions.map(({ tag, classification, action }) => ({ tag, classification, action })), [{ tag: targetFixture[0].tag, classification: "INFRA_ERROR", action: "created" }], "publish the monitored target's infrastructure fault, never a healthy or foreign-SHA verdict");
		assert.match(readFileSync(gh.body, "utf8"), new RegExp("b".repeat(40)));
	});
}

test("aggregate rejects missing, duplicate, and unknown-classification reports", t => {
	const missing = temporary(t);
	mkdirSync(join(missing, "empty"), { recursive: true });
	const { result: missingResult, output: missingOutput } = runAggregate(t, join(missing, "empty"), targetFixture);
	assert.equal(missingResult.status, 0, missingResult.stderr);
	assert.equal(JSON.parse(readFileSync(missingOutput, "utf8")).complete, false);

	const duplicate = temporary(t), reports = join(duplicate, "reports");
	const report = { tag: "dsh-v0.2.2-rc1", version: "0.2.2-rc1", commit: "a".repeat(40), pluginSha: "b".repeat(40), classification: "COMPATIBLE", reason: "stock compatibility suite passed" };
	writeReport(reports, "a", report);
	writeReport(reports, "b", report);
	const { result: duplicateResult, output: duplicateOutput } = runAggregate(t, reports, targetFixture);
	assert.equal(duplicateResult.status, 0, duplicateResult.stderr);
	assert.equal(JSON.parse(readFileSync(duplicateOutput, "utf8")).complete, false, "two reports for one target must not satisfy the expected count");

	const unknown = temporary(t), unknownReports = join(unknown, "reports");
	writeReport(unknownReports, "a", { ...report, classification: "SOMETHING_ELSE", reason: "?" });
	const { result: unknownResult, output: unknownOutput } = runAggregate(t, unknownReports, targetFixture);
	assert.equal(unknownResult.status, 0, unknownResult.stderr);
	assert.equal(JSON.parse(readFileSync(unknownOutput, "utf8")).complete, false, "an unknown classification must fail validation");
});

test("aggregate rejects a COMPATIBLE report without executed-test evidence or with a foreign plugin SHA", t => {
	const directory = temporary(t), reports = join(directory, "reports");
	writeReport(reports, "rc1", { tag: "dsh-v0.2.2-rc1", version: "0.2.2-rc1", commit: "a".repeat(40), pluginSha: "b".repeat(40), classification: "COMPATIBLE", reason: "stock compatibility suite passed" });
	const evidenceless = runAggregate(t, reports, targetFixture, "b".repeat(40));
	assert.equal(evidenceless.result.status, 0, evidenceless.result.stderr);
	assert.equal(JSON.parse(readFileSync(evidenceless.output, "utf8")).complete, false, "a COMPATIBLE verdict without parsed test evidence must not validate");
	assert.match(readFileSync(evidenceless.githubOutput, "utf8"), /has_infra_error=true/);

	const foreign = temporary(t), foreignReports = join(foreign, "reports");
	writeReport(foreignReports, "rc1", { tag: "dsh-v0.2.2-rc1", version: "0.2.2-rc1", commit: "a".repeat(40), pluginSha: "c".repeat(40), classification: "COMPATIBLE", reason: "stock compatibility suite passed", testExitCode: 0, testSummary: { tests: 10, pass: 10, fail: 0, cancelled: 0, skipped: 0, todo: 0 } });
	const foreignRun = runAggregate(t, foreignReports, targetFixture, "b".repeat(40));
	assert.equal(foreignRun.result.status, 0, foreignRun.result.stderr);
	assert.equal(JSON.parse(readFileSync(foreignRun.output, "utf8")).complete, false, "a report from a different plugin SHA must not validate against this run");

	const sound = temporary(t), soundReports = join(sound, "reports");
	writeReport(soundReports, "rc1", { tag: "dsh-v0.2.2-rc1", version: "0.2.2-rc1", commit: "a".repeat(40), pluginSha: "b".repeat(40), classification: "COMPATIBLE", reason: "stock compatibility suite passed", testExitCode: 0, testSummary: { tests: 10, pass: 10, fail: 0, cancelled: 0, skipped: 0, todo: 0 } });
	const soundRun = runAggregate(t, soundReports, targetFixture, "b".repeat(40));
	assert.equal(soundRun.result.status, 0, soundRun.result.stderr);
	assert.equal(JSON.parse(readFileSync(soundRun.output, "utf8")).complete, true, "evidence-backed COMPATIBLE with the exact plugin SHA validates");
});

test("aggregate and inspect apply the same evidence rule to a TODO-only or cancelled suite", t => {
	/* A cached/forged COMPATIBLE whose footer records zero real passes
	 * (all TODO) must be rejected by aggregation AND by cache inspection —
	 * no layer may accept what another rejects. */
	const todoDirectory = temporary(t), todoReports = join(todoDirectory, "reports");
	writeReport(todoReports, "rc1", { tag: "dsh-v0.2.2-rc1", version: "0.2.2-rc1", commit: "a".repeat(40), pluginSha: "b".repeat(40), classification: "COMPATIBLE", reason: "stock compatibility suite passed", testExitCode: 0, testSummary: { tests: 10, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 10 } });
	const todoRun = runAggregate(t, todoReports, targetFixture, "b".repeat(40));
	assert.equal(todoRun.result.status, 0, todoRun.result.stderr);
	assert.equal(JSON.parse(readFileSync(todoRun.output, "utf8")).complete, false, "a TODO-only suite never validates as COMPATIBLE");

	const cacheDirectory = join(todoDirectory, "cache");
	mkdirSync(cacheDirectory, { recursive: true });
	writeFileSync(join(cacheDirectory, "report.json"), JSON.stringify({ comboDigest: "d".repeat(64), classification: "COMPATIBLE", testExitCode: 0, testSummary: { tests: 10, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 10 } }));
	const githubOutput = join(todoDirectory, "inspect-out.txt");
	const inspectResult = spawnSync(process.execPath, [join(repository, "scripts/upstream-compat.mjs"), "inspect",
		"--cache-directory", cacheDirectory, "--combo-digest", "d".repeat(64), "--github-output", githubOutput,
	], { encoding: "utf8", cwd: repository });
	assert.equal(inspectResult.status, 0, inspectResult.stderr);
	assert.match(readFileSync(githubOutput, "utf8"), /skip=false/, "cache inspection reuses the same evidence rule and refuses to skip on a TODO-only cached verdict");

	writeFileSync(join(cacheDirectory, "report.json"), JSON.stringify({ comboDigest: "d".repeat(64), classification: "COMPATIBLE", testExitCode: 0, testSummary: { tests: 10, pass: 10, fail: 0, cancelled: 0, skipped: 0, todo: 0 } }));
	const soundOutput = join(todoDirectory, "inspect-sound.txt");
	const soundInspect = spawnSync(process.execPath, [join(repository, "scripts/upstream-compat.mjs"), "inspect",
		"--cache-directory", cacheDirectory, "--combo-digest", "d".repeat(64), "--github-output", soundOutput,
	], { encoding: "utf8", cwd: repository });
	assert.equal(soundInspect.status, 0, soundInspect.stderr);
	assert.match(readFileSync(soundOutput, "utf8"), /skip=true/);
});

test("aggregate gate flags read the effective verdict, not this run's skip bookkeeping", t => {
	const directory = temporary(t), reports = join(directory, "reports");
	writeReport(reports, "rc1", { tag: "dsh-v0.2.2-rc1", version: "0.2.2-rc1", commit: "a".repeat(40), pluginSha: "b".repeat(40), classification: "SKIPPED", reason: "combination already tested", previousClassification: "INCOMPATIBLE", previousReason: "stock compatibility suite failed" });
	const { result, githubOutput } = runAggregate(t, reports, targetFixture);
	assert.equal(result.status, 0, result.stderr);
	assert.match(readFileSync(githubOutput, "utf8"), /has_incompatible=true/, "a cached INCOMPATIBLE verdict must keep the gate red");
	assert.match(readFileSync(githubOutput, "utf8"), /skipped_count=1/);
});

test("notify delivers a cached verdict that was never delivered before", t => {
	const directory = temporary(t);
	const gh = fakeGh(t, directory, []);
	const record = gh.record;
	const aggregatePath = join(directory, "aggregate.json");
	writeFileSync(aggregatePath, JSON.stringify({ reports: [
		{ tag: "dsh-v0.2.2-rc1", version: "0.2.2-rc1", commit: "a".repeat(40), pluginSha: "b".repeat(40), dependencyDigest: "c".repeat(64), classification: "SKIPPED", reason: "combination already tested", previousClassification: "INCOMPATIBLE", previousReason: "stock compatibility suite failed", firstFailure: "not ok suite" },
	] }));
	const result = spawnSync(process.execPath, [join(repository, "scripts/notify-upstream-compat.mjs"),
		"--aggregate", aggregatePath, "--repository", "example/invalid", "--run-url", "https://example.invalid/runs/1", "--output", join(directory, "notification.json"),
	], { encoding: "utf8", cwd: repository, env: gh.env });
	assert.equal(result.status, 0, result.stderr);
	const actions = JSON.parse(readFileSync(join(directory, "notification.json"), "utf8")).actions;
	assert.deepEqual(actions.map(action => action.action), ["created"], "a never-delivered cached INCOMPATIBLE verdict must create its issue");
	assert.match(readFileSync(record, "utf8"), /issue create/);
});

test("notify updates and resolves a recovered issue, then stays quiet for the same cached verdict", t => {
	const directory = temporary(t);
	const existing = [{ number: 7, title: "[upstream-compat] dsh-v0.2.2-rc1", state: "OPEN", body: "old body without fingerprint" }];
	const gh = fakeGh(t, directory, existing);
	const record = gh.record;
	const aggregatePath = join(directory, "aggregate.json");
	writeFileSync(aggregatePath, JSON.stringify({ reports: [
		{ tag: "dsh-v0.2.2-rc1", version: "0.2.2-rc1", commit: "a".repeat(40), pluginSha: "b".repeat(40), dependencyDigest: "c".repeat(64), classification: "SKIPPED", reason: "combination already tested", previousClassification: "COMPATIBLE", previousReason: "stock compatibility suite passed" },
	] }));
	const result = spawnSync(process.execPath, [join(repository, "scripts/notify-upstream-compat.mjs"),
		"--aggregate", aggregatePath, "--repository", "example/invalid", "--run-url", "https://example.invalid/runs/1", "--output", join(directory, "notification.json"),
	], { encoding: "utf8", cwd: repository, env: gh.env });
	assert.equal(result.status, 0, result.stderr);
	const actions = JSON.parse(readFileSync(join(directory, "notification.json"), "utf8")).actions;
	assert.deepEqual(actions.map(action => action.action), ["resolved"], "a healthy verdict resolves the existing anomaly");
	assert.match(readFileSync(record, "utf8"), /issue edit/);
	assert.match(readFileSync(record, "utf8"), /issue close/);
	const second = spawnSync(process.execPath, [join(repository, "scripts/notify-upstream-compat.mjs"),
		"--aggregate", aggregatePath, "--repository", "example/invalid", "--run-url", "https://example.invalid/runs/2", "--output", join(directory, "repeat.json"),
	], { encoding: "utf8", cwd: repository, env: { ...gh.env, ISSUES_JSON: JSON.stringify([{ ...existing[0], state: "CLOSED", body: readFileSync(gh.body, "utf8") }]) } });
	assert.equal(second.status, 0, second.stderr);
	assert.deepEqual(JSON.parse(readFileSync(join(directory, "repeat.json"), "utf8")).actions.map(action => action.action), ["unchanged"]);
	assert.equal(readFileSync(record, "utf8").split("\n").filter(line => /issue (edit|close|create|reopen)/.test(line)).length, 2, "a later run URL alone does not trigger another issue write");
});

test("notify leaves a newly compatible version in Actions without creating an issue", t => {
	const directory = temporary(t), gh = fakeGh(t, directory, []);
	const aggregatePath = join(directory, "aggregate.json");
	writeFileSync(aggregatePath, JSON.stringify({ reports: [{ tag: "dsh-v0.2.2-rc.5", classification: "COMPATIBLE", reason: "stock compatibility suite passed" }] }));
	const result = spawnSync(process.execPath, [join(repository, "scripts/notify-upstream-compat.mjs"),
		"--aggregate", aggregatePath, "--repository", "example/invalid", "--run-url", "https://example.invalid/runs/1", "--output", join(directory, "notification.json"),
	], { encoding: "utf8", cwd: repository, env: gh.env });
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(readFileSync(join(directory, "notification.json"), "utf8")).actions.map(action => action.action), ["healthy"]);
	assert.doesNotMatch(readFileSync(gh.record, "utf8"), /issue (create|edit|close|reopen)/);
});

for (const classification of ["INCOMPATIBLE", "NOT_VERIFIED", "INFRA_ERROR"]) {
	test(`notify retries a failed reopen after editing ${classification}, then stays quiet`, t => {
		const directory = temporary(t), bin = join(directory, "bin");
		const issuePath = join(directory, "issue.json"), callsPath = join(directory, "calls.jsonl");
		mkdirSync(bin);
		writeFileSync(issuePath, JSON.stringify({ number: 7, title: "[upstream-compat] dsh-v0.2.2-rc.6", state: "CLOSED", body: "previous recovered result" }));
		writeFileSync(join(bin, "gh"), `#!${process.execPath}
const fs = require("node:fs");
const issuePath = ${JSON.stringify(issuePath)}, callsPath = ${JSON.stringify(callsPath)}, marker = ${JSON.stringify(join(directory, "failed-once"))};
const args = process.argv.slice(2), issue = JSON.parse(fs.readFileSync(issuePath, "utf8"));
fs.appendFileSync(callsPath, JSON.stringify(args) + "\\n");
if (args[1] === "list") { console.log(JSON.stringify([issue])); process.exit(0); }
if (args[1] === "edit") issue.body = fs.readFileSync(args[args.indexOf("--body-file") + 1], "utf8");
if (args[1] === "reopen") {
  if (!fs.existsSync(marker)) { fs.writeFileSync(marker, "1"); console.error("HTTP 502 transient fixture"); process.exit(1); }
  issue.state = "OPEN";
}
fs.writeFileSync(issuePath, JSON.stringify(issue));
`);
		chmodSync(join(bin, "gh"), 0o755);
		const aggregate = join(directory, "aggregate.json");
		writeFileSync(aggregate, JSON.stringify({ reports: [{ tag: "dsh-v0.2.2-rc.6", classification, reason: "synthetic anomaly", firstFailure: "synthetic failure" }] }));
		const invoke = attempt => spawnSync(process.execPath, [join(repository, "scripts/notify-upstream-compat.mjs"),
			"--aggregate", aggregate, "--repository", "example/invalid", "--run-url", `https://example.invalid/runs/${attempt}`, "--output", join(directory, `output-${attempt}.json`),
		], { encoding: "utf8", cwd: repository, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
		const first = invoke(1);
		assert.equal(first.status, 1, first.stderr);
		assert.match(first.stderr, /HTTP 502/);
		const edited = JSON.parse(readFileSync(issuePath, "utf8"));
		assert.equal(edited.state, "CLOSED");
		assert.match(edited.body, /upstream-compat-fingerprint:/, "the body committed before reopen failed");
		const second = invoke(2);
		assert.equal(second.status, 0, second.stderr);
		assert.equal(JSON.parse(readFileSync(issuePath, "utf8")).state, "OPEN", "identical content must still retry a failed state change");
		assert.equal(JSON.parse(readFileSync(join(directory, "output-2.json"), "utf8")).actions[0].action, "reopened");
		const third = invoke(3);
		assert.equal(third.status, 0, third.stderr);
		assert.equal(JSON.parse(readFileSync(join(directory, "output-3.json"), "utf8")).actions[0].action, "unchanged");
		const calls = readFileSync(callsPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
		assert.equal(calls.filter(args => args[1] === "edit").length, 1);
		assert.equal(calls.filter(args => args[1] === "reopen").length, 2, "retry once, then no duplicate write on the quiet third run");
	});
}

test("cache emits a result digest so a changed verdict gets a fresh cache key", t => {
	const directory = temporary(t);
	const digests = [];
	for (const classification of ["INCOMPATIBLE", "COMPATIBLE"]) {
		const reportPath = join(directory, `${classification}.json`), cacheDirectory = join(directory, `cache-${classification}`);
		writeFileSync(reportPath, JSON.stringify({ tag: "dsh-v0.2.2-rc1", classification, reason: "r" }));
		const githubOutput = join(directory, `out-${classification}.txt`);
		const result = spawnSync(process.execPath, [join(repository, "scripts/upstream-compat.mjs"), "cache",
			"--report", reportPath, "--cache-directory", cacheDirectory, "--github-output", githubOutput,
		], { encoding: "utf8", cwd: repository });
		assert.equal(result.status, 0, result.stderr);
		digests.push(/result_digest=(\S+)/.exec(readFileSync(githubOutput, "utf8"))?.[1]);
	}
	assert.notEqual(digests[0], digests[1], "a changed verdict must change the cache key");
	assert.ok(digests.every(digest => /^\S+$/.test(digest)));
});
