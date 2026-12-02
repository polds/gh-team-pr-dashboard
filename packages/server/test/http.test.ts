import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asLogin, asSha } from "@radar/core";
import type { AgentTokenResponse, AuthorSignalResponse, BoardResponse, CardConfig, PrSnapshot } from "@radar/core";
import { createAgentTokens } from "../src/agent.ts";
import { createBoard } from "../src/board.ts";
import { systemClock } from "../src/clock.ts";
import type { Clock } from "../src/clock.ts";
import type { DemoConfig, GitHubConfig } from "../src/config.ts";
import type { PrRef } from "../src/github/source.ts";
import { SESSION_COOKIE, STATE_COOKIE, createApp } from "../src/http.ts";
import { createHub } from "../src/hub.ts";
import type { Mcp } from "../src/mcp.ts";
import { createPresence } from "../src/presence.ts";
import { createSessionCodec } from "../src/session.ts";
import { createStore } from "../src/store.ts";
import type { ReviewRequester } from "../src/writer.ts";
import { fakeFetch, json } from "./github/fakeGitHub.ts";
import { hour, likelyReadyPr, refOf, requestedPr } from "./builders.ts";
import { jsonOf, recordingLogger } from "./helpers.ts";

const SECRET = "x".repeat(64);
const WEBHOOK_SECRET = "hook-secret";
const NOW = new Date(hour(5));
const CARD_CONFIG: CardConfig = { priorityLabels: [], helpWantedAfterBusinessHours: 24, timeZone: "UTC", botLogins: [] };

function githubConfig(webDist: string, overrides: Partial<GitHubConfig> = {}): GitHubConfig {
	return {
		mode: "github",
		port: 0,
		org: "acme",
		baseUrl: "https://radar.test",
		timeZone: "UTC",
		priorityLabels: [],
		botLogins: [],
		repoDenylist: ["sandbox"],
		helpWantedAfterBusinessHours: 24,
		reconcileSeconds: 300,
		fullSweepEvery: 12,
		rerequestEnabled: false,
		dataDir: "",
		webDist,
		sessionSecret: SECRET,
		github: { appId: "1", clientId: "Iv1.test", clientSecret: "client-secret", privateKeyPem: "", webhookSecret: WEBHOOK_SECRET, installationId: 1 },
		...overrides,
	};
}

/** GitHub as the sign-in flow sees it: `members` are the organization's members. */
function signInGitHub(login: string, members: string[]) {
	return fakeFetch((request) => {
		if (request.url === "https://github.com/login/oauth/access_token") return json({ access_token: "ghu_user_token", expires_in: 3600 });
		if (request.url === "https://api.github.com/user") return json({ login, avatar_url: `https://avatars.test/${login}`, name: null });
		if (request.url === `https://api.github.com/orgs/acme/members/${login}`) return new Response(null, { status: members.includes(login) ? 204 : 404 });
		return new Response("unexpected", { status: 500 });
	});
}

function demoConfig(webDist: string): DemoConfig {
	const { github: _github, ...base } = githubConfig(webDist);
	return { ...base, mode: "demo", demoIntervalSeconds: 0 };
}

function membersGitHub(answer: (login: string) => "member" | "not_member" | "fail") {
	const status = { member: 204, not_member: 404, fail: 502 } as const;
	return fakeFetch((request) => {
		const login = /^https:\/\/api\.github\.com\/orgs\/acme\/members\/([^/]+)$/.exec(request.url)?.[1];
		return login === undefined ? new Response("unexpected", { status: 500 }) : new Response(null, { status: status[answer(login)] });
	});
}

function manualClock(start: Date) {
	let now = start.getTime();
	const clock: Clock = { ...systemClock, now: () => new Date(now) };
	return {
		clock,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

const DEMO_STEP = { step: 0, description: "", done: false };

function harness({
	prs = [likelyReadyPr],
	config = {},
	fetch = signInGitHub("ana", ["ana"]).fetch,
	refuse = false,
	clock = systemClock,
	demo = false,
	stateFile = null,
}: {
	prs?: PrSnapshot[];
	config?: Partial<GitHubConfig>;
	fetch?: typeof globalThis.fetch;
	refuse?: boolean;
	clock?: Clock;
	demo?: boolean;
	stateFile?: string | null;
} = {}) {
	const webDist = mkdtempSync(join(tmpdir(), "radar-web-"));
	const store = createStore({ file: stateFile, clock: systemClock, log: recordingLogger().log });
	const board = createBoard({ org: "acme", store, cardConfig: CARD_CONFIG });
	for (const pr of prs) board.apply(refOf(pr), pr, NOW);
	const hub = createHub({ clock: systemClock });
	const presence = createPresence({ clock: systemClock, onChange: (list) => hub.broadcast({ kind: "presence", presence: list }) });
	const marks: PrRef[] = [];
	const rerequests: Parameters<ReviewRequester["requestReviewers"]>[0][] = [];
	const requester: ReviewRequester = {
		async requestReviewers(input) {
			if (refuse) throw new Error("GitHub responded 403");
			rerequests.push(input);
		},
	};
	const mode = demo ? "demo" : "github";
	const sessions = createSessionCodec({ mode, secret: SECRET });
	const logger = recordingLogger();
	const mcpViewers: string[] = [];
	const mcp: Mcp = {
		async fetch(request, viewer) {
			mcpViewers.push(viewer);
			return Response.json({ viewer, method: request.method });
		},
	};
	const common = {
		board,
		hub,
		presence,
		refresher: { mark: (ref: PrRef) => marks.push(ref) },
		requester,
		sessions,
		agentTokens: createAgentTokens({ mode, secret: SECRET, store }),
		mcp,
		clock,
		lastSweepAt: () => null,
		log: logger.log,
	};
	const app = demo
		? createApp({ ...common, config: demoConfig(webDist), demo: { people: [], step: () => DEMO_STEP, reset: () => DEMO_STEP } })
		: createApp({ ...common, config: githubConfig(webDist, config), github: { fetch, installationToken: async () => "ghs_installation" } });
	const cookie = (login: string) =>
		`${SESSION_COOKIE}=${sessions.seal({ login: asLogin(login), avatarUrl: `https://avatars.test/${login}`, name: null, userToken: `ghu_${login}`, expiresAt: clock.now().getTime() + 3_600_000 })}`;
	const post = (path: string, body: unknown, login = "ana") =>
		app.request(path, { method: "POST", headers: { Cookie: cookie(login), "X-Radar": "1", "Content-Type": "application/json" }, body: JSON.stringify(body) });
	const getBoard = async (login = "ana") => jsonOf<BoardResponse>(await app.request("/api/board", { headers: { Cookie: cookie(login) } }));
	const signal = async (kind: string, login = "ana", id: string = likelyReadyPr.id) =>
		jsonOf<AuthorSignalResponse>(await post(`/api/prs/${id}/signal`, { kind }, login));
	const mintToken = async (login = "ana") => jsonOf<AgentTokenResponse>(await post("/api/agent-token", {}, login));
	const callMcp = (headers: Record<string, string> = {}) =>
		app.request("/mcp", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
	const callMcpWith = (token: string) => callMcp({ Authorization: `Bearer ${token}` });
	return {
		app,
		board,
		hub,
		marks,
		rerequests,
		sessions,
		cookie,
		post,
		getBoard,
		signal,
		mintToken,
		callMcp,
		callMcpWith,
		mcpViewers,
		webDist,
		logger,
		cleanup: () => rmSync(webDist, { recursive: true, force: true }),
	};
}

const sign = (body: string) => `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex")}`;

const setCookies = (response: Response) => response.headers.getSetCookie();

describe("HTTP app", () => {
	let h: ReturnType<typeof harness>;

	afterEach(() => {
		h?.cleanup();
	});

	describe("guards", () => {
		it("answers every /api route without a session with 401 and the login URL", async () => {
			h = harness();
			for (const [method, path] of [
				["GET", "/api/board"],
				["GET", "/api/events"],
			] as const) {
				const response = await h.app.request(path, { method });
				expect(response.status).toBe(401);
				expect(await response.json()).toEqual({ error: "unauthenticated", loginUrl: "/auth/login" });
			}
			const tampered = await h.app.request("/api/board", { headers: { Cookie: `${SESSION_COOKIE}=forged` } });
			expect(tampered.status).toBe(401);
		});

		it("refuses a body under /api that is larger than any request needs, before it reads the body", async () => {
			h = harness();
			const heartbeat = '{"viewing":null,"active":true}';
			const post = (bytes: number, declared: boolean) =>
				h.app.request("/api/presence", {
					method: "POST",
					headers: { Cookie: h.cookie("ana"), "X-Radar": "1", "Content-Type": "application/json", ...(declared ? { "Content-Length": String(bytes) } : {}) },
					body: declared ? heartbeat.padEnd(bytes) : new Blob([heartbeat.padEnd(bytes)]).stream(),
					duplex: "half",
				} as RequestInit);
			const declared = await post(16 * 1024 + 1, true);
			expect(declared.status).toBe(413);
			expect(await declared.json()).toMatchObject({ error: "payload_too_large" });
			expect((await post(16 * 1024 + 1, false)).status).toBe(413);
			expect((await post(16 * 1024, true)).status).toBe(204);
		});

		it("refuses a POST under /api without X-Radar: 1", async () => {
			h = harness();
			const response = await h.app.request("/api/presence", {
				method: "POST",
				headers: { Cookie: h.cookie("ana"), "Content-Type": "application/json" },
				body: JSON.stringify({ viewing: null, active: true }),
			});
			expect(response.status).toBe(403);
		});

		it("rejects a body that does not parse", async () => {
			h = harness();
			expect((await h.post("/api/presence", { viewing: 3, active: "yes" })).status).toBe(400);
			expect((await h.post(`/api/prs/${likelyReadyPr.id}/signal`, { kind: "maybe" })).status).toBe(400);
		});

		it("reports health without a session", async () => {
			h = harness();
			const response = await h.app.request("/healthz");
			expect(await response.json()).toEqual({ ok: true, lastSweepAt: null });
		});
	});

	describe("webhook", () => {
		const body = JSON.stringify({ action: "submitted", repository: { name: "web", owner: { login: "acme" } }, pull_request: { number: 1 } });

		it("answers 401 to a bad signature and marks nothing", async () => {
			h = harness();
			const response = await h.app.request("/webhooks/github", {
				method: "POST",
				headers: { "X-GitHub-Event": "pull_request_review", "X-Hub-Signature-256": sign(`${body} `) },
				body,
			});
			expect(response.status).toBe(401);
			expect(h.marks).toEqual([]);
		});

		it("answers 202 to a good signature and marks the pull request", async () => {
			h = harness();
			const response = await h.app.request("/webhooks/github", {
				method: "POST",
				headers: { "X-GitHub-Event": "pull_request_review", "X-Hub-Signature-256": sign(body) },
				body,
			});
			expect(response.status).toBe(202);
			expect(h.marks).toEqual([{ owner: "acme", name: "web", number: 1 }]);
		});

		const MIB = 1024 * 1024;

		/** `chunks` MiB of zeros, pulled one MiB per read, counting what the app read. */
		function zeros(chunks: number) {
			const read = { bytes: 0 };
			const stream = new ReadableStream<Uint8Array>(
				{
					pull(controller) {
						if (read.bytes === chunks * MIB) return controller.close();
						read.bytes += MIB;
						controller.enqueue(new Uint8Array(MIB));
					},
				},
				{ highWaterMark: 0 },
			);
			return { stream, read };
		}

		const unsigned = { "X-GitHub-Event": "ping", "X-Hub-Signature-256": `sha256=${"0".repeat(64)}` };

		it("answers 413 to a Content-Length over GitHub's 25 MB cap without reading the body", async () => {
			h = harness();
			const { stream, read } = zeros(26);
			const response = await h.app.request("/webhooks/github", {
				method: "POST",
				headers: { ...unsigned, "Content-Length": String(26 * MIB) },
				body: stream,
				duplex: "half",
			});
			expect(response.status).toBe(413);
			expect(read.bytes).toBe(0);
		});

		it("answers 413 to a chunked body once it runs past GitHub's 25 MB cap, and stops reading it", async () => {
			h = harness();
			const { stream, read } = zeros(40);
			const response = await h.app.request("/webhooks/github", { method: "POST", headers: unsigned, body: stream, duplex: "half" });
			expect(response.status).toBe(413);
			expect(read.bytes).toBe(26 * MIB);
		});

		it("resolves a status event through the head SHA index, and drops a denylisted repository", async () => {
			h = harness();
			const status = JSON.stringify({ repository: { name: "web", owner: { login: "acme" } }, sha: likelyReadyPr.headSha, state: "success" });
			await h.app.request("/webhooks/github", { method: "POST", headers: { "X-GitHub-Event": "status", "X-Hub-Signature-256": sign(status) }, body: status });
			const denied = JSON.stringify({ repository: { name: "Sandbox", owner: { login: "acme" } }, pull_request: { number: 9 } });
			await h.app.request("/webhooks/github", { method: "POST", headers: { "X-GitHub-Event": "pull_request", "X-Hub-Signature-256": sign(denied) }, body: denied });
			expect(h.marks).toEqual([refOf(likelyReadyPr)]);
		});

		it("drops a hint for a repository outside the organization, and reads the owner without case", async () => {
			h = harness();
			const deliver = (event: string, payload: unknown) => {
				const raw = JSON.stringify(payload);
				return h.app.request("/webhooks/github", { method: "POST", headers: { "X-GitHub-Event": event, "X-Hub-Signature-256": sign(raw) }, body: raw });
			};
			const foreign = { name: "web", owner: { login: "someone-else" } };
			expect(await jsonOf(await deliver("pull_request", { repository: foreign, pull_request: { number: 7 } }))).toEqual({ marked: 0 });
			expect(await jsonOf(await deliver("status", { repository: foreign, sha: likelyReadyPr.headSha }))).toEqual({ marked: 0 });
			await deliver("pull_request", { repository: { name: "web", owner: { login: "ACME" } }, pull_request: { number: 3 } });
			expect(h.marks).toEqual([{ owner: "ACME", name: "web", number: 3 }]);
		});
	});

	describe("sign-in", () => {
		async function signIn(app: ReturnType<typeof harness>["app"]) {
			const login = await app.request("/auth/login");
			const location = new URL(login.headers.get("location") ?? "");
			const state = location.searchParams.get("state") ?? "";
			return { login, location, state, callback: (query: string, cookie = `${STATE_COOKIE}=${state}`) => app.request(`/auth/callback?${query}`, { headers: { Cookie: cookie } }) };
		}

		it("redirects to GitHub with the client id, the callback URL, and a state that also sits in a cookie", async () => {
			h = harness();
			const { login, location, state } = await signIn(h.app);
			expect(login.status).toBe(302);
			expect(`${location.origin}${location.pathname}`).toBe("https://github.com/login/oauth/authorize");
			expect(location.searchParams.get("client_id")).toBe("Iv1.test");
			expect(location.searchParams.get("redirect_uri")).toBe("https://radar.test/auth/callback");
			expect(state.length).toBeGreaterThan(16);
			expect(setCookies(login).some((cookie) => cookie.startsWith(`${STATE_COOKIE}=${state}`) && cookie.includes("HttpOnly"))).toBe(true);
		});

		it("gives a non-member a 403 page that names the organization, and no session", async () => {
			const github = signInGitHub("mallory", ["ana"]);
			h = harness({ fetch: github.fetch });
			const { state, callback } = await signIn(h.app);
			const response = await callback(`code=c0de&state=${state}`);
			expect(response.status).toBe(403);
			expect(await response.text()).toContain("acme");
			expect(setCookies(response).some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
			const membership = github.requests.find((request) => request.url.endsWith("/orgs/acme/members/mallory"));
			expect(membership?.headers.get("authorization")).toBe("Bearer ghs_installation");
		});

		it("signs a member in with a secure, HttpOnly, SameSite=Lax session cookie", async () => {
			h = harness();
			const { state, callback } = await signIn(h.app);
			const response = await callback(`code=c0de&state=${state}`);
			expect(response.status).toBe(302);
			expect(response.headers.get("location")).toBe("/");
			const session = setCookies(response).find((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`)) ?? "";
			expect(session).toMatch(/HttpOnly/);
			expect(session).toMatch(/SameSite=Lax/);
			expect(session).toMatch(/Secure/);
			expect(session).toMatch(/Path=\//);
			expect(session).not.toContain("ghu_user_token");
			const board = await h.app.request("/api/board", { headers: { Cookie: session.split(";")[0] ?? "" } });
			expect((await jsonOf<BoardResponse>(board)).viewer.login).toBe("ana");
			expect(JSON.stringify(h.logger.lines)).not.toContain("ghu_user_token");
		});

		async function sessionAfterSignIn(app: ReturnType<typeof harness>["app"]) {
			const { state, callback } = await signIn(app);
			const response = await callback(`code=c0de&state=${state}`);
			const cookie = setCookies(response).find((candidate) => candidate.startsWith(`${SESSION_COOKIE}=`)) ?? "";
			const value = decodeURIComponent((cookie.split(";")[0] ?? "").slice(SESSION_COOKIE.length + 1));
			return createSessionCodec({ mode: "github", secret: SECRET }).open(value, new Date());
		}

		it("keeps the user's GitHub token out of the session while the re-request is off", async () => {
			h = harness({ config: { rerequestEnabled: false } });
			expect(await sessionAfterSignIn(h.app)).toMatchObject({ login: "ana", userToken: null });
		});

		it("keeps the user's GitHub token in the session when the re-request is on, because that write needs it", async () => {
			h = harness({ config: { rerequestEnabled: true } });
			expect(await sessionAfterSignIn(h.app)).toMatchObject({ login: "ana", userToken: "ghu_user_token" });
		});

		it("sends the author back to sign-in when the re-request was turned on after their session began", async () => {
			h = harness({ config: { rerequestEnabled: true } });
			const tokenless = h.sessions.seal({ login: asLogin("ana"), avatarUrl: "", name: null, userToken: null, expiresAt: Date.now() + 3_600_000 });
			const response = await h.app.request(`/api/prs/${encodeURIComponent(likelyReadyPr.id)}/signal`, {
				method: "POST",
				headers: { Cookie: `${SESSION_COOKIE}=${tokenless}`, "X-Radar": "1", "Content-Type": "application/json" },
				body: JSON.stringify({ kind: "ready" }),
			});
			expect(response.status).toBe(401);
			expect(await response.json()).toEqual({ error: "unauthenticated", loginUrl: "/auth/login" });
			expect(h.rerequests).toEqual([]);
		});

		it("refuses a callback whose state does not match the cookie", async () => {
			h = harness();
			const { callback } = await signIn(h.app);
			const response = await callback("code=c0de&state=forged");
			expect(response.status).toBe(400);
			expect(setCookies(response).some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
		});

		it("has no demo sign-in in GitHub mode", async () => {
			h = harness();
			expect((await h.app.request("/auth/demo?login=ana")).status).toBe(404);
		});

		it("clears the session on logout", async () => {
			h = harness();
			const response = await h.app.request("/auth/logout", { method: "POST", headers: { Cookie: h.cookie("ana") } });
			expect(response.status).toBe(303);
			expect(setCookies(response).find((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`))).toMatch(/Max-Age=0/);
		});
	});

	describe("author signal", () => {
		it("answers not_author to anyone but the author", async () => {
			h = harness();
			expect(await h.signal("not_ready", "bob")).toEqual({ ok: false, error: "not_author" });
			expect(await h.signal("not_ready", "ana", "PR_404")).toEqual({ ok: false, error: "not_found" });
		});

		it("moves a likely-ready card to changes requested on not_ready, and the next head SHA clears it", async () => {
			h = harness();
			expect((await h.getBoard()).cards[0]?.derived.state).toBe("likely_ready_for_rereview");
			expect(await h.signal("not_ready")).toEqual({ ok: true, wroteToGitHub: false });
			const after = await h.getBoard();
			expect(after.cards[0]?.derived.state).toBe("changes_requested");
			expect(after.heuristic).toEqual({ confirmed: 0, rejected: 1 });
			const pushed: PrSnapshot = { ...likelyReadyPr, headSha: asSha("c3"), headCommittedAt: hour(6) };
			h.board.apply(refOf(pushed), pushed, NOW);
			expect((await h.getBoard()).cards[0]?.derived.state).toBe("likely_ready_for_rereview");
		});

		it("stores ready without the write permission, and clear takes it back", async () => {
			h = harness();
			expect(await h.signal("ready")).toEqual({ ok: true, wroteToGitHub: false });
			expect((await h.getBoard()).cards[0]?.derived.reasons).toContainEqual({ kind: "author_says_ready" });
			expect(await h.signal("clear")).toEqual({ ok: true, wroteToGitHub: false });
			expect((await h.getBoard()).cards[0]?.derived.reasons).not.toContainEqual({ kind: "author_says_ready" });
		});

		it("re-requests the reviewers with feedback, with the author's token, then marks the pull request", async () => {
			h = harness({ config: { rerequestEnabled: true } });
			expect(await h.signal("ready")).toEqual({ ok: true, wroteToGitHub: true });
			expect(h.rerequests).toEqual([{ ref: refOf(likelyReadyPr), logins: ["bob"], userToken: "ghu_ana" }]);
			expect(h.marks).toEqual([refOf(likelyReadyPr)]);
		});

		it("reports nothing_to_rerequest and github_refused", async () => {
			h = harness({ prs: [requestedPr], config: { rerequestEnabled: true } });
			expect(await h.signal("ready", "ana", requestedPr.id)).toEqual({ ok: false, error: "nothing_to_rerequest" });
			h.cleanup();
			h = harness({ config: { rerequestEnabled: true }, refuse: true });
			expect(await h.signal("ready")).toEqual({ ok: false, error: "github_refused" });
			expect(h.marks).toEqual([]);
		});
	});

	describe("agent tokens", () => {
		const DAY = 86_400_000;
		const everyoneIsAMember = () => membersGitHub(() => "member").fetch;

		it("mints a 30-day token for the signed-in person, and the token opens /mcp as that person", async () => {
			const time = manualClock(NOW);
			h = harness({ clock: time.clock, fetch: everyoneIsAMember() });
			const response = await h.post("/api/agent-token", {});
			expect(response.status).toBe(200);
			expect(response.headers.get("cache-control")).toBe("no-store");
			const minted = await jsonOf<AgentTokenResponse>(response);
			expect(minted.token).toMatch(/^radar_agent_[\w-]+$/);
			expect(minted.expiresAt).toBe(new Date(NOW.getTime() + 30 * DAY).toISOString());
			expect(minted.mcpUrl).toBe("https://radar.test/mcp");
			const answer = await h.callMcpWith(minted.token);
			expect(answer.status).toBe(200);
			expect(await answer.json()).toEqual({ viewer: "ana", method: "POST" });
			await h.callMcpWith((await h.mintToken("bob")).token);
			expect(h.mcpViewers).toEqual(["ana", "bob"]);
		});

		it("ends the signed-in person's tokens on request, and nobody else's", async () => {
			const time = manualClock(NOW);
			h = harness({ clock: time.clock, fetch: everyoneIsAMember() });
			const anas = (await h.mintToken("ana")).token;
			const bobs = (await h.mintToken("bob")).token;
			time.advance(1_000);

			const ended = await h.post("/api/agent-token/end-all", {}, "ana");
			expect(ended.status).toBe(204);

			const refused = await h.callMcpWith(anas);
			expect(refused.status).toBe(401);
			expect(await refused.json()).toMatchObject({ error: "invalid_token" });
			expect((await h.callMcpWith(bobs)).status).toBe(200);

			time.advance(1_000);
			expect((await h.callMcpWith((await h.mintToken("ana")).token)).status).toBe(200);
		});

		it("answers 503 when it could not save the end, so the person does not trust an end that a restart would undo", async () => {
			const blocked = mkdtempSync(join(tmpdir(), "radar-state-"));
			writeFileSync(join(blocked, "data"), "a file where the directory should be");
			h = harness({ fetch: everyoneIsAMember(), stateFile: join(blocked, "data", "state.json") });
			const response = await h.post("/api/agent-token/end-all", {}, "ana");
			expect(response.status).toBe(503);
			expect(await response.json()).toMatchObject({ error: "not_saved" });
			rmSync(blocked, { recursive: true, force: true });
		});

		it("ends tokens only for a signed-in person, and only with X-Radar: 1", async () => {
			h = harness({ fetch: everyoneIsAMember() });
			const { token } = await h.mintToken("ana");
			expect((await h.app.request("/api/agent-token/end-all", { method: "POST", headers: { "X-Radar": "1" } })).status).toBe(401);
			expect((await h.app.request("/api/agent-token/end-all", { method: "POST", headers: { Cookie: h.cookie("ana") } })).status).toBe(403);
			expect((await h.app.request("/api/agent-token/end-all", { method: "POST", headers: { Authorization: `Bearer ${token}`, "X-Radar": "1" } })).status).toBe(401);
			expect((await h.callMcpWith(token)).status).toBe(200);
		});

		it("mints only for a signed-in person, and only with X-Radar: 1", async () => {
			h = harness();
			expect((await h.app.request("/api/agent-token", { method: "POST", headers: { "X-Radar": "1" } })).status).toBe(401);
			expect((await h.app.request("/api/agent-token", { method: "POST", headers: { Cookie: h.cookie("ana") } })).status).toBe(403);
		});

		it("refuses /mcp without a good agent token, with a Bearer challenge and a pointer to the board", async () => {
			h = harness({ fetch: everyoneIsAMember() });
			const { token } = await h.mintToken();
			const sealed = token.slice("radar_agent_".length);
			const tampered = `radar_agent_${sealed.slice(0, 20)}${sealed[20] === "A" ? "B" : "A"}${sealed.slice(21)}`;
			const otherSecret = createAgentTokens({ mode: "github", secret: "y".repeat(64), store: createStore({ file: null, clock: systemClock, log: recordingLogger().log }) }).mint(asLogin("ana"), new Date()).token;
			const sessionValue = h.cookie("ana").slice(SESSION_COOKIE.length + 1);
			const refused: Record<string, string>[] = [
				{},
				{ Cookie: h.cookie("ana") },
				{ Authorization: `Bearer ${sessionValue}` },
				{ Authorization: `Bearer radar_agent_${sessionValue}` },
				{ Authorization: `Bearer ${sealed}` },
				{ Authorization: `Bearer ${tampered}` },
				{ Authorization: `Bearer ${otherSecret}` },
				{ Authorization: `Basic ${token}` },
				{ Authorization: token },
			];
			for (const headers of refused) {
				const response = await h.callMcp(headers);
				expect(response.status, JSON.stringify(headers)).toBe(401);
				expect(response.headers.get("www-authenticate")).toMatch(/^Bearer /);
				expect(await response.json()).toMatchObject({ error: "invalid_token", boardUrl: "https://radar.test", message: expect.stringContaining("new agent token on the board") });
			}
			expect(h.mcpViewers).toEqual([]);
			expect((await h.callMcpWith(token)).status).toBe(200);
		});

		it("does not open /api with an agent token", async () => {
			h = harness();
			const { token } = await h.mintToken();
			const refused: Record<string, string>[] = [
				{ Cookie: `${SESSION_COOKIE}=${token}` },
				{ Cookie: `${SESSION_COOKIE}=${token.slice("radar_agent_".length)}` },
				{ Authorization: `Bearer ${token}` },
			];
			for (const headers of refused) {
				expect((await h.app.request("/api/board", { headers })).status).toBe(401);
			}
		});

		it("refuses a token minted in demo mode, even under the same secret", async () => {
			const demo = harness({ demo: true });
			const { token } = await demo.mintToken("ana");
			demo.cleanup();
			h = harness({ fetch: everyoneIsAMember() });
			expect((await h.callMcpWith(token)).status).toBe(401);
			expect(h.mcpViewers).toEqual([]);
		});

		it("refuses a token once its 30 days are up", async () => {
			const time = manualClock(NOW);
			h = harness({ clock: time.clock, fetch: everyoneIsAMember() });
			const { token } = await h.mintToken();
			time.advance(30 * DAY - 1);
			expect((await h.callMcpWith(token)).status).toBe(200);
			time.advance(1);
			expect((await h.callMcpWith(token)).status).toBe(401);
		});

		it("lets a member of the organization in and refuses anyone else with 403, asking GitHub with the installation token", async () => {
			const github = membersGitHub((login) => (login === "ana" ? "member" : "not_member"));
			h = harness({ fetch: github.fetch });
			expect((await h.callMcpWith((await h.mintToken("ana")).token)).status).toBe(200);
			const refused = await h.callMcpWith((await h.mintToken("mallory")).token);
			expect(refused.status).toBe(403);
			expect(await refused.json()).toMatchObject({ error: "not_a_member" });
			expect(h.mcpViewers).toEqual(["ana"]);
			expect(github.requests.map((request) => [request.url, request.headers.get("authorization")])).toEqual([
				["https://api.github.com/orgs/acme/members/ana", "Bearer ghs_installation"],
				["https://api.github.com/orgs/acme/members/mallory", "Bearer ghs_installation"],
			]);
		});

		it("trusts a membership answer for one hour, so a person who leaves the organization loses access within the hour", async () => {
			const time = manualClock(NOW);
			const members = new Set(["ana"]);
			const github = membersGitHub((login) => (members.has(login) ? "member" : "not_member"));
			h = harness({ clock: time.clock, fetch: github.fetch });
			const { token } = await h.mintToken();
			expect((await h.callMcpWith(token)).status).toBe(200);
			expect((await h.callMcpWith(token)).status).toBe(200);
			expect(github.requests).toHaveLength(1);
			members.delete("ana");
			time.advance(3_600_000 - 1);
			expect((await h.callMcpWith(token)).status).toBe(200);
			expect(github.requests).toHaveLength(1);
			time.advance(1);
			expect((await h.callMcpWith(token)).status).toBe(403);
			expect(github.requests).toHaveLength(2);
		});

		it("refuses a body larger than any tool call needs, before it reads the body", async () => {
			h = harness({ fetch: everyoneIsAMember() });
			const { token } = await h.mintToken();
			const post = (bytes: number, declared: boolean) =>
				h.app.request("/mcp", {
					method: "POST",
					headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(declared ? { "Content-Length": String(bytes) } : {}) },
					body: declared ? "x".repeat(bytes) : new Blob(["x".repeat(bytes)]).stream(),
					duplex: "half",
				} as RequestInit);
			const declared = await post(64 * 1024 + 1, true);
			expect(declared.status).toBe(413);
			expect(await declared.json()).toMatchObject({ error: "payload_too_large" });
			expect((await post(64 * 1024 + 1, false)).status).toBe(413);
			expect(h.mcpViewers).toEqual([]);
			expect((await post(64 * 1024, true)).status).toBe(200);
		});

		it("asks GitHub once when many requests from one person arrive before the first answer", async () => {
			const github = membersGitHub(() => "member");
			h = harness({ fetch: github.fetch });
			const { token } = await h.mintToken();
			const statuses = await Promise.all(Array.from({ length: 50 }, async () => (await h.callMcpWith(token)).status));
			expect(statuses.every((status) => status === 200)).toBe(true);
			expect(github.requests).toHaveLength(1);
		});

		it("answers 503 when GitHub cannot confirm membership, and asks again on the next request", async () => {
			const answers: ("fail" | "member")[] = ["fail", "member"];
			const github = membersGitHub(() => answers.shift() ?? "member");
			h = harness({ fetch: github.fetch });
			const { token } = await h.mintToken();
			const failed = await h.callMcpWith(token);
			expect(failed.status).toBe(503);
			expect(await failed.json()).toMatchObject({ error: "membership_check_failed" });
			expect((await h.callMcpWith(token)).status).toBe(200);
			expect((await h.callMcpWith(token)).status).toBe(200);
			expect(github.requests).toHaveLength(2);
			expect(h.mcpViewers).toEqual(["ana", "ana"]);
		});

		it("mints in demo mode, and the token opens /mcp with no membership check", async () => {
			h = harness({ demo: true });
			const minted = await h.mintToken("ken");
			expect(minted.mcpUrl).toBe("https://radar.test/mcp");
			expect((await h.callMcpWith(minted.token)).status).toBe(200);
			expect(h.mcpViewers).toEqual(["ken"]);
		});
	});

	describe("presence", () => {
		beforeEach(() => {
			vi.useFakeTimers({ now: NOW });
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it("shows a heartbeat on the board until it expires", async () => {
			h = harness();
			expect((await h.post("/api/presence", { viewing: likelyReadyPr.id, active: true }, "bob")).status).toBe(204);
			expect((await h.getBoard()).presence).toEqual([{ person: { login: "bob", avatarUrl: "https://avatars.test/bob", isBot: false }, viewing: likelyReadyPr.id }]);
			await vi.advanceTimersByTimeAsync(50_000);
			expect((await h.getBoard()).presence).toEqual([]);
		});
	});

	describe("events", () => {
		it("streams resync first, then a card after an apply", async () => {
			h = harness({ prs: [] });
			const response = await h.app.request("/api/events", { headers: { Cookie: h.cookie("ana") } });
			expect(response.headers.get("content-type")).toMatch(/^text\/event-stream/);
			const reader = response.body?.getReader();
			if (reader === undefined) throw new Error("no body");
			const read = async () => new TextDecoder().decode((await reader.read()).value);
			expect(await read()).toBe('event: resync\ndata: {"kind":"resync"}\n\n');
			for (const event of h.board.apply(refOf(requestedPr), requestedPr, NOW)) h.hub.broadcast(event);
			const frame = await read();
			expect(frame.startsWith("event: card\ndata: ")).toBe(true);
			expect(JSON.parse(frame.slice(frame.indexOf("data: ") + 6))).toMatchObject({ kind: "card", card: { id: requestedPr.id } });
			await reader.cancel();
			expect(h.hub.subscribers()).toBe(0);
		});

		it("ends the stream when the session that opened it expires", async () => {
			vi.useFakeTimers({ now: NOW });
			try {
				h = harness({ prs: [] });
				const response = await h.app.request("/api/events", { headers: { Cookie: h.cookie("ana") } });
				const reader = response.body?.getReader();
				if (reader === undefined) throw new Error("no body");
				await vi.advanceTimersByTimeAsync(3_600_000);
				expect(h.hub.subscribers()).toBe(0);
				for (const event of h.board.apply(refOf(requestedPr), requestedPr, NOW)) h.hub.broadcast(event);
				let text = "";
				for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) text += new TextDecoder().decode(chunk.value);
				expect(text).not.toContain("event: card");
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe("web build", () => {
		it("says the build is missing when there is none", async () => {
			h = harness();
			rmSync(h.webDist, { recursive: true, force: true });
			const response = await h.app.request("/");
			expect(response.status).toBe(503);
			expect(await response.text()).toMatch(/web build is missing/);
		});

		it("serves assets, falls back to index.html, and leaves reserved paths alone", async () => {
			h = harness();
			writeFileSync(join(h.webDist, "index.html"), "<!doctype html><title>Radar</title>");
			mkdirSync(join(h.webDist, "assets"));
			writeFileSync(join(h.webDist, "assets", "app.js"), "console.log('radar')");
			const asset = await h.app.request("/assets/app.js");
			expect(asset.headers.get("content-type")).toMatch(/javascript/);
			expect(await asset.text()).toBe("console.log('radar')");
			expect(await (await h.app.request("/pr/123")).text()).toContain("<title>Radar</title>");
			expect((await h.app.request("/auth/nope")).status).toBe(404);
			expect((await h.app.request("/demo/step")).status).toBe(404);
			expect((await h.app.request("/webhooks/github")).status).toBe(404);
			expect((await h.app.request("/mcp")).status).toBe(401);
			expect((await h.app.request("/mcp/anything")).status).toBe(404);
			expect((await h.app.request("/.well-known/oauth-protected-resource")).status).toBe(404);
		});
	});
});
