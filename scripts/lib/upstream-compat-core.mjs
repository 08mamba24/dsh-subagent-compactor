import { createHash } from "node:crypto";

const DSH_TAG = /^dsh-v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

/** Classifications a finished report must carry; PREPARED is intermediate, SKIPPED borrows its previous terminal state. */
export const TERMINAL_CLASSIFICATIONS = ["COMPATIBLE", "INCOMPATIBLE", "NOT_VERIFIED", "INFRA_ERROR"];

export function normalizeHarnessVersion(tag) {
	if (typeof tag !== "string") return undefined;
	return DSH_TAG.exec(tag)?.[1];
}

/** Semantic precedence, independent of GitHub's tag-list order (rc.10 > rc.7). */
function compareVersions(a, b) {
	const split = version => {
		const dash = version.indexOf("-");
		return [version.slice(0, dash < 0 ? undefined : dash).split(".").map(Number), dash < 0 ? null : version.slice(dash + 1).split(".")];
	};
	const [mainA, preA] = split(a), [mainB, preB] = split(b);
	for (let index = 0; index < 3; index++) if (mainA[index] !== mainB[index]) return mainA[index] - mainB[index];
	if (preA === null || preB === null) return Number(preA === null) - Number(preB === null);
	for (let index = 0; index < Math.max(preA.length, preB.length); index++) {
		const left = preA[index], right = preB[index];
		if (left === right) continue;
		if (left === undefined || right === undefined) return left === undefined ? -1 : 1;
		const numberA = /^\d+$/.test(left), numberB = /^\d+$/.test(right);
		if (numberA && numberB) { if (Number(left) !== Number(right)) return Number(left) - Number(right); }
		else if (numberA !== numberB) return numberA ? -1 : 1;
		else return left < right ? -1 : 1;
	}
	return 0;
}

export function selectUpstreamCandidates({ releases, tags, limit = 3, requestedTag } = {}) {
	if (!Array.isArray(releases) || !Array.isArray(tags)) throw new TypeError("releases and tags must be arrays");
	if (!Number.isInteger(limit) || limit < 1) throw new TypeError("limit must be a positive integer");
	const releaseByTag = new Map();
	const draftTags = new Set();
	for (const release of releases) {
		if (!release || typeof release.tag_name !== "string") continue;
		if (release.draft) draftTags.add(release.tag_name);
		else releaseByTag.set(release.tag_name, release);
	}

	const candidates = [];
	for (const tagRecord of tags) {
		const tag = tagRecord?.name;
		const version = normalizeHarnessVersion(tag);
		if (!version || draftTags.has(tag)) continue;
		if (requestedTag && tag !== requestedTag) continue;
		const commit = tagRecord?.commit?.sha;
		if (typeof commit !== "string" || !/^[a-f0-9]{40}$/i.test(commit)) continue;
		const release = releaseByTag.get(tag);
		candidates.push({
			tag,
			version,
			commit: commit.toLowerCase(),
			source: release ? "release" : "tag",
			prerelease: release ? Boolean(release.prerelease) : version.includes("-"),
			publishedAt: release?.published_at ?? null,
			url: release?.html_url ?? `https://github.com/deepseek-ai/deepseek-harness/releases/tag/${encodeURIComponent(tag)}`,
		});
	}
	if (requestedTag && candidates.length === 0) throw new Error(`Requested upstream tag not found or not testable: ${requestedTag}`);
	candidates.sort((a, b) => compareVersions(b.version, a.version));
	return requestedTag ? candidates : candidates.slice(0, limit);
}

export function sha256(value) {
	return createHash("sha256").update(value).digest("hex");
}

export function buildComboDigest({ pluginSha, tag, commit, dependencyDigest, runnerDigest }) {
	for (const [name, value] of Object.entries({ pluginSha, tag, commit, dependencyDigest, runnerDigest })) {
		if (typeof value !== "string" || value.length === 0) throw new TypeError(`${name} must be a non-empty string`);
	}
	return sha256(JSON.stringify({ pluginSha, tag, commit, dependencyDigest, runnerDigest }));
}

/**
 * Identity of the entrypoint probe's inputs: the checkout under test, the
 * newest plugin source tag that checkout loads, and the installed host
 * closure. This is deliberately NOT the business combination digest above.
 * Adding or moving a `v*` source tag changes what `entrypoints.latestTag`
 * describes, so it must invalidate the cached probe facts; the business
 * combination — and the aggregate binding that consumes `comboDigest` — keeps
 * its exact contract.
 */
export function buildProbeDigest({ pluginSha, pluginTag, dependencyDigest }) {
	for (const [name, value] of Object.entries({ pluginSha, dependencyDigest })) {
		if (typeof value !== "string" || value.length === 0) throw new TypeError(`${name} must be a non-empty string`);
	}
	const tag = pluginTag && typeof pluginTag.tag === "string" && pluginTag.tag.length > 0
		? { tag: pluginTag.tag, sha: typeof pluginTag.sha === "string" && /^[a-f0-9]{40}$/i.test(pluginTag.sha) ? pluginTag.sha.toLowerCase() : null }
		: null;
	return sha256(JSON.stringify({ schemaVersion: 1, pluginSha, pluginTag: tag, dependencyDigest }));
}

/**
 * Entrypoint facts belong to the host they were probed against. A report that
 * declares one Harness version but probed another host must not carry
 * `ENTRY_LOAD_OK` for the declared version: keep the actual host version for
 * diagnosis, but mark the probe unavailable instead of attributing it to the
 * planned identity. The probe is returned unchanged only when the host is not
 * stated or matches exactly.
 */
export function alignEntrypoints(entrypoints, expectedVersion) {
	if (!entrypoints || typeof entrypoints !== "object") return entrypoints;
	if (typeof expectedVersion !== "string" || expectedVersion.length === 0) return entrypoints;
	const hostVersion = entrypoints.hostVersion;
	if (hostVersion === expectedVersion) return entrypoints;
	const code = typeof hostVersion === "string" && hostVersion.length > 0 ? "HOST_VERSION_MISMATCH" : "HOST_VERSION_UNKNOWN";
	const current = entrypoints.current && typeof entrypoints.current === "object" ? entrypoints.current : {};
	const latestTag = entrypoints.latestTag && typeof entrypoints.latestTag === "object" ? entrypoints.latestTag : {};
	return {
		...entrypoints,
		current: { ...current, status: "unavailable", code },
		latestTag: { ...latestTag, status: "unavailable", code },
	};
}

/**
 * A runner that refused the installed closure before booting any test proved
 * the module tree is not the declared host closure. Entry facts measured
 * against that tree cannot be attributed to the planned version: the host
 * root may match while a required dependency does not, so the host check
 * alone cannot catch it. Every fact becomes `unavailable`; an `ok` probe is
 * no longer ENTRY_LOAD_OK, a probe that had already failed keeps its own
 * observed code, and sha/tag/hostVersion stay visible for diagnosis.
 */
export function refuseEntrypoints(entrypoints, code = "RUNTIME_CLOSURE_REJECTED") {
	if (!entrypoints || typeof entrypoints !== "object") return entrypoints;
	const refuse = (fact) => {
		const value = fact && typeof fact === "object" ? fact : {};
		const observed = typeof value.code === "string" && value.code.length > 0 ? value.code : null;
		return { ...value, status: "unavailable", code: value.status === "ok" || observed === null ? code : observed };
	};
	return { ...entrypoints, current: refuse(entrypoints.current), latestTag: refuse(entrypoints.latestTag) };
}

/**
 * The probe facts must describe the exact source tag prepare keyed the report
 * by: `probeDigest` is built from it, so a fact for another tag would be
 * served back under the prepared identity. `run` pins the tag name; this
 * check still catches a tag that moved between prepare and run. A mismatch is
 * recorded `unavailable` with the observed tag/sha kept for diagnosis, never
 * silently dropped. `undefined` means a plan written before this field
 * existed, so there is no prepared identity to bind.
 */
export function alignProbeTag(entrypoints, probeTag) {
	if (!entrypoints || typeof entrypoints !== "object") return entrypoints;
	if (probeTag === undefined) return entrypoints;
	const latestTag = entrypoints.latestTag && typeof entrypoints.latestTag === "object" ? entrypoints.latestTag : {};
	/* A fact that already claims nothing (the probe crashed, or the tag could
	 * not be resolved) is not a tag-drift claim; keep its own diagnostic. */
	if (latestTag.status !== "ok" && latestTag.status !== "failed") return entrypoints;
	const expected = probeTag && typeof probeTag.tag === "string" && probeTag.tag.length > 0 ? probeTag : null;
	const matches = expected === null
		? latestTag.tag === null || latestTag.tag === undefined
		: latestTag.tag === expected.tag && latestTag.sha === expected.sha;
	if (matches) return entrypoints;
	return { ...entrypoints, latestTag: { ...latestTag, status: "unavailable", code: "PROBE_TAG_DRIFT" } };
}

export function extractSupportedVersions(source) {
	const text = String(source ?? "");
	const versions = [];
	const fixed = text.match(/\bconst\s+version\s*=\s*["']([^"']+)["']/)?.[1];
	if (fixed) versions.push(fixed);
	const setBody = text.match(/\bconst\s+supportedVersions\s*=\s*new\s+Set\s*\(\s*\[([\s\S]*?)\]\s*\)/)?.[1];
	if (setBody) {
		for (const match of setBody.matchAll(/["']([^"']+)["']/g)) versions.push(match[1]);
	}
	return [...new Set(versions)].filter(version => /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version));
}

export function classifyInstallFailure(output = "") {
	if (/\b(?:E404|ETARGET)\b|\bnotarget\b|No matching version found|is not in this registry/i.test(output)) {
		return { classification: "NOT_VERIFIED", reason: "dependency version unavailable" };
	}
	return { classification: "INFRA_ERROR", reason: "dependency resolution failed" };
}

/**
 * Leading line the stock fixture prints when its own host composition throws
 * before the plugin under test is imported (test/runtime-fixture.mjs keeps the
 * same literal; the runner copies only the fixture, not this module).
 */
const HOST_ASSEMBLY_FAILURE = /^\s*DSH_HOST_ASSEMBLY_FAILED\b/m;

/**
 * Leading line the stock fixture prints from its root after hook when one of
 * its HTTP listeners outlived its test: the fixture, not the plugin, is at
 * fault, and a run with a broken fixture is evidence of nothing.
 */
const FIXTURE_LISTENER_LEAK = /^\s*DSH_FIXTURE_LISTENER_LEAK\b/m;

/**
 * The fixture announces a fault of its own, or of the host, on a leading DSH_
 * line and prints the host's stack frames beneath it. Neither is this
 * plugin's evidence: a frame such as `at new AssertionError` names a location,
 * not what failed.
 */
const FIXTURE_ANNOUNCEMENT = /^\s*DSH_(?:FIXTURE_[A-Z_]+|HOST_ASSEMBLY_FAILED)\b/;
const STACK_FRAME = /^\s*at\b/;

/**
 * Leading line the installed-runtime runner prints when it refuses the host
 * before booting a single test — a candidate-version mismatch, a package whose
 * version disagrees with the host root, or a missing required module. Nothing
 * about this plugin has run, so it is not a business-assertion failure.
 */
const TEST_RUNTIME_REFUSAL = /^\s*DSH_TEST_RUNTIME_REJECTED\b/m;

/**
 * Parse a complete node --test spec footer. Anything less than all six
 * counters is not evidence that a suite ran.
 */
export function parseTestSummary(output = "") {
	const summary = {};
	for (const label of ["tests", "pass", "fail", "cancelled", "skipped", "todo"]) {
		const value = new RegExp(`^\\u2139\\s+${label}\\s+(\\d+)\\s*$`, "m").exec(output)?.[1];
		if (value === undefined) return undefined;
		summary[label] = Number(value);
	}
	return summary;
}

/**
 * The single shared rule for executed-test evidence, reused verbatim by the
 * classifier, the aggregation validator, and the cache inspector — no layer
 * may accept what another rejects. A suite genuinely passed only when the
 * footer is complete and consistent (non-negative integers,
 * tests = pass + fail + cancelled + skipped + todo), at least one test
 * actually passed, nothing failed, was cancelled, or is still TODO, and not
 * everything was skipped.
 */
export function evaluateTestEvidence(summary) {
	if (summary === undefined || summary === null || typeof summary !== "object") {
		return { ok: false, reason: "runner produced no test evidence" };
	}
	const counters = ["tests", "pass", "fail", "cancelled", "skipped", "todo"];
	if (!counters.every(name => Number.isInteger(summary[name]) && summary[name] >= 0)) {
		return { ok: false, reason: "test evidence is incomplete or malformed" };
	}
	if (summary.tests !== summary.pass + summary.fail + summary.cancelled + summary.skipped + summary.todo) {
		return { ok: false, reason: "test evidence counters are inconsistent" };
	}
	if (summary.tests === 0 || summary.pass === 0) {
		return { ok: false, reason: "runner did not execute a passing, non-empty suite" };
	}
	if (summary.fail > 0 || summary.cancelled > 0 || summary.todo > 0 || summary.skipped >= summary.tests) {
		return { ok: false, reason: "runner did not execute a fully passing suite" };
	}
	return { ok: true };
}

export function classifyRunnerResult({ status, output = "", error } = {}) {
	if (error?.code === "ETIMEDOUT") return { classification: "INFRA_ERROR", reason: "runtime regression timed out" };
	if (error?.code === "EINTR") return { classification: "INFRA_ERROR", reason: "runtime regression interrupted" };
	if (error || status === null || status === undefined) return { classification: "INFRA_ERROR", reason: "runner failed to start" };
	if (/Unsupported test runtime:/i.test(output)) return { classification: "NOT_VERIFIED", reason: "runner unsupported" };
	if (TEST_RUNTIME_REFUSAL.test(output)) return { classification: "NOT_VERIFIED", reason: "test runtime rejected the installed closure" };
	const testSummary = parseTestSummary(output);
	/* Attribute any failure BEFORE naming a verdict — node --test prints a
	 * complete footer even when the test entry itself never loaded, so the
	 * footer alone says nothing about WHY it failed. Only an AssertionError is
	 * a product compatibility failure; loader faults stay unverified; an
	 * unattributable origin never becomes a compatibility claim. */
	const hasFailure = status !== 0 || (testSummary !== undefined && (testSummary.fail > 0 || testSummary.cancelled > 0));
	if (hasFailure) {
		/* A fixture that leaked its listeners is not evidence of anything, so it
		 * outranks every other reading of the same output. INFRA_ERROR is never
		 * cached: the verdict returns by itself once the leak is fixed. */
		if (FIXTURE_LISTENER_LEAK.test(output)) {
			return { classification: "INFRA_ERROR", reason: "test fixture leaked its HTTP listeners" };
		}
		/* Per source: the fixture announces a host fault, or its own, on leading
		 * DSH_ lines and throws its own error types for both, never an
		 * AssertionError. Set those lines and stack frames aside, and an
		 * assertion that remains is this plugin's. */
		const product = output.split(/\r?\n/).filter((line) => !FIXTURE_ANNOUNCEMENT.test(line) && !STACK_FRAME.test(line)).join("\n");
		if (/\bAssertionError\b|\[ERR_ASSERTION\]/.test(product)) {
			return { classification: "INCOMPATIBLE", reason: "stock compatibility suite failed", ...(testSummary !== undefined ? { testSummary } : {}) };
		}
		/* The fixture's own composition threw before ../index.js was imported,
		 * so the published host could not be assembled and nothing about this
		 * plugin ran: not a product verdict, and not our runner's fault either. */
		if (HOST_ASSEMBLY_FAILURE.test(output)) {
			return { classification: "NOT_VERIFIED", reason: "upstream host failed to assemble before the plugin loaded", ...(testSummary !== undefined ? { testSummary } : {}) };
		}
		if (/\bERR_MODULE_NOT_FOUND\b|Cannot find module|^\s*SyntaxError:/im.test(output)) {
			return { classification: "NOT_VERIFIED", reason: "test entry failed to load", ...(testSummary !== undefined ? { testSummary } : {}) };
		}
		return { classification: "NOT_VERIFIED", reason: "test failure origin could not be attributed", ...(testSummary !== undefined ? { testSummary } : {}) };
	}
	const evidence = evaluateTestEvidence(testSummary);
	if (status === 0) {
		/* Exit code 0 alone proves nothing: evidence is the only currency. */
		if (!evidence.ok) return { classification: "NOT_VERIFIED", reason: evidence.reason, ...(testSummary !== undefined ? { testSummary } : {}) };
		return { classification: "COMPATIBLE", reason: "stock compatibility suite passed", testSummary };
	}
	return { classification: "NOT_VERIFIED", reason: "test failure origin could not be attributed" };
}

export function sanitizeReportText(value, limit = 500) {
	return String(value ?? "")
		.replace(/[<>]/g, "")
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
		.split(/\r?\n/, 1)[0]
		.slice(0, limit);
}

export function renderIssueBody(report) {
	const firstFailure = sanitizeReportText(report.firstFailure || "None recorded");
	const runUrl = sanitizeReportText(report.runUrl);
	return [
		...(report.fingerprint ? [`<!-- upstream-compat-fingerprint:${sanitizeReportText(report.fingerprint)} -->`, ""] : []),
		`## ${sanitizeReportText(report.classification)}`,
		"",
		`- Reason: ${sanitizeReportText(report.reason)}`,
		`- Harness tag: \`${sanitizeReportText(report.tag)}\``,
		`- Harness version: \`${sanitizeReportText(report.version)}\``,
		`- Harness commit: \`${sanitizeReportText(report.commit)}\``,
		`- Plugin SHA: \`${sanitizeReportText(report.pluginSha)}\``,
		`- Dependency lock digest: \`${sanitizeReportText(report.dependencyDigest)}\``,
		`- First failure: ${firstFailure}`,
		`- Workflow report: ${runUrl}`,
		"",
		"This is an automated compatibility signal, not a release or upgrade approval. Review the artifact before changing a daily installation.",
	].join("\n");
}
