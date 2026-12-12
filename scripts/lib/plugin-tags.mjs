import { spawnSync } from "node:child_process";

const SHA = /^[a-f0-9]{40}$/;

/**
 * The plugin's own highest `v*` source tag and the commit it resolves to.
 *
 * This is the tag the entrypoint probe loads as its historical fact. Both the
 * probe and the watcher's cache identity read it through this one function, so
 * "the latest source tag" can never mean two different revisions in one run.
 * A repository without tags, or a tag whose commit cannot be resolved, is
 * reported explicitly instead of guessed.
 */
export function resolveLatestPluginTag(repo) {
	const listed = spawnSync("git", ["-C", repo, "tag", "--list", "v*", "--sort=-v:refname"], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
	if (listed.status !== 0) return { tag: null, sha: null };
	const tag = String(listed.stdout ?? "").split(/\r?\n/).filter(Boolean)[0];
	if (!tag) return { tag: null, sha: null };
	const resolved = spawnSync("git", ["-C", repo, "rev-parse", `${tag}^{commit}`], { encoding: "utf8" });
	const sha = resolved.status === 0 ? String(resolved.stdout ?? "").trim().toLowerCase() : "";
	return { tag, sha: SHA.test(sha) ? sha : null };
}
