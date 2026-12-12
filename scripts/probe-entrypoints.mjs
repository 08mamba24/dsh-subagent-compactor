#!/usr/bin/env node
/**
 * Load the plugin entry of two exact source revisions against one installed
 * host tree: the current checkout and the latest release tag.
 *
 * A source tag that fails to load is a fact about that tag, not about the
 * current main. The compatibility report records both probes separately so a
 * broken historical tag can never be read as a regression of the checkout
 * under test. The probe imports the real entry (including its peer packages)
 * and reports only the typed outcome; it does not mount the plugin, and an
 * entry that needs a Cordis context may still fail here without that being a
 * product verdict. Callers treat `failed` as "this source tree's entry does
 * not load on this host", never as a compatibility classification.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

const USAGE = "Usage: node scripts/probe-entrypoints.mjs --repo /absolute/repo --modules /absolute/node_modules --output /absolute/entrypoints.json [--current <ref>] [--tag <tag>]";
const SHA = /^[a-f0-9]{40}$/i;
const PROBE_SOURCE = [
	'import { pathToFileURL } from "node:url";',
	"const entry = pathToFileURL(process.argv[1]).href;",
	"try {",
	"\tawait import(entry);",
	'\tconsole.log(JSON.stringify({ status: "ok", code: "OK" }));',
	"} catch (error) {",
	"\tconsole.log(JSON.stringify({",
	'\t\tstatus: "failed",',
	'\t\tcode: String(error.code || error.name || "ERROR").slice(0, 80),',
	'\t\tmessage: String(error.message || error).split("\\n")[0].slice(0, 200),',
	"\t}));",
	"}",
].join("\n");

function parseArgs(argv) {
	const values = {};
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index], value = argv[index + 1];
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

function git(repo, args) {
	const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
	if (result.status !== 0) throw Object.assign(new Error(result.stderr.trim() || `git ${args.join(" ")} failed`), { code: "GIT_FAILED" });
	return result.stdout.trim();
}

function entryOf(directory) {
	const pkg = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
	let entry = pkg.main ?? "index.js";
	const dot = pkg.exports && typeof pkg.exports === "object" ? pkg.exports["."] : undefined;
	if (typeof dot === "string") entry = dot;
	else if (dot && typeof dot === "object") entry = dot.import ?? dot.default ?? entry;
	return entry;
}

function extract(repo, ref, scratch) {
	const archive = spawnSync("git", ["-C", repo, "archive", "--format=tar", ref], { maxBuffer: 64 * 1024 * 1024 });
	if (archive.status !== 0) throw Object.assign(new Error(archive.stderr.toString().trim() || `git archive ${ref} failed`), { code: "GIT_ARCHIVE_FAILED" });
	const directory = mkdtempSync(join(scratch, "entry-"));
	const tar = spawnSync("tar", ["-x", "-C", directory], { input: archive.stdout, stdio: ["pipe", "ignore", "pipe"] });
	if (tar.status !== 0) throw Object.assign(new Error(tar.stderr.toString().trim() || "tar extraction failed"), { code: "TAR_FAILED" });
	return directory;
}

function probe(ref, { repo, modules, scratch }) {
	const sha = git(repo, ["rev-parse", `${ref}^{commit}`]).toLowerCase();
	if (!SHA.test(sha)) throw Object.assign(new Error(`Unexpected commit for ${ref}`), { code: "GIT_REVISION_INVALID" });
	let directory;
	try {
		directory = extract(repo, ref, scratch);
		symlinkSync(modules, join(directory, "node_modules"), "dir");
		const entry = join(directory, entryOf(directory));
		if (!existsSync(entry)) return { sha, status: "failed", code: "ENTRY_NOT_FOUND" };
		const result = spawnSync(process.execPath, ["--input-type=module", "-e", PROBE_SOURCE, entry], {
			cwd: directory,
			encoding: "utf8",
			timeout: 30_000,
			env: { ...process.env, NO_COLOR: "1" },
		});
		const line = String(result.stdout ?? "").trim().split(/\r?\n/).at(-1);
		let parsed;
		try { parsed = JSON.parse(line); }
		catch { return { sha, status: "unavailable", code: result.error?.code ?? "PROBE_CRASHED", message: String(result.stderr ?? "").split("\n")[0].slice(0, 200) }; }
		return { sha, status: parsed.status === "ok" ? "ok" : "failed", code: parsed.code ?? "ERROR", ...(parsed.message ? { message: parsed.message } : {}) };
	} finally {
		if (directory) rmSync(directory, { recursive: true, force: true });
	}
}

function latestTag(repo) {
	const tag = git(repo, ["tag", "--list", "v*", "--sort=-v:refname"]).split(/\r?\n/).filter(Boolean)[0];
	if (!tag) return undefined;
	try { return { tag, sha: git(repo, ["rev-parse", `${tag}^{commit}`]).toLowerCase() }; }
	catch { return { tag, sha: null }; }
}

function main(argv) {
	const args = parseArgs(argv);
	required(args, "repo", "modules", "output");
	const repo = absolute(args.repo, "repo");
	const modules = absolute(args.modules, "modules");
	const output = absolute(args.output, "output");
	const scratch = mkdtempSync(join(tmpdir(), "dsh-entrypoint-probe-"));
	const value = { schemaVersion: 1, probedAt: new Date().toISOString(), hostVersion: null, current: null, latestTag: null };
	try {
		const hostPackage = join(modules, "@deepseek-ai/dsh-subagent/package.json");
		if (existsSync(hostPackage)) value.hostVersion = JSON.parse(readFileSync(hostPackage, "utf8")).version;
		const currentRef = args.current ?? "HEAD";
		try { value.current = probe(currentRef, { repo, modules, scratch }); }
		catch (error) { value.current = { sha: null, status: "unavailable", code: error.code ?? "PROBE_FAILED", message: String(error.message).split("\n")[0].slice(0, 200) }; }
		let tagRecord;
		try { tagRecord = args.tag ? { tag: args.tag, sha: git(repo, ["rev-parse", `${args.tag}^{commit}`]).toLowerCase() } : latestTag(repo); }
		catch (error) { tagRecord = { tag: args.tag ?? null, sha: null, error }; }
		if (!tagRecord?.tag) value.latestTag = { tag: null, sha: null, status: "unavailable", code: "TAG_NOT_FOUND" };
		else {
			const base = { tag: tagRecord.tag, sha: tagRecord.sha };
			try { value.latestTag = { ...base, ...probe(tagRecord.tag, { repo, modules, scratch }) }; }
			catch (error) { value.latestTag = { ...base, status: "unavailable", code: error.code ?? "PROBE_FAILED", message: String(error.message).split("\n")[0].slice(0, 200) }; }
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	mkdirSync(dirname(output), { recursive: true });
	writeFileSync(output, JSON.stringify(value, null, 2) + "\n");
	console.log(JSON.stringify({ current: value.current.status, latestTag: value.latestTag.status }));
	return 0;
}

try {
	process.exitCode = main(process.argv.slice(2));
} catch (error) {
	console.error(error.message);
	console.error(USAGE);
	process.exitCode = 2;
}
