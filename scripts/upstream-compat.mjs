#!/usr/bin/env node
import { spawn } from "node:child_process";
import {
	appendFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	alignEntrypoints,
	alignProbeTag,
	buildComboDigest,
	buildProbeDigest,
	classifyInstallFailure,
	classifyRunnerResult,
	evaluateTestEvidence,
	extractSupportedVersions,
	refuseEntrypoints,
	sanitizeReportText,
	sha256,
	TERMINAL_CLASSIFICATIONS,
} from "./lib/upstream-compat-core.mjs";
import { resolveLatestPluginTag } from "./lib/plugin-tags.mjs";

const source = fileURLToPath(new URL("../", import.meta.url));

function parseArgs(argv) {
	const [command, ...rest] = argv;
	if (!command) throw new Error("Expected a command: prepare, run, reuse, cache, inspect, or aggregate");
	const values = { command };
	for (let index = 0; index < rest.length; index++) {
		const arg = rest[index];
		const value = rest[index + 1];
		if (!arg.startsWith("--") || value === undefined) throw new Error(`Invalid argument: ${arg}`);
		values[arg.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
		index++;
	}
	return values;
}

function required(args, ...names) {
	for (const name of names) if (!args[name]) throw new Error(`--${name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)} is required`);
}

function absolute(path, name) {
	if (!isAbsolute(path)) throw new Error(`${name} must be an absolute path`);
	return resolve(path);
}

function writeGithubOutput(path, name, value) {
	if (!path) return;
	const text = String(value);
	if (/\r|\n/.test(text)) throw new Error(`GitHub output ${name} must be one line`);
	appendFileSync(path, `${name}=${text}\n`);
}

function saveReport(path, report, githubOutput) {
	writeFileSync(path, JSON.stringify(report, null, 2) + "\n");
	writeGithubOutput(githubOutput, "classification", report.classification);
	writeGithubOutput(githubOutput, "reason", report.reason);
	return report;
}

function safeEnvironment(home) {
	const npmrc = join(home, ".npmrc");
	mkdirSync(home, { recursive: true });
	if (!existsSync(npmrc)) writeFileSync(npmrc, "audit=false\nfund=false\n");
	return {
		PATH: process.env.PATH,
		TMPDIR: process.env.RUNNER_TEMP || process.env.TMPDIR || "/tmp",
		LANG: process.env.LANG || "C.UTF-8",
		LC_ALL: process.env.LC_ALL || "",
		HOME: home,
		NO_PROXY: "127.0.0.1,localhost,::1",
		NPM_CONFIG_USERCONFIG: npmrc,
		CI: "true",
	};
}

function commandTimeout(args, maximum) {
	const value = args.timeoutMs === undefined ? maximum : Number(args.timeoutMs);
	if (!Number.isInteger(value) || value < 1 || value > maximum) throw new Error(`--timeout-ms must be an integer from 1 to ${maximum}`);
	return value;
}

function runCommand(command, args, { timeoutMs, ...options }) {
	return new Promise(resolve => {
		const child = spawn(command, args, { ...options, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
		const chunks = [];
		let bytes = 0, error;
		const stop = failure => {
			if (error) return;
			error = failure;
			const diagnostic = Buffer.from(`\nError: ${failure.message}\n`);
			chunks.push(diagnostic);
			process.stderr.write(diagnostic);
			if (!child.pid) return;
			// Stop the test runner and its workers, not just the wrapper holding their pipes.
			try { process.platform === "win32" ? child.kill("SIGKILL") : process.kill(-child.pid, "SIGKILL"); }
			catch (killError) { if (killError.code !== "ESRCH") child.kill("SIGKILL"); }
		};
		const collect = (chunk, stream) => {
			stream.write(chunk);
			bytes += chunk.length;
			if (bytes > 32 * 1024 * 1024) stop(Object.assign(new Error(`${command} exceeded the output limit`), { code: "ENOBUFS" }));
			else chunks.push(chunk);
		};
		child.stdout.on("data", chunk => collect(chunk, process.stdout));
		child.stderr.on("data", chunk => collect(chunk, process.stderr));
		child.on("error", failure => { error ??= failure; });
		const timer = setTimeout(() => stop(Object.assign(new Error(`${command} timed out after ${timeoutMs}ms`), { code: "ETIMEDOUT" })), timeoutMs);
		const interrupted = () => stop(Object.assign(new Error(`${command} was interrupted`), { code: "EINTR" }));
		process.on("SIGTERM", interrupted);
		process.on("SIGINT", interrupted);
		child.on("close", (status, signal) => {
			clearTimeout(timer);
			process.off("SIGTERM", interrupted);
			process.off("SIGINT", interrupted);
			resolve({ status, signal, error, output: Buffer.concat(chunks).toString("utf8") });
		});
	});
}

function outputTail(output, limit = 12_000) {
	return output.replace(/\u001b\[[0-9;]*m/g, "").slice(-limit);
}

function firstFailure(output) {
	const clean = output.replace(/\u001b\[[0-9;]*m/g, "");
	// The fixture prints its host-assembly line while the test is still failing,
	// and its own leak line before the reporter's rows, so those lines name the
	// source of the run ahead of the reporter's own ✖ rows.
	return sanitizeReportText(clean.split(/\r?\n/).find(line => /Unsupported test runtime:|\bnot ok\b|^\s*(?:npm ERR!|Error(?: \[[^\]\r\n]+\])?:|✖|DSH_HOST_ASSEMBLY_FAILED\b|DSH_TEST_RUNTIME_REJECTED\b|DSH_FIXTURE_LISTENER_LEAK\b)/i.test(line)) || "");
}

function packageDependencies(version) {
	// The published host selects its own Cordis/Loader/auth dependency closure.
	return { "@deepseek-ai/dsh": version };
}

function baseReport(args) {
	return {
		schemaVersion: 2,
		tag: args.tag,
		version: args.version,
		commit: args.commit,
		pluginSha: args.pluginSha,
		runUrl: args.runUrl || null,
	};
}

/* Failure stages are deliberately coarse: they say WHERE a candidate stopped,
 * not how bad it is. A dependency that cannot resolve never reached the test
 * framework; a host or fixture that could not assemble never reached this
 * plugin's assertions. Only executed assertions carry a product verdict. */
const TEST_FRAMEWORK_REASONS = new Set([
	"runner unsupported",
	"runner failed to start",
	"runner produced no test evidence",
	"test entry failed to load",
	"upstream host failed to assemble before the plugin loaded",
	"test fixture leaked its HTTP listeners",
	"test runtime rejected the installed closure",
]);

function stageFor(result) {
	return TEST_FRAMEWORK_REASONS.has(result.reason) ? "test-framework" : "business-assertions";
}

/** Typed placeholder for a run that could not probe an entry at all. */
function unavailableEntrypoints(code) {
	return {
		current: { sha: null, status: "unavailable", code },
		latestTag: { tag: null, sha: null, status: "unavailable", code },
	};
}

/**
 * Record two separate facts: whether this checkout's entry loads, and whether
 * the latest release tag's entry loads, on the same installed host. The tag
 * probe is not a verdict about the checkout under test; it exists so a broken
 * historical tag cannot be attributed to the current main in `reports[]`.
 */
async function probeEntrypoints(plan) {
	const output = join(dirname(plan.dependenciesDirectory), "entrypoints.json");
	const probeArgs = [
		join(source, "scripts/probe-entrypoints.mjs"),
		"--repo", source,
		"--modules", join(plan.dependenciesDirectory, "node_modules"),
		"--output", output,
	];
	/* Pin the tag prepare keyed `probeDigest` by. Without the pin the probe
	 * re-resolves "the latest tag" and a tag created between prepare and run
	 * would file its facts under the prepared identity. */
	if (plan.probeTag?.tag) probeArgs.push("--tag", plan.probeTag.tag);
	const result = await runCommand(process.execPath, probeArgs, {
		cwd: source,
		env: safeEnvironment(plan.home),
		timeoutMs: commandTimeout({}, 2 * 60_000),
	});
	if (result.error || result.status !== 0 || !existsSync(output)) return unavailableEntrypoints("PROBE_FAILED");
	try { return JSON.parse(readFileSync(output, "utf8")); }
	catch { return unavailableEntrypoints("PROBE_INVALID"); }
}

async function prepare(args) {
	required(args, "version", "tag", "commit", "pluginSha", "scratch", "report");
	if (!/^dsh-v[0-9A-Za-z.-]+$/.test(args.tag)) throw new Error("Invalid upstream tag");
	if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(args.version)) throw new Error("Invalid Harness version");
	if (!/^[a-f0-9]{40}$/i.test(args.commit) || !/^[a-f0-9]{40}$/i.test(args.pluginSha)) throw new Error("Commit and plugin SHA must be exact 40-character hashes");
	const scratch = absolute(args.scratch, "scratch");
	const reportPath = absolute(args.report, "report");
	const dependenciesDirectory = join(scratch, "dependencies");
	const home = join(scratch, "home");
	mkdirSync(dependenciesDirectory, { recursive: true });
	const dependencies = packageDependencies(args.version);
	writeFileSync(join(dependenciesDirectory, "package.json"), JSON.stringify({ private: true, dependencies }, null, 2) + "\n");
	const install = await runCommand("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], {
		cwd: dependenciesDirectory,
		env: safeEnvironment(home),
		// All three commands share one 25-minute job: 18 minutes plus 7 for its other steps.
		timeoutMs: commandTimeout(args, 6 * 60_000),
	});
	const common = { ...baseReport(args), preparedAt: new Date().toISOString(), dependencies };
	if (install.error || install.status !== 0) {
		const result = classifyInstallFailure(install.output || install.error?.message);
		writeGithubOutput(args.githubOutput, "ready", "false");
		return saveReport(reportPath, {
			...common,
			...result,
			stage: "install",
			entrypoints: unavailableEntrypoints("HOST_NOT_INSTALLED"),
			firstFailure: firstFailure(install.output || install.error?.message),
			outputTail: outputTail(install.output || install.error?.message || ""),
		}, args.githubOutput);
	}
	const lockfile = readFileSync(join(dependenciesDirectory, "package-lock.json"));
	const dependencyDigest = sha256(lockfile);
	const runnerFiles = ["scripts/test-installed-runtime.mjs", "index.js", "package.json"];
	const runnerDigest = sha256(runnerFiles.map(file => `${file}\0${readFileSync(join(source, file))}`).join("\0"));
	const runnerSupportedVersions = extractSupportedVersions(readFileSync(join(source, "scripts/test-installed-runtime.mjs"), "utf8"));
	if (runnerSupportedVersions.length === 0) throw new Error("Could not determine the stock runner's supported Harness versions");
	const comboDigest = buildComboDigest({
		pluginSha: args.pluginSha,
		tag: args.tag,
		commit: args.commit,
		dependencyDigest,
		runnerDigest,
	});
	/* The probe reads two source revisions, not one: this checkout and the
	 * newest `v*` tag. A tag that appears or moves changes the probe facts
	 * without changing the business combination, so the probe gets its own
	 * identity and the cached report is only reusable for the same one. */
	const pluginTag = resolveLatestPluginTag(source);
	const probeDigest = buildProbeDigest({ pluginSha: args.pluginSha, pluginTag, dependencyDigest });
	const plan = {
		...common,
		classification: "PREPARED",
		reason: "dependency lock resolved",
		dependencyDigest,
		runnerDigest,
		runnerSupportedVersions,
		runnerSupportsVersion: runnerSupportedVersions.includes(args.version),
		comboDigest,
		probeDigest,
		probeTag: pluginTag.tag ? pluginTag : null,
		dependenciesDirectory,
		home,
	};
	const planPath = join(scratch, "plan.json");
	writeFileSync(planPath, JSON.stringify(plan, null, 2) + "\n");
	writeGithubOutput(args.githubOutput, "ready", "true");
	writeGithubOutput(args.githubOutput, "plan", planPath);
	writeGithubOutput(args.githubOutput, "combo_digest", comboDigest);
	writeGithubOutput(args.githubOutput, "probe_digest", probeDigest);
	writeGithubOutput(args.githubOutput, "dependency_digest", dependencyDigest);
	writeGithubOutput(args.githubOutput, "runner_digest", runnerDigest);
	return saveReport(reportPath, plan, args.githubOutput);
}

function installedVersions(dependenciesDirectory, dependencies) {
	const versions = {};
	const names = new Set(Object.keys(dependencies));
	if (names.has("@deepseek-ai/dsh")) {
		for (const name of ["cordis", "cordis-plugin-loader", "schemastery", "dsh-agent", "dsh-subagent"])
			names.add(`@deepseek-ai/${name}`);
	}
	for (const name of names) {
		const path = join(dependenciesDirectory, "node_modules", ...name.split("/"), "package.json");
		versions[name] = JSON.parse(readFileSync(path, "utf8")).version;
	}
	return versions;
}

async function run(args) {
	required(args, "plan", "report");
	const plan = JSON.parse(readFileSync(absolute(args.plan, "plan"), "utf8"));
	const reportPath = absolute(args.report, "report");
	const install = await runCommand("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], {
		cwd: plan.dependenciesDirectory,
		env: safeEnvironment(plan.home),
		timeoutMs: commandTimeout(args, 6 * 60_000),
	});
	if (install.error || install.status !== 0) {
		const result = classifyInstallFailure(install.output || install.error?.message);
		return saveReport(reportPath, {
			...plan,
			...result,
			stage: "install",
			entrypoints: unavailableEntrypoints("HOST_NOT_INSTALLED"),
			testedAt: new Date().toISOString(),
			firstFailure: firstFailure(install.output || install.error?.message),
			outputTail: outputTail(install.output || install.error?.message || ""),
		}, args.githubOutput);
	}
	const probe = await probeEntrypoints(plan);
	const runtime = await runCommand(process.execPath, [join(source, "scripts/test-installed-runtime.mjs"), "--modules", join(plan.dependenciesDirectory, "node_modules"), "--candidate-version", plan.version], {
		cwd: source,
		env: safeEnvironment(plan.home),
		timeoutMs: commandTimeout(args, 6 * 60_000),
	});
	const result = classifyRunnerResult({ status: runtime.status, output: runtime.output, error: runtime.error });
	/* The installed tree is only a witness for entrypoint facts when it is the
	 * declared host closure. A runner refusal before boot proves it is not, so
	 * an ENTRY_LOAD_OK measured on it must not be forwarded as evidence for
	 * the planned version. */
	const aligned = alignEntrypoints(alignProbeTag(probe, plan.probeTag), plan.version);
	const entrypoints = result.reason === "test runtime rejected the installed closure" ? refuseEntrypoints(aligned) : aligned;
	return saveReport(reportPath, {
		...plan,
		...result,
		stage: stageFor(result),
		entrypoints,
		candidateRuntime: !plan.runnerSupportsVersion,
		testedAt: new Date().toISOString(),
		installedVersions: installedVersions(plan.dependenciesDirectory, plan.dependencies),
		testExitCode: runtime.status,
		firstFailure: result.classification === "COMPATIBLE" ? "" : firstFailure(runtime.output || runtime.error?.message),
		outputTail: outputTail(runtime.output || runtime.error?.message || ""),
	}, args.githubOutput);
}

function reuse(args) {
	required(args, "cachedReport", "report");
	const previous = JSON.parse(readFileSync(absolute(args.cachedReport, "cached report"), "utf8"));
	return saveReport(absolute(args.report, "report"), {
		...previous,
		classification: "SKIPPED",
		reason: "combination already tested",
		previousClassification: previous.classification,
		previousReason: previous.reason,
		reusedAt: new Date().toISOString(),
	}, args.githubOutput);
}

function cache(args) {
	required(args, "report", "cacheDirectory");
	const reportPath = absolute(args.report, "report");
	const report = JSON.parse(readFileSync(reportPath, "utf8"));
	if (["PREPARED", "INFRA_ERROR", "SKIPPED"].includes(report.classification)) {
		console.log(`Not caching ${report.classification}`);
		return report;
	}
	const directory = absolute(args.cacheDirectory, "cache directory");
	mkdirSync(directory, { recursive: true });
	cpSync(reportPath, join(directory, "report.json"));
	/* The save key embeds this digest: a changed verdict changes the key, so
	 * the immutable cache gains a fresh entry and later restores pick the new
	 * verdict instead of the old one. */
	const resultDigest = sha256(readFileSync(reportPath));
	writeGithubOutput(args.githubOutput, "result_digest", resultDigest.slice(0, 16));
	console.log(`Cached ${report.classification} report at ${directory} (result digest ${resultDigest.slice(0, 16)})`);
	return report;
}

function findReports(directory) {
	const reports = [];
	let entries;
	try { entries = readdirSync(directory, { withFileTypes: true }); }
	catch (error) {
		// download-artifact creates no directory when its pattern matches zero artifacts.
		if (error.code === "ENOENT") return reports;
		throw error;
	}
	for (const entry of entries) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) reports.push(...findReports(path));
		else if (entry.name === "report.json" && statSync(path).isFile()) reports.push({ path, report: JSON.parse(readFileSync(path, "utf8")) });
	}
	return reports;
}

/* Typed report fields. A cached report written before these fields existed is
 * normalized to an explicit `unknown`/`unavailable`; it never borrows the
 * current run's evidence, and it never disappears from `reports[]`. */
const REPORT_STAGES = new Set(["install", "test-framework", "business-assertions"]);
const ENTRYPOINT_STATUSES = new Set(["ok", "failed", "unavailable"]);

function entrypointFact(value, fallbackSha) {
	const sha = /^[a-f0-9]{40}$/i.test(String(value?.sha ?? "")) ? String(value.sha).toLowerCase()
		: /^[a-f0-9]{40}$/i.test(String(fallbackSha ?? "")) ? String(fallbackSha).toLowerCase() : null;
	return {
		sha,
		status: ENTRYPOINT_STATUSES.has(value?.status) ? value.status : "unavailable",
		code: typeof value?.code === "string" && value.code.length > 0 ? sanitizeReportText(value.code, 80) : "UNRECORDED",
	};
}

function normalizeEntrypoints(report) {
	const value = report?.entrypoints && typeof report.entrypoints === "object" ? report.entrypoints : {};
	const latestTag = value.latestTag && typeof value.latestTag === "object" ? value.latestTag : {};
	const normalized = {
		current: entrypointFact(value.current, report?.pluginSha),
		latestTag: {
			tag: typeof latestTag.tag === "string" && latestTag.tag.length > 0 ? sanitizeReportText(latestTag.tag, 120) : null,
			...entrypointFact(latestTag, null),
		},
	};
	/* The host version is what binds these facts to the declared Harness
	 * version. It is preserved only when the probe recorded a real string; a
	 * report that recorded none must not gain an invented one. */
	if (typeof value.hostVersion === "string" && value.hostVersion.length > 0) normalized.hostVersion = sanitizeReportText(value.hostVersion, 80);
	return normalized;
}

function normalizeReport(item) {
	const report = item.report;
	return {
		artifactPath: item.path,
		...report,
		stage: REPORT_STAGES.has(report.stage) ? report.stage : "unknown",
		entrypoints: normalizeEntrypoints(report),
	};
}

function aggregate(args) {
	required(args, "reportsDirectory", "output", "markdown");
	const reports = findReports(absolute(args.reportsDirectory, "reports directory"));
	const expectedCount = args.expectedCount === undefined ? reports.length : Number(args.expectedCount);
	if (!Number.isInteger(expectedCount) || expectedCount < 0) throw new Error("--expected-count must be a non-negative integer");
	const terminal = new Set(TERMINAL_CLASSIFICATIONS);
	/* An intermediate (PREPARED), unknown, or malformed classification is an
	 * infrastructure failure of the run that produced it, never a valid
	 * verdict; SKIPPED borrows its recorded previous terminal state. */
	const effectiveOf = (report) => {
		if (report.classification === "SKIPPED" && terminal.has(report.previousClassification)) return report.previousClassification;
		return terminal.has(report.classification) ? report.classification : "INFRA_ERROR";
	};
	const expectedTargets = args.expectedTargets === undefined ? null : JSON.parse(args.expectedTargets);
	if (expectedTargets !== null && !Array.isArray(expectedTargets)) throw new Error("--expected-targets must be a JSON array");
	if (args.pluginSha !== undefined && !/^[a-f0-9]{40}$/i.test(args.pluginSha)) throw new Error("--plugin-sha must be an exact 40-character hash");
	const problems = [];
	if (reports.length !== expectedCount) problems.push({ problem: "report-count-mismatch", expected: expectedCount, actual: reports.length });
	if (expectedTargets !== null && expectedTargets.length !== expectedCount) problems.push({ problem: "target-count-mismatch", expected: expectedCount, actual: expectedTargets.length });
	const reportsByTag = new Map();
	for (const { path, report } of reports) {
		if (typeof report?.tag === "string" && report.tag.length > 0) reportsByTag.set(report.tag, [...(reportsByTag.get(report.tag) ?? []), report]);
		else problems.push({ problem: "unowned-report", artifactPath: path });
	}
	if (expectedTargets !== null) {
		for (const target of expectedTargets) {
			const found = reportsByTag.get(target.tag) ?? [];
			if (found.length === 0) problems.push({ tag: target.tag, problem: "missing-report" });
			else if (found.length > 1) problems.push({ tag: target.tag, problem: "duplicate-report", count: found.length });
			else {
				const report = found[0];
				if (report.version !== target.version || report.commit !== target.commit) problems.push({ tag: target.tag, problem: "target-mismatch" });
				else if (!/^[a-f0-9]{40}$/i.test(String(report.pluginSha ?? ""))) problems.push({ tag: target.tag, problem: "missing-plugin-sha" });
			}
		}
		for (const tag of reportsByTag.keys()) {
			if (!expectedTargets.some(target => target.tag === tag)) problems.push({ tag, problem: "unexpected-report" });
		}
	}
	/* A COMPATIBLE verdict (this run or cached) must carry executed-test
	 * evidence under the same shared rule the classifier and the cache
	 * inspector use — see evaluateTestEvidence in the core module. */
	const hasEvidence = (report) => report.testExitCode === 0 && evaluateTestEvidence(report.testSummary).ok;
	for (const { report } of reports) {
		if (!terminal.has(report.classification) && !(report.classification === "SKIPPED" && terminal.has(report.previousClassification))) {
			problems.push({ tag: report.tag, problem: "invalid-classification", classification: report.classification });
		}
		if (args.pluginSha !== undefined && report.pluginSha !== args.pluginSha) {
			problems.push({ tag: report.tag, problem: "plugin-sha-mismatch" });
		}
		else if (args.pluginSha === undefined && !/^[a-f0-9]{40}$/i.test(String(report.pluginSha ?? ""))) {
			problems.push({ tag: report.tag, problem: "missing-plugin-sha" });
		}
		if (effectiveOf(report) === "COMPATIBLE" && !hasEvidence(report)) {
			problems.push({ tag: report.tag, problem: "missing-test-evidence" });
		}
	}
	const complete = reports.length === expectedCount && problems.length === 0;
	const counts = {}, effectiveCounts = {};
	for (const { report } of reports) {
		counts[report.classification] = (counts[report.classification] ?? 0) + 1;
		const effective = effectiveOf(report);
		effectiveCounts[effective] = (effectiveCounts[effective] ?? 0) + 1;
	}
	// An unfinished or missing report still owes an alert for the discovered target.
	// Keep raw evidence and the failed gate; never forward an unvalidated healthy verdict.
	const notificationReports = expectedTargets === null ? reports.map(({ report }) => report) : expectedTargets.map(target => {
		const faults = problems.filter(problem => problem.tag === target.tag || !expectedTargets.some(expected => expected.tag === problem.tag));
		if (faults.length === 0) return reportsByTag.get(target.tag)[0];
		return {
			tag: target.tag, version: target.version, commit: target.commit,
			pluginSha: args.pluginSha ?? target.pluginSha ?? "",
			classification: "INFRA_ERROR", reason: "compatibility report incomplete or invalid",
			firstFailure: faults.map(({ problem }) => problem).join(", "),
		};
	});
	const value = { capturedAt: new Date().toISOString(), expectedCount, reportCount: reports.length, complete, ...(problems.length > 0 ? { problems } : {}), counts, effectiveCounts, reports: reports.map(normalizeReport), notificationReports };
	writeFileSync(absolute(args.output, "output"), JSON.stringify(value, null, 2) + "\n");
	const lines = [
		"# Upstream compatibility watch",
		"",
		"| Harness tag | Commit | Result | Reason |",
		"| --- | --- | --- | --- |",
		...value.reports.map(({ tag, commit, classification, previousClassification, reason }) =>
			`| \`${sanitizeReportText(tag)}\` | \`${sanitizeReportText(commit).slice(0, 12)}\` | **${sanitizeReportText(classification)}${previousClassification ? ` (${sanitizeReportText(previousClassification)})` : ""}** | ${sanitizeReportText(reason)} |`),
		"",
		...(complete ? [] : [
			`**INFRA_ERROR:** expected ${expectedCount} valid reports but received ${reports.length}${problems.length > 0 ? ` with ${problems.length} validation problem(s): ${problems.map(problem => `${problem.tag ?? "?"}:${problem.problem}`).join(", ")}` : ""}.`,
			"",
		]),
		"`NOT_VERIFIED` is not an incompatibility result. It means the stock runner or published dependency set could not test that version.",
		"This report is not release or upgrade approval.",
	];
	const markdown = lines.join("\n") + "\n";
	writeFileSync(absolute(args.markdown, "markdown"), markdown);
	if (args.stepSummary) appendFileSync(absolute(args.stepSummary, "step summary"), markdown);
	/* Gate flags read the EFFECTIVE verdict: a cached (SKIPPED) result keeps
	 * the verdict it recorded, and this run's skip bookkeeping travels only
	 * through skipped_count. */
	writeGithubOutput(args.githubOutput, "has_incompatible", String(Boolean(effectiveCounts.INCOMPATIBLE)));
	writeGithubOutput(args.githubOutput, "has_infra_error", String(Boolean(effectiveCounts.INFRA_ERROR) || !complete));
	writeGithubOutput(args.githubOutput, "has_not_verified", String(Boolean(effectiveCounts.NOT_VERIFIED)));
	writeGithubOutput(args.githubOutput, "skipped_count", String(counts.SKIPPED ?? 0));
	writeGithubOutput(args.githubOutput, "report_count", String(reports.length));
	writeGithubOutput(args.githubOutput, "complete", String(complete));
	console.log(markdown);
	return value;
}

/**
 * Validate a restored cache entry against the combination about to run: the
 * cached report must belong to this exact comboDigest and carry a terminal
 * classification. Only then may the run skip re-testing; a changed verdict or
 * a stale entry forces a fresh run, whose save key embeds the new result
 * digest so GitHub's immutable cache grows a fresh entry instead of serving
 * the old verdict forever.
 */
function inspect(args) {
	required(args, "cacheDirectory", "comboDigest");
	const reportPath = join(absolute(args.cacheDirectory, "cache directory"), "report.json");
	if (!existsSync(reportPath)) {
		writeGithubOutput(args.githubOutput, "skip", "false");
		return;
	}
	const report = JSON.parse(readFileSync(reportPath, "utf8"));
	const terminal = new Set(TERMINAL_CLASSIFICATIONS);
	/* Cache inspection reuses the shared evidence rule: a cached COMPATIBLE
	 * without executed-test evidence forces a re-run instead of a skip. */
	const evidenceOk = (report.classification === "COMPATIBLE" || (report.classification === "SKIPPED" && report.previousClassification === "COMPATIBLE"))
		? report.testExitCode === 0 && evaluateTestEvidence(report.testSummary).ok
		: true;
	const valid = report.comboDigest === args.comboDigest
		/* The probe identity is separate from the business combination: a new or
		 * moved plugin source tag changes the probed facts without touching the
		 * combination, so a report that probed a different tag must not be
		 * reused for entrypoint facts. */
		&& (args.probeDigest === undefined || report.probeDigest === args.probeDigest)
		&& (terminal.has(report.classification) || (report.classification === "SKIPPED" && terminal.has(report.previousClassification)))
		&& evidenceOk;
	writeGithubOutput(args.githubOutput, "skip", String(valid));
	if (valid) writeGithubOutput(args.githubOutput, "cachedReport", reportPath);
}

const args = parseArgs(process.argv.slice(2));
if (args.command === "prepare") await prepare(args);
else if (args.command === "run") await run(args);
else if (args.command === "reuse") reuse(args);
else if (args.command === "cache") cache(args);
else if (args.command === "inspect") inspect(args);
else if (args.command === "aggregate") aggregate(args);
else throw new Error(`Unknown command: ${args.command}`);
