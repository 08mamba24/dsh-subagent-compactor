/**
 * The entrypoint probe is the watcher's only direct evidence that a plugin
 * source tree loads on a host at all. These tests use a synthetic git repo so
 * they never depend on the real plugin's history or on installed DSH packages.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repository = fileURLToPath(new URL("../", import.meta.url));
const probe = join(repository, "scripts/probe-entrypoints.mjs");

function temporary(t) {
	const directory = mkdtempSync(join(tmpdir(), "dsh-entrypoint-probe-test-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

function git(repo, ...args) {
	const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	return result.stdout.trim();
}

function fixture(t) {
	const repo = temporary(t);
	git(repo, "init", "--quiet");
	git(repo, "config", "user.email", "test@example.invalid");
	git(repo, "config", "user.name", "Test");
	// A host package that only exports its root: the old plugin imported
	// `brand` from such a package and failed with ERR_PACKAGE_PATH_NOT_EXPORTED.
	const host = join(repo, "node_modules/fake-host");
	mkdirSync(host, { recursive: true });
	writeFileSync(join(host, "package.json"), JSON.stringify({ name: "fake-host", type: "module", exports: { ".": "./index.js" } }));
	writeFileSync(join(host, "index.js"), "export const brand = 1;\n");
	writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "fixture-plugin", type: "module", exports: { ".": "./index.js" } }));
	writeFileSync(join(repo, "index.js"), 'import { brand } from "fake-host/brand";\nexport default brand;\n');
	git(repo, "add", "package.json", "index.js");
	git(repo, "commit", "--quiet", "-m", "old entry");
	git(repo, "tag", "v1.3.3");
	writeFileSync(join(repo, "index.js"), 'import { brand } from "fake-host";\nexport default brand;\n');
	git(repo, "add", "index.js");
	git(repo, "commit", "--quiet", "-m", "current entry");
	return { repo, hostModules: join(repo, "node_modules") };
}

function runProbe(t, { repo, hostModules }, ...extra) {
	const output = join(temporary(t), "entrypoints.json");
	const result = spawnSync(process.execPath, [probe, "--repo", repo, "--modules", hostModules, "--output", output, ...extra], { encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(readFileSync(output, "utf8"));
}

test("probe separates the current checkout from a broken release tag", t => {
	const { repo, hostModules } = fixture(t);
	const value = runProbe(t, { repo, hostModules });
	assert.equal(value.current.status, "ok", JSON.stringify(value));
	assert.equal(value.current.code, "OK");
	assert.match(value.current.sha, /^[a-f0-9]{40}$/);
	assert.deepEqual(
		{ tag: value.latestTag.tag, status: value.latestTag.status, code: value.latestTag.code },
		{ tag: "v1.3.3", status: "failed", code: "ERR_PACKAGE_PATH_NOT_EXPORTED" },
		"the old tag's removed subpath is a fact about that tag",
	);
	assert.notEqual(value.latestTag.sha, value.current.sha);
});

test("probe reports an explicit tag and a missing tag honestly", t => {
	const { repo, hostModules } = fixture(t);
	const explicit = runProbe(t, { repo, hostModules }, "--tag", "v1.3.3");
	assert.equal(explicit.latestTag.status, "failed");
	assert.equal(explicit.latestTag.tag, "v1.3.3");

	const plain = temporary(t);
	git(plain, "init", "--quiet");
	git(plain, "config", "user.email", "test@example.invalid");
	git(plain, "config", "user.name", "Test");
	writeFileSync(join(plain, "package.json"), JSON.stringify({ name: "no-tag", type: "module" }));
	writeFileSync(join(plain, "index.js"), "export default 1;\n");
	git(plain, "add", "package.json", "index.js");
	git(plain, "commit", "--quiet", "-m", "only commit");
	const value = runProbe(t, { repo: plain, hostModules });
	assert.equal(value.current.status, "ok");
	assert.deepEqual(value.latestTag, { tag: null, sha: null, status: "unavailable", code: "TAG_NOT_FOUND" });
});
