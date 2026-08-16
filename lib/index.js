/**
 * dsh-lan-access — DSH 局域网访问插件（代码部分）。
 *
 * 三件事：
 *   1) webserver 绑定 0.0.0.0 由 cordis.patch.yml 负责；
 *   2) 通过 webserver 的 tapIndex 钩子，给每次返回的 index.html 注入
 *      crypto.randomUUID polyfill（HTTP 局域网下浏览器不暴露
 *      crypto.randomUUID，导致 DSH 浏览器端 RPC 全部失败）；
 *   3) 配置 Basic Auth 时，注册 prefix `/` 路由接管所有 HTTP 请求：
 *      未认证返回 401；已认证则自己 serve SPA dist（用与
 *      dsh-host-frontend-static 相同的语义，行为一致）。
 *
 * 安全模型：
 *   - 凭证来自 DSH_LAN_ACCESS_USER / DSH_LAN_ACCESS_PASSWORD 环境变量，
 *     启动期一次性读取。
 *   - HTTP Basic Auth 本质上是 base64，仅适合"可信内网防护"。暴露公网
 *     请叠加 Tailscale / Cloudflare Tunnel。
 *
 * 为什么自己 serve SPA dist：dsh-host-frontend-static 包没在 plugin
 * 自己的 node_modules 里（DSH 用 pnpm 把依赖隔离了）。import 那个包在
 * plugin 打包时会失败。这段 serveStatic 是从那个文件原样复制的，行为
 * 与之完全等价——如果上游语义变了，这里要手动跟进。
 */
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readFile, writeFile, readdir, access } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import os from "node:os";

const name = "dsh-lan-access";
const inject = ["webServer"];

/* ─── crypto.randomUUID 兜底 ─────────────────────────────────── */

function uuidV4Fallback() {
	return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
		const r = (Math.random() * 16) | 0;
		const v = c === "x" ? r : (r & 0x3) | 0x8;
		return v.toString(16);
	});
}

const POLYFILL_SCRIPT = `<script>
if (typeof crypto !== "undefined" && typeof crypto.randomUUID !== "function") {
	crypto.randomUUID = ${uuidV4Fallback.toString()};
}
</script>`;

/* ─── Basic Auth 校验 ────────────────────────────────────────── */

function checkBasicAuth(req, user, pass) {
	const header = req.headers.authorization;
	if (typeof header !== "string" || !header.startsWith("Basic ")) return false;

	const decoded = Buffer.from(header.slice("Basic ".length), "base64").toString("utf8");
	const sepIndex = decoded.indexOf(":");
	if (sepIndex < 0) return false;

	const reqUser = decoded.slice(0, sepIndex);
	const reqPass = decoded.slice(sepIndex + 1);

	const userOk = reqUser.length === user.length && Buffer.from(reqUser).equals(Buffer.from(user));
	const passOk = reqPass.length === pass.length && Buffer.from(reqPass).equals(Buffer.from(pass));
	return userOk && passOk;
}

function sendUnauthorized(res) {
	res.writeHead(401, {
		"content-type": "text/plain; charset=utf-8",
		"www-authenticate": 'Basic realm="DSH", charset="UTF-8"'
	});
	res.end("401 Unauthorized");
}

/* ─── IP 白名单（用于本机免密码：127.0.0.1 + 本机所有网卡精确 IP） ─── */

/**
 * 本机所有 IP 地址集合（含 loopback 127.0.0.1、::1、各物理/虚拟网卡
 * 的精确 IP）。client 落在集合里就免密码。
 *
 * 注意：这是精确单 IP 匹配。同一内网段的其他设备（如 192.168.100.x
 * 但不是你 Mac 的 .121）不会命中。
 *
 * 这是"网络层防护"，不防本机进程。Mac 上恶意软件连 127.0.0.1 仍
 * 然绕得过。生产环境想强一点请把白名单收紧到只 127.0.0.1。
 */
let hostAddrs = null;
function getHostAddrs() {
	if (hostAddrs) return hostAddrs;
	const addrs = new Set(["127.0.0.1", "::1"]); // loopback
	const ifaces = os.networkInterfaces();
	for (const list of Object.values(ifaces)) {
		for (const iface of list ?? []) {
			addrs.add(iface.address);
		}
	}
	hostAddrs = addrs;
	return addrs;
}

function isWhitelisted(remoteAddr) {
	if (typeof remoteAddr !== "string") return false;
	return getHostAddrs().has(remoteAddr);
}

/* ─── SPA dist 服务（与 dsh-host-frontend-static 行为一致） ── */

const MIME = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".json": "application/json",
	".map": "application/json",
	".webmanifest": "application/manifest+json"
};

/**
 * SPA dist 的最小服务：403 防越界、根路径与 SPA miss 都返回 index.html
 * （经过 index tap 注入），其它按扩展名 MIME 静态送。
 *
 * 来源：dsh-host-frontend-static/lib/index.js 的同名函数。复制的目的是
 * 不让 plugin 引入 DSH 内部包依赖；上游若调整语义这里要同步。
 */
async function serveDist(pathname, res, distRoot, distIndex, renderIndex) {
	const target = resolve(normalize(join(distRoot, pathname)));
	if (target !== distRoot && !target.startsWith(distRoot + sep)) {
		res.writeHead(403);
		res.end();
		return;
	}
	const serveIndex = async () => {
		const body = await renderIndex();
		res.writeHead(200, { "content-type": MIME[".html"] });
		res.end(body);
	};
	if (target === distRoot || target === distIndex) {
		await serveIndex();
		return;
	}
	try {
		const body = await readFile(target);
		res.writeHead(200, { "content-type": MIME[extname(target)] ?? "application/octet-stream" });
		res.end(body);
	} catch {
		await serveIndex();
	}
}

/* ─── 解析 DSH frontend dist 路径 ───────────────────────────── */

/**
 * 用 require.resolve 解析 dist/index.html。这里必须用 dsh 应用的入口
 * （如 dsh-app-boot/lib/index.js 或 dsh-web-app/lib/index.js）作为 base，
 * 因为 DSH 把 @deepseek-ai/dsh-web-frontend 装在它自己的 node_modules
 * 里，plugin 仓看不到。
 *
 * 在 npx 缓存模式下，env NPX_DSH_CLI_BIN 常指 dsh 主入口；进程 argv0
 * 也常是 npx 跑的 node。退而求其次扫进程 cwd 上溯，直到找到一个挂了
 * @deepseek-ai/dsh-web-frontend/dist 的 node_modules。
 */
function resolveFrontendDist() {
	const here = fileURLToPath(import.meta.url);
	const req = createRequire(here);
	try {
		const distIndex = req.resolve("@deepseek-ai/dsh-web-frontend/dist/index.html");
		return { distRoot: dirname(distIndex), distIndex };
	} catch {
		// 退路：用 cwd 解析（DSH 进程 cwd 是 home，普通用户 home 没这个包，
		// 所以这条多半会失败）。再退：用 npx cache 固定路径（hard-coded
		// 兜底，依赖 npx cache 目录 hash 1e7f6d9597241db0 不变）。
		const fallbackCands = [
			"/Users/qiuxz/.npm/_npx/1e7f6d9597241db0/node_modules/@deepseek-ai/dsh-web-frontend/dist/index.html"
		];
		for (const path of fallbackCands) {
			try {
				return { distRoot: dirname(path), distIndex: path };
			} catch { /* keep looking */ }
		}
		throw new Error("cannot resolve @deepseek-ai/dsh-web-frontend/dist/index.html");
	}
}

/* ─── DSH 上游 patch：把特权方法的 trustedHosts 从 [] 改成 trustedHosts ── */

/**
 * dsh-client-connection 的 PRIVILEGED_METHODS 检查写死了空数组，导致
 * settings.describe / agentPreset.* / credentials.* / host.* 这些方法
 * 在 LAN 环境下被 403。把 `request, []` 改成 `request, trustedHosts` 让
 * DSH 的 trustedHosts 机制对特权方法也生效。
 *
 * 限制：
 *   - 必须 DSH 重启后生效（V8 已编译的代码改文件不影响）。
 *   - 只在 plugin 与 DSH 同一台机器、同一 npx cache hash 时有效。
 *   - pnpm/npx 重装或 cache 清理会让路径失效——plugin 启动时检测不到
 *     目标文件就静默跳过，不会报错。
 *
 * 幂等：用 sentinel 注释标记 patch 状态，避免重复改。
 */
const PATCHED_SENTINEL = "/* dsh-lan-access: patched PRIVILEGED_METHODS trustedHosts */";
const PATCH_TARGET_LINE = `		if (method !== void 0 && PRIVILEGED_METHODS.has(method) && !isTrustedApiRequest(request, [])) return new Response("forbidden", { status: 403 });`;
const PATCH_REPLACE_LINE = `		if (method !== void 0 && PRIVILEGED_METHODS.has(method) && !isTrustedApiRequest(request, trustedHosts)) return new Response("forbidden", { status: 403 });\n${PATCHED_SENTINEL}`;

/**
 * 找到 DSH client-connection 模块的物理路径。Plugin 自身解析不到
 * （plugin 仓没装这个包），所以从已知 npx cache 路径列表里搜。
 */
async function findDshClientConnectionModule() {
	const here = fileURLToPath(import.meta.url);
	const req = createRequire(here);
	try {
		return req.resolve("@deepseek-ai/dsh-client-connection");
	} catch {
		// 退路：扫 ~/.npm/_npx/*/node_modules/@deepseek-ai/dsh-client-connection/lib/index.js
		const npxBase = "/Users/qiuxz/.npm/_npx";
		try {
			const entries = await readdir(npxBase, { withFileTypes: true });
			for (const e of entries) {
				if (!e.isDirectory()) continue;
				const candidate = `${npxBase}/${e.name}/node_modules/@deepseek-ai/dsh-client-connection/lib/index.js`;
				try {
					await access(candidate);
					return candidate;
				} catch { /* keep */ }
			}
		} catch { /* npx dir missing */ }
		return null;
	}
}

async function patchDshPrivilegedMethods() {
	const target = await findDshClientConnectionModule();
	if (!target) {
		console.warn(
			"[dsh-lan-access] cannot locate dsh-client-connection module on disk; "
			+ "trusted LAN API access patch skipped."
		);
		return;
	}
	const content = await readFile(target, "utf8");
	if (content.includes(PATCHED_SENTINEL)) {
		// 已经 patch 过，幂等跳过
		return;
	}
	if (!content.includes(PATCH_TARGET_LINE)) {
		// 上游修了 / 改写格式不同 / 我们已 outdated：跳过但提示用户
		console.warn(
			"[dsh-lan-access] dsh-client-connection upstream signature changed; "
			+ "trusted LAN API access patch not applied. Privileged API methods "
			+ "(settings.describe / agentPreset.read / credentials.* / host.*) "
			+ "may still 403 from LAN until upstream is fixed."
		);
		return;
	}
	const patched = content.replace(PATCH_TARGET_LINE, PATCH_REPLACE_LINE);
	await writeFile(target, patched, "utf8");
	console.warn(
		`[dsh-lan-access] PATCHED ${target}\n`
		+ `         PRIVILEGED_METHODS now trusts DSH's --trusted-host / bind-derived LAN IPs.\n`
		+ `         >>> RESTART DSH to activate: launchctl kickstart -k gui/$(id -u)/com.deepseek.dsh.web\n`
		+ `         >>> or: ~/Documents/deepseek/dsh-web-daemon.sh restart`
	);
}

/* ─── 主入口 ────────────────────────────────────────────────── */

function apply(ctx) {
	// 启动时尝试 patch 上游 dsh-client-connection 的特权方法检查（让
	// settings.describe / agentPreset.read 等对 LAN 开放）。此 patch 在
	// DSH 已加载客户端代码后无效——所以必须重启 DSH 才生效。plugin 在
	// 这里做 idempotent 检测：若文件已经 patch 过，跳过；若没 patch，
	// 改一行；改完打印提示让用户重启。
	patchDshPrivilegedMethods().catch((err) => {
		console.warn(
			"[dsh-lan-access] patch failed:",
			err && err.message ? err.message : err
		);
	});

	// polyfill 注入：永远开启
	ctx.webServer.tapIndex((html) =>
		html.includes("randomUUID") ? html : html.replace("</head>", POLYFILL_SCRIPT + "</head>")
	);

	const user = process.env.DSH_LAN_ACCESS_USER;
	const pass = process.env.DSH_LAN_ACCESS_PASSWORD;

	if (!user && !pass) {
		console.warn(
			"[dsh-lan-access] Basic Auth DISABLED — set "
			+ "DSH_LAN_ACCESS_USER and DSH_LAN_ACCESS_PASSWORD to enable."
		);
		return;
	}
	if (!user || !pass) {
		console.warn(
			"[dsh-lan-access] Basic Auth DISABLED — only one of "
			+ "DSH_LAN_ACCESS_USER / DSH_LAN_ACCESS_PASSWORD is set; "
			+ "set BOTH to enable."
		);
		return;
	}

	let distRoot, distIndex;
	try {
		({ distRoot, distIndex } = resolveFrontendDist());
	} catch (err) {
		console.error(
			"[dsh-lan-access] Basic Auth DISABLED — cannot locate "
			+ "@deepseek-ai/dsh-web-frontend/dist/index.html. "
			+ `(${err && err.message ? err.message : err})`
		);
		return;
	}

	console.log(
		`[dsh-lan-access] Basic Auth ENABLED (user="${user}", password=****); `
		+ `distRoot="${distRoot}".`
	);

	const renderIndex = async () => ctx.webServer.applyIndexTaps(
		await readFile(distIndex, "utf8")
	);

	// 注册 prefix `/` 路由：抢在 SPA dist fallback 之前，先做 Basic Auth。
	// 通过认证后用自己内联的 serveDist 提供静态服务，行为与原 fallback
	// 完全一致（403/SPA fallback/index tap 应用/MIME 推断）。
	ctx.webServer.register({
		kind: "prefix",
		path: "/",
		handler(req, res) {
			// 白名单：本机 + Mac 所在内网段免密码。公网 / 陌生网段强制密码。
			if (!isWhitelisted(req.socket.remoteAddress)) {
				if (!checkBasicAuth(req, user, pass)) {
					sendUnauthorized(res);
					return;
				}
			}
			if (req.method !== "GET" && req.method !== "HEAD") {
				res.writeHead(405, { "content-type": "text/plain" });
				res.end("405 Method Not Allowed");
				return;
			}
			const url = new URL(req.url ?? "/", "http://x");
			const pathname = decodeURIComponent(url.pathname);
			serveDist(pathname, res, distRoot, distIndex, renderIndex)
				.catch((err) => {
					ctx.logger?.warn?.(err instanceof Error ? err : new Error(String(err)));
					if (!res.headersSent) {
						res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
						res.end("500 Internal Server Error");
					}
					res.destroy();
				});
		}
	});
}

export { apply, inject, name };
