import z from "@deepseek-ai/schemastery";
import { mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path, { basename, dirname, isAbsolute, join, sep } from "node:path";
import { homedir } from "node:os";
import { isAbsolute as isAbsolute$1, join as join$1 } from "node:path/posix";
import { createHash } from "node:crypto";
//#region src/mount-once.ts
/**
* Host single-instance guard shared by the plugin family. The family bundle
* (dsh-web-all / dsh-skins) namespaces every child row id (web-ui-*), so
* the loader accepts a standalone install of the same package side by side;
* without this guard the second instance would still re-register the same
* webserver routes, tools, settings namespaces, and system-prompt sections
* and fail the boot. mountOnce makes a mount of an already-mounted package a
* no-op for as long as the first instance lives (the browser half is already
* deduped by package name in the client module host).
*
* A no-op is only safe while the holder is ALIVE. The holder can be disposed
* long after the refused mount ran its course: the Host reloads a profile by
* creating the new loader entries before the old ones are torn down (a
* plugin-manager enable/disable/install write, a settings-driven row reload,
* HMR), so the new aggregate shell entry mounts its family plugin while the
* previous entry still owns the name. Dropping that refused mount lost the
* plugin for good - the previous entry then disposed its own mount, releasing
* the name with nobody left to take it, and the family row stayed listed as
* active while its host routes 404ed (the task-board panel showed
* "board.hostError.notMounted", no degraded record appeared, and only a Host
* restart recovered it).
*
* The refused mount is therefore QUEUED, not dropped, and replayed the moment
* the holder releases the name - if the waiting fiber is still alive then. The
* single-instance guarantee is unchanged: exactly one mount is live per
* package name, and the replay re-enters the guard so a later mount still
* dedupes against it.
*
* The registry rides a global symbol so two module instances of the same
* package (npm copy vs repository link) still share one verdict. That symbol
* is a CROSS-REPOSITORY contract, not this file's private state: the four
* satellite packages (dsh-skins / dsh-pet / dsh-presets /
* dsh-community-plugins) are separate repositories carrying their own copy of
* this guard, rebuilt on their own schedule, so the value under `MOUNTED`
* must keep the shape every published copy reads (a `Set` of package names
* with `has`/`add`/`delete`). The wait queues this guard added therefore live
* under their own additive key, and the registry reads back a `Set` even when
* some other build left a different value there. Changing `MOUNTED`'s shape
* in place broke that contract once: a satellite's legacy copy created a
* `Set`, the family's new copy read it as a `Map`, and every family row
* mounted after it failed with "claims.get is not a function".
*
* cordis `ctx.effect` runs its callback immediately and treats the callback's
* return value as the fiber disposer, so the unmarker is returned, not run.
*/
/** Published cross-repository contract: package names currently mounted. */
const MOUNTED = Symbol.for("dsh-web.mounted-plugins");
/** Additive key this guard owns: refused mounts waiting for the name. */
const WAITERS = Symbol.for("dsh-web.mounted-plugins.waiters");
/**
* The shared name registry, always a `Set` whatever another build stored here:
* a foreign value (an interim shape, a hand-written global) must not take every
* family plugin down with it.
* @returns the process-wide set of mounted package names.
*/
function mountedSet() {
	const registry = globalThis;
	const existing = registry[MOUNTED];
	if (existing instanceof Set) return existing;
	const created = /* @__PURE__ */ new Set();
	registry[MOUNTED] = created;
	return created;
}
/** Queue per package name for mounts refused while a holder was alive. */
function mountWaiters() {
	const registry = globalThis;
	return registry[WAITERS] ??= /* @__PURE__ */ new Map();
}
/**
* Wrap a cordis plugin apply so the package runs at most once per process.
* The first mount registers normally and releases the name when its fiber
* disposes; a mount refused while that name is held waits for the release and
* then runs, unless its own fiber disposes first.
* @param packageName - npm package identity shared by every install source.
* @param fn - the original plugin apply.
* @returns an apply of the same shape.
*/
function mountOnce(packageName, fn) {
	const mount = (...args) => {
		const mounted = mountedSet();
		const ctx = args[0];
		if (mounted.has(packageName)) {
			const waiters = mountWaiters();
			const queue = waiters.get(packageName) ?? [];
			let alive = true;
			const pending = { run: () => {
				if (alive) mount(...args);
			} };
			ctx?.effect?.(() => () => {
				alive = false;
				const index = queue.indexOf(pending);
				if (index >= 0) queue.splice(index, 1);
			});
			queue.push(pending);
			waiters.set(packageName, queue);
			return;
		}
		mounted.add(packageName);
		ctx?.effect?.(() => () => {
			mounted.delete(packageName);
			const waiters = mountWaiters();
			const queue = waiters.get(packageName);
			if (queue === void 0) return;
			waiters.delete(packageName);
			for (const waiter of queue.splice(0)) queueMicrotask(() => {
				waiter.run();
			});
		});
		return fn(...args);
	};
	return mount;
}
//#endregion
//#region src/dsh-home.ts
/**
* DSH_HOME and DSH_AGENTS_HOME resolution shared by the plugin family's Host
* halves: environment overrides win (blank values treated as unset), then the
* platform home fallbacks follow — mirroring `@deepseek-ai/dsh-home-paths`.
*/
/** Expand a leading ~ (or ~user) in a path, platform-style. */
function expandHome(path, home = homedir()) {
	const j = home.startsWith("/") ? join$1 : join;
	if (path === "~") return home;
	if (path.startsWith("~/") || path.startsWith("~\\")) return j(home, path.slice(2));
	return path;
}
function resolveUserRoot(envValue, defaultDirName, home) {
	const isPosix = home.startsWith("/");
	const j = isPosix ? join$1 : join;
	const isAbs = isPosix ? isAbsolute$1 : isAbsolute;
	if (envValue !== void 0 && envValue.trim() !== "") {
		const expanded = expandHome(envValue.trim(), home);
		return isAbs(expanded) ? expanded : j(process.cwd(), expanded);
	}
	return j(home, defaultDirName);
}
/**
* Resolve the DSH home directory.
* @param env - process environment to read DSH_HOME from.
* @param home - platform home directory fallback (test seam).
* @returns the absolute DSH home path.
*/
function resolveDshHome(env = process.env, home = homedir()) {
	return resolveUserRoot(env.DSH_HOME, ".dsh", home);
}
/** Resolve the DSH home directory from the live environment. */
function dshHome() {
	return resolveDshHome();
}
//#endregion
//#region src/loopback.ts
/** IPv4 127/8 predicate (four decimal octets, first == 127). */
function isIPv4Loopback(v4) {
	const parts = v4.split(".");
	return parts.length === 4 && parts[0] === "127" && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}
/** Whether a socket remote address names the loopback range (127/8, ::1, IPv4-mapped). */
function isLoopbackAddress(address) {
	if (address === void 0) return false;
	const normalized = address.toLowerCase();
	if (normalized === "::1") return true;
	if (normalized.startsWith("::ffff:")) return isIPv4Loopback(normalized.slice(7));
	return isIPv4Loopback(normalized);
}
/** Whether a normalized URL hostname names the loopback authority (localhost, [::1], 127/8). */
function isLoopbackHostname(hostname) {
	if (hostname === "localhost" || hostname === "[::1]") return true;
	return isIPv4Loopback(hostname);
}
/**
* Whether a reverse proxy stood between the client and this host: the request
* carries CF-Connecting-IP or X-Forwarded-For. Either header is stamped by a
* hop that forwards traffic, so the request did not originate on this machine.
* @param request - node HTTP request.
* @returns true when a forwarding header is present.
*/
function isProxiedRequest(request) {
	return request.headers["cf-connecting-ip"] !== void 0 || request.headers["x-forwarded-for"] !== void 0;
}
/**
* Request-level trust fence: a loopback socket address AND a loopback Host
* header, plus browser same-origin markers. The socket address is
* authoritative for a direct connection; a request that carries a forwarding
* header is refused outright, because a proxy in front of the host makes both
* the socket address and the Host header describe the proxy rather than the
* client. X-Forwarded-For is therefore never evidence *for* loopback.
*/
function isLoopbackRequest(request) {
	if (!isLoopbackAddress(request.socket.remoteAddress)) return false;
	if (isProxiedRequest(request)) return false;
	const host = request.headers.host;
	if (typeof host !== "string") return false;
	let hostUrl;
	try {
		hostUrl = new URL("http://" + host);
	} catch {
		return false;
	}
	if (!isLoopbackHostname(hostUrl.hostname)) return false;
	if (request.headers["sec-fetch-site"] === "cross-site") return false;
	const origin = request.headers.origin;
	if (origin === void 0) return true;
	try {
		return new URL(origin).host === hostUrl.host;
	} catch {
		return false;
	}
}
//#endregion
//#region src/http.ts
/** Default body cap for readJsonBody: 64 KiB. */
const DEFAULT_JSON_BODY_MAX_BYTES = 64 * 1024;
/** Family-default JSON response headers; callers may append or override. */
const JSON_HEADERS = {
	"content-type": "application/json; charset=utf-8",
	"referrer-policy": "no-referrer"
};
/**
* Lenient bounded body reader: parse a request body as JSON, or null on an
* empty body, invalid JSON, or a body past maxBytes (default 64 KiB).
* Overflow destroys the request instead of draining the remainder (no drain
* call, matching the current repo-wide behavior); callers must not keep
* reading the request afterwards. With objectOnly, non-JSON-object payloads
* also yield null.
*/
async function readJsonBody(req, opts = {}) {
	const maxBytes = opts.maxBytes ?? DEFAULT_JSON_BODY_MAX_BYTES;
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		const buffer = chunk;
		size += buffer.length;
		if (size > maxBytes) {
			req.destroy();
			return null;
		}
		chunks.push(buffer);
	}
	const text = Buffer.concat(chunks).toString("utf8");
	if (text === "") return null;
	try {
		const parsed = JSON.parse(text);
		if (opts.objectOnly && !isJsonObject(parsed)) return null;
		return parsed;
	} catch {
		return null;
	}
}
/** Whether a value is a JSON object: typeof object, not null, not an array. */
function isJsonObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/**
* Request init that asks a remote origin for an uncompressed body.
*
* The DSH host boots `@deepseek-ai/dsh-http-proxy`, whose top-level import of
* the npm `undici` copy replaces the legacy `undici.globalDispatcher.1` slot
* Node's built-in `fetch()` reads. That cross-major wrapper drops the
* `content-encoding` header and automatic decompression, so a plain fetch
* resolves to raw gzip/brotli/zstd bytes — compressed noise no JSON or text
* consumer can read. Every host fetch that parses a remote body must request
* identity encoding. Caller headers survive; `accept-encoding` is forced to
* `identity` because a caller value has no decoder behind it in this host.
* @param init - the caller's request init (signal, headers, method, ...).
* @returns a copy with `accept-encoding: identity` merged in.
*/
function withIdentityEncoding(init = {}) {
	const headers = new Headers(init.headers);
	headers.set("accept-encoding", "identity");
	return {
		...init,
		headers
	};
}
/**
* Write one JSON response. Default headers are the family defaults
* (content-type and referrer-policy); caller headers are appended or
* override them.
*/
function writeJson(res, status, body, headers = {}) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		...JSON_HEADERS,
		...headers
	});
	res.end(payload);
}
//#endregion
//#region src/core/installer.ts
/**
* Market asset installer core: builds the download plan from the public
* dsh-market.com manifest and writes it into the DSH home asset
* directories ($DSH_HOME/skins/<id>, $DSH_HOME/pets/<id>,
* $DSH_HOME/agent-presets/<id>).
*
* A `preset` install lands in the preset LIBRARY ($DSH_HOME/agent-presets/<id>):
* a downloaded composition stays inert on disk until the preset center
* declares it to the agent-preset registry, because a preset is code.
*
* Security model (host half):
*  - the manifest is fetched from MARKET_ORIGIN only;
*  - every relative path comes from that manifest and is validated against
*    a conservative allowlist (no '..', no absolute paths, no empty parts);
*  - the download URL is rebuilt from the validated rel, never taken from
*    the client (the client only sends the asset id);
*  - the manifest and every downloaded file are size-capped (1 MiB manifest,
*    2000 files per asset, 200 MiB per file) and every fetch has a bounded
*    per-attempt timeout (120 s by default) with exponential backoff, so a
*    hostile manifest cannot exhaust host memory or disk while a slow or
*    transiently unavailable origin still has a real chance to answer
*    (issues #1941);
*  - writes are staged in a hidden sibling of the destination — the parent
*    directory's '.' + <id> + '.install-<suffix>' — and renamed into place
*    only after every file downloaded successfully, so a failed install never
*    leaves a half-written asset directory. Staging and destination share one
*    directory, so the rename stays an atomic same-volume move. Consumers that
*    skip dot entries — the pet registry and the preset library do — never
*    list it; the skin center lists every directory and refuses one whose
*    skin.json is missing or whose manifest id differs from the directory
*    name, so its refusal is that consistency check, not a name filter (issue
*    #1952);
*  - an existing directory is replaced only with force (the UI confirms);
*  - every install records dsh-market.provenance.json (sha256 of each
*    installed file, pinned to MARKET_ORIGIN), so consumers like the skin
*    center can tell official-market content — same-review code built from
*    the dsh-web repository — apart from hand-dropped directories
*    (issue #1073).
* @module @linxin666/dsh-client-ui-market/core
*/
const MARKET_ORIGIN = "https://dsh-market.com";
/** Provenance manifest written into every installed asset directory. */
const PROVENANCE_FILENAME = "dsh-market.provenance.json";
/**
* Max files one asset may declare. Frame-sequence (frames2d) pets are
* per-frame image sets that legitimately run past a thousand files (issue
* #1578), so the cap must clear the largest published asset; installer.test.ts
* pins the exact value and scripts/market-build rejects any catalog entry that
* crosses it, so content and installer policy cannot drift apart.
*/
const MAX_FILES_PER_ASSET = 2e3;
/** DSH home directory per asset kind (presets land in the inert library). */
const KIND_DIR = {
	skin: "skins",
	pet: "pets",
	preset: "agent-presets"
};
/** Manifest basename per asset kind (dsh-market.com/manifest/<name>.json). */
const KIND_MANIFEST = {
	skin: "skins",
	pet: "pets",
	preset: "presets"
};
/** Asset id rule per kind: presets must match the official preset directory rule. */
const KIND_ID_RE = {
	skin: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
	pet: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
	preset: /^[a-z0-9][a-z0-9-]*$/
};
const SAFE_REL_RE = /^[A-Za-z0-9._][A-Za-z0-9._\-/]{0,199}$/;
/** Whether one manifest-relative path passes the conservative allowlist. */
function isSafeRel(rel) {
	if (typeof rel !== "string" || !SAFE_REL_RE.test(rel)) return false;
	if (rel.includes("..") || rel.includes("//") || rel.startsWith("/") || rel.endsWith("/")) return false;
	return true;
}
/** The market asset base URL for one kind/id (skins/<id>/, pets/<id>/, presets/<id>/). */
function assetBase(kind, id) {
	return `${MARKET_ORIGIN}/assets/${KIND_MANIFEST[kind]}/${encodeURIComponent(id)}/`;
}
/** Build the validated download plan from a manifest file list. */
function planDownload(kind, id, files) {
	if (!id || !KIND_ID_RE[kind].test(id)) throw new Error(`invalid asset id: ${id}`);
	if (!Array.isArray(files) || files.length === 0) throw new Error(`asset ${id} declares no files`);
	if (files.length > 2e3) throw new Error(`asset ${id} declares too many files (${files.length}, max ${MAX_FILES_PER_ASSET})`);
	const base = assetBase(kind, id);
	const plan = [];
	const seen = /* @__PURE__ */ new Set();
	for (const rel of files) {
		if (!isSafeRel(rel)) throw new Error(`unsafe manifest path: ${rel}`);
		if (seen.has(rel)) throw new Error(`duplicate manifest path: ${rel}`);
		seen.add(rel);
		plan.push({
			rel,
			url: base + rel.split("/").map(encodeURIComponent).join("/")
		});
	}
	return plan;
}
/** The destination directory for one asset (dsh home + kind directory + id). */
function targetDir(dshHome, kind, id) {
	return join(dshHome, KIND_DIR[kind], id);
}
var MarketInstallError = class extends Error {
	/** `blocked` is a Cloudflare challenge: retrying cannot clear it. */
	code;
	constructor(code, message) {
		super(message);
		this.code = code;
	}
};
function isAbortError(err) {
	const name = typeof err === "object" && err !== null ? err.name : void 0;
	return name === "AbortError" || name === "TimeoutError";
}
/** HTTP statuses worth another attempt: the origin is overloaded or transiently unavailable. */
function isRetryableStatus(status) {
	return status === 408 || status === 429 || status >= 500;
}
/**
* Whether a response is a Cloudflare managed challenge instead of the asset.
* A proxy in front of dsh-market.com answers the origin's JSON with an HTML
* challenge page (403 or 503, `cf-mitigated: challenge`, the origin's usual
* `server: cloudflare`), which no retry can clear: the user has to switch
* network or disable the proxy (issue #1941).
*/
function isCloudflareChallenge(res) {
	if (res.headers.get("cf-mitigated") === "challenge") return true;
	const server = res.headers.get("server") ?? "";
	return (res.status === 403 || res.status === 503) && server.toLowerCase().includes("cloudflare");
}
/** Wait between two attempts; injected so a test can drive the backoff. */
function sleep(ms) {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}
/**
* Fetch one manifest or asset URL with a hard per-attempt timeout and
* exponential backoff. Timeouts, transport failures and transient HTTP
* statuses are retried; a Cloudflare challenge and an ordinary 4xx are
* terminal on the first answer, because repeating them only wastes the user's
* time. The last attempt always throws a typed MarketInstallError.
* @param url - the absolute URL to fetch.
* @param fetchImpl - the fetch implementation (host fetch, or a test seam).
* @param code - the error code an exhausted request reports.
* @param what - the human name of the thing being fetched, used in messages.
* @param timeoutMs - the per-attempt timeout.
* @param retries - extra attempts after the first.
* @param baseDelayMs - base delay of the backoff.
* @returns the successful response.
*/
async function fetchAsset(url, fetchImpl, code, what, timeoutMs, retries, baseDelayMs) {
	const attempts = Math.max(1, Math.floor(retries) + 1);
	for (let attempt = 1;; attempt += 1) {
		const last = attempt >= attempts;
		let res;
		try {
			res = await fetchImpl(url, withIdentityEncoding({ signal: AbortSignal.timeout(timeoutMs) }));
		} catch (err) {
			if (isAbortError(err)) {
				if (!last) {
					await sleep(baseDelayMs * 3 ** (attempt - 1));
					continue;
				}
				throw new MarketInstallError(code, `${what} timed out after ${timeoutMs}ms (${attempt} attempt(s)): ${url}`);
			}
			if (!last) {
				await sleep(baseDelayMs * 3 ** (attempt - 1));
				continue;
			}
			throw err;
		}
		if (res.ok) return res;
		if (isCloudflareChallenge(res)) throw new MarketInstallError("blocked", `Cloudflare challenge intercepted ${url} (HTTP ${res.status}): switch network or disable the proxy, then retry`);
		if (!last && isRetryableStatus(res.status)) {
			await sleep(baseDelayMs * 3 ** (attempt - 1));
			continue;
		}
		throw new MarketInstallError(code, `${what} failed: ${res.status}`);
	}
}
/**
* Read a response body capped at maxBytes: a Content-Length pre-check when
* present, then a streaming count that cancels the body (and throws) once the
* cap is crossed, so an unannounced oversized body never fully buffers.
*/
async function readBodyLimited(res, maxBytes, code, what, timeoutMs) {
	const declared = Number(res.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > maxBytes) throw new MarketInstallError(code, `${what} exceeds ${maxBytes} bytes (content-length: ${declared})`);
	const body = res.body;
	if (body === null) {
		const buf = Buffer.from(await res.arrayBuffer());
		if (buf.byteLength > maxBytes) throw new MarketInstallError(code, `${what} exceeds ${maxBytes} bytes (received: ${buf.byteLength})`);
		return buf;
	}
	const reader = body.getReader();
	const chunks = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) throw new MarketInstallError(code, `${what} exceeds ${maxBytes} bytes (received: ${total})`);
			chunks.push(value);
		}
	} catch (err) {
		if (isAbortError(err)) throw new MarketInstallError(code, `read timed out after ${timeoutMs}ms: ${what}`);
		throw err;
	} finally {
		try {
			await reader.cancel();
		} catch {}
	}
	return Buffer.concat(chunks, total);
}
async function fetchManifest(kind, fetchImpl, maxBytes, timeoutMs, retries, baseDelayMs) {
	const url = `${MARKET_ORIGIN}/manifest/${KIND_MANIFEST[kind]}.json`;
	const text = await readBodyLimited(await fetchAsset(url, fetchImpl, "manifest", "manifest fetch", timeoutMs, retries, baseDelayMs), maxBytes, "manifest", `manifest ${url}`, timeoutMs);
	const data = JSON.parse(text.toString("utf8"));
	if (!data || !Array.isArray(data.items)) throw new MarketInstallError("manifest", "manifest shape invalid");
	return data;
}
/**
* Install one market asset into its DSH home directory (atomic, replace
* with force). Throws MarketInstallError on any failure; an existing
* directory is left untouched unless force is true and all files arrived.
*/
async function installAsset(kind, id, options) {
	const fetchImpl = options.fetchImpl ?? fetch;
	const manifestMaxBytes = options.manifestMaxBytes ?? 1048576;
	const fileMaxBytes = options.fileMaxBytes ?? 209715200;
	const fetchTimeoutMs = options.fetchTimeoutMs ?? 12e4;
	const retries = options.retries ?? 2;
	const retryDelayMs = options.retryDelayMs ?? 500;
	const item = (await fetchManifest(kind, fetchImpl, manifestMaxBytes, fetchTimeoutMs, retries, retryDelayMs)).items.find((entry) => entry.id === id);
	if (!item) throw new MarketInstallError("manifest", `asset not in manifest: ${id}`);
	const plan = planDownload(kind, id, item.files ?? []);
	const dest = targetDir(options.dshHome, kind, id);
	let exists = false;
	try {
		statSync(dest);
		exists = true;
	} catch {
		exists = false;
	}
	if (exists && options.force !== true) throw new MarketInstallError("conflict", `destination already exists: ${dest}`);
	const tmp = join(dirname(dest), "." + basename(dest) + ".install-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8));
	try {
		mkdirSync(tmp, { recursive: true });
		const hashes = {};
		for (const entry of plan) {
			const buf = await readBodyLimited(await fetchAsset(entry.url, fetchImpl, "download", entry.url, fetchTimeoutMs, retries, retryDelayMs), fileMaxBytes, "download", entry.url, fetchTimeoutMs);
			const target = join(tmp, ...entry.rel.split("/"));
			const guard = entry.rel.split("/").slice(0, -1).join(sep);
			if (guard) mkdirSync(join(tmp, guard), { recursive: true });
			writeFileSync(target, buf);
			hashes[entry.rel] = createHash("sha256").update(buf).digest("hex");
		}
		const provenance = {
			version: 1,
			source: MARKET_ORIGIN,
			kind,
			id,
			installedAt: (/* @__PURE__ */ new Date()).toISOString(),
			...typeof item.version === "string" && item.version !== "" ? { assetVersion: item.version } : {},
			files: hashes
		};
		writeFileSync(join(tmp, PROVENANCE_FILENAME), JSON.stringify(provenance, null, 2) + "\n");
		if (exists) rmSync(dest, {
			recursive: true,
			force: true,
			maxRetries: 3,
			retryDelay: 50
		});
		try {
			renameSync(tmp, dest);
		} catch {
			const start = Date.now();
			while (Date.now() - start < 50);
			renameSync(tmp, dest);
		}
	} catch (err) {
		try {
			rmSync(tmp, {
				recursive: true,
				force: true,
				maxRetries: 3,
				retryDelay: 50
			});
		} catch {}
		if (err instanceof MarketInstallError) throw err;
		throw new MarketInstallError("write", err instanceof Error ? err.message : String(err));
	}
	return {
		ok: true,
		kind,
		id,
		files: plan.length,
		dest
	};
}
//#endregion
//#region src/routes.ts
/**
* Market host HTTP routes — the loopback-only install gateway the browser
* half calls to install skins/pets/presets from dsh-market.com into the DSH
* home asset directories. Endpoints (all under /api/market):
*  - POST /api/market/install-skin { id, force? }
*  - POST /api/market/install-pet { id, force? }
*  - POST /api/market/install-preset { id, force? }  (writes the preset library)
* The host fetches the manifest itself, validates every path, and never
* accepts a URL or a file list from the client (see core/installer).
* @module @linxin666/dsh-client-ui-market/routes
*/
const MARKET_API_PREFIX = "/api/market";
function isLoopback(req) {
	try {
		return isLoopbackRequest(req);
	} catch {
		return false;
	}
}
/** Build the market install routes. */
function makeMarketRoutes(deps = {}) {
	const home = deps.dshHome ?? dshHome();
	const fetchImpl = deps.fetchImpl ?? fetch;
	const handleInstall = (kind) => async (req, res) => {
		if (!isLoopback(req)) {
			writeJson(res, 403, {
				ok: false,
				error: "loopback-only"
			}, { "cache-control": "no-store" });
			return;
		}
		if (req.method !== "POST") {
			writeJson(res, 405, {
				ok: false,
				error: "method-not-allowed"
			}, { "cache-control": "no-store" });
			return;
		}
		let body;
		try {
			body = await readJsonBody(req, { maxBytes: 16 * 1024 }) ?? {};
		} catch {
			writeJson(res, 400, {
				ok: false,
				error: "invalid-body"
			}, { "cache-control": "no-store" });
			return;
		}
		const id = typeof body.id === "string" ? body.id : "";
		if (!id || typeof id === "string" && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) {
			writeJson(res, 400, {
				ok: false,
				error: "invalid-id"
			}, { "cache-control": "no-store" });
			return;
		}
		try {
			const policy = deps.installPolicy?.() ?? {};
			writeJson(res, 200, await installAsset(kind, id, {
				dshHome: home,
				force: body.force === true,
				fetchImpl,
				...policy.timeoutMs === void 0 ? {} : { fetchTimeoutMs: policy.timeoutMs },
				...policy.retries === void 0 ? {} : { retries: policy.retries }
			}), { "cache-control": "no-store" });
		} catch (err) {
			const code = err instanceof Error && "code" in err ? String(err.code) : "write";
			writeJson(res, code === "conflict" ? 409 : code === "manifest" || code === "blocked" ? 502 : 500, {
				ok: false,
				error: code,
				message: err instanceof Error ? err.message : String(err)
			}, { "cache-control": "no-store" });
		}
	};
	const handleInstalled = async (req, res) => {
		if (!isLoopback(req)) {
			writeJson(res, 403, {
				ok: false,
				error: "loopback-only"
			}, { "cache-control": "no-store" });
			return;
		}
		if (req.method !== "GET") {
			writeJson(res, 405, {
				ok: false,
				error: "method-not-allowed"
			}, { "cache-control": "no-store" });
			return;
		}
		const listDirs = (base) => {
			try {
				return readdirSync(base, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name).sort();
			} catch {
				return [];
			}
		};
		writeJson(res, 200, {
			skins: listDirs(path.join(home, "skins")),
			pets: listDirs(path.join(home, "pets")),
			presets: listDirs(path.join(home, "agent-presets"))
		}, { "cache-control": "no-store" });
	};
	const installSkin = handleInstall("skin");
	const installPet = handleInstall("pet");
	const installPreset = handleInstall("preset");
	return [
		{
			kind: "exact",
			path: `${MARKET_API_PREFIX}/installed`,
			handler: handleInstalled
		},
		{
			kind: "exact",
			path: `${MARKET_API_PREFIX}/install-skin`,
			handler: installSkin
		},
		{
			kind: "exact",
			path: `${MARKET_API_PREFIX}/install-pet`,
			handler: installPet
		},
		{
			kind: "exact",
			path: `${MARKET_API_PREFIX}/install-preset`,
			handler: installPreset
		}
	];
}
//#endregion
//#region src/index.ts
/** Stable cordis plugin name (matches cordis.patch.yml insert id). */
const name = "ui-market";
/** Services the routes need; the gateway requires the host webserver. */
const inject = ["webServer"];
const Config = z.object({
	enabled: z.boolean().default(true).volatile(),
	installTimeoutSec: z.number().min(30).max(600).default(120).volatile(),
	installRetries: z.number().min(0).max(4).default(2).volatile()
});
/**
* Read one volatile config field, following the live reference the schema
* produces (a settings save commits in place and does not remount the row).
*/
function readConfigNumber(field, fallback) {
	const live = typeof field === "object" && field !== null && typeof field.get === "function" ? field.get() : field;
	return typeof live === "number" && Number.isFinite(live) ? live : fallback;
}
/** Mount the install gateway (once). */
const apply = mountOnce("@linxin666/dsh-client-ui-market", applyImpl);
function applyImpl(ctx, config) {
	const installPolicy = () => ({
		timeoutMs: readConfigNumber(config?.installTimeoutSec, 120) * 1e3,
		retries: readConfigNumber(config?.installRetries, 2)
	});
	const routes = makeMarketRoutes({ installPolicy });
	for (const route of routes) try {
		ctx.effect(() => {
			const dispose = ctx.webServer.register(route);
			return () => {
				dispose();
			};
		}, "dsh-web-ui-market: routes");
	} catch {}
}
//#endregion
export { Config, MARKET_API_PREFIX, MARKET_ORIGIN, PROVENANCE_FILENAME, apply, inject, installAsset, isSafeRel, makeMarketRoutes, name, planDownload };
