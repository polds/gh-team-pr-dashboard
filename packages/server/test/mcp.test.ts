import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { ClientOptions } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { SET_IDS, asLogin, asSha, asTeamSlug } from "@radar/core";
import type { CardConfig, Check, PrSnapshot, SetId } from "@radar/core";
import { createBoard } from "../src/board.ts";
import { systemClock } from "../src/clock.ts";
import { silentLogger } from "../src/log.ts";
import { PULL_REQUESTS_TOOL, createMcp } from "../src/mcp.ts";
import type { Mcp } from "../src/mcp.ts";
import { createStore } from "../src/store.ts";
import { bob, hour, person, refOf, review, snapshot } from "./builders.ts";

const CARD_CONFIG: CardConfig = {
	priorityLabels: ["hotfix"],
	helpWantedAfterBusinessHours: 24,
	timeZone: "America/Los_Angeles",
	botLogins: ["renovate"],
};

const ana = person("ana");
const cora = person("cora");
const renovate = person("renovate");
const web = { slug: asTeamSlug("web"), name: "Web", members: [bob, cora] };

const NOW = new Date(hour(26));

const askedOf = (reviewer: typeof bob, at = hour(0)) => ({ kind: "user", reviewer, asCodeOwner: false, requestedAt: at }) as const;
const check = (name: string, verdict: Check["verdict"]): Check => ({ name, verdict, required: true, completedAt: verdict === "pending" ? null : hour(1) });
type Verdict = Pick<PrSnapshot, "reviewDecision" | "decisiveReviews" | "latestReviews">;
const verdictOf = (state: "APPROVED" | "CHANGES_REQUESTED", reviewer: typeof bob, at: ReturnType<typeof hour>): Verdict => ({
	reviewDecision: state,
	decisiveReviews: [review(reviewer, state, at)],
	latestReviews: [review(reviewer, state, at)],
});
const approvedBy = (reviewer: typeof bob, at = hour(2)) => verdictOf("APPROVED", reviewer, at);
const changesRequestedBy = (reviewer: typeof bob, at = hour(2)) => verdictOf("CHANGES_REQUESTED", reviewer, at);

function radar(snapshots: PrSnapshot[]): Mcp {
	const board = createBoard({
		org: "acme",
		store: createStore({ file: null, clock: systemClock, log: silentLogger }),
		cardConfig: CARD_CONFIG,
	});
	board.setTeams([web], NOW);
	for (const pr of snapshots) board.apply(refOf(pr), pr, NOW);
	return createMcp({ board, clock: { now: () => NOW }, config: { org: "acme" } });
}

type Era = NonNullable<ClientOptions["versionNegotiation"]>;

async function agentFor(mcp: Mcp, viewer: string, era: Era): Promise<Client> {
	const client = new Client({ name: "agent", version: "0" }, { versionNegotiation: era });
	const fetchAs: typeof fetch = (input, init) => mcp.fetch(new Request(input, init), asLogin(viewer));
	await client.connect(new StreamableHTTPClientTransport(new URL("http://radar.test/mcp"), { fetch: fetchAs }));
	return client;
}

interface Listed {
	repo: string;
	number: number;
	[field: string]: unknown;
}

interface Answer {
	viewer: string;
	total: number;
	pullRequests: Listed[];
}

const numbers = (answer: Answer) => answer.pullRequests.map((pr) => pr.number);

describe.each<[string, Era]>([
	["2026-07-28", { mode: { pin: "2026-07-28" } }],
	["2025", { mode: "legacy" }],
])("the MCP endpoint, for a %s client", (revision, era) => {
	async function ask(mcp: Mcp, viewer: string, args: { set: SetId; limit?: number }): Promise<Answer> {
		const client = await agentFor(mcp, viewer, era);
		const result = await client.callTool({ name: PULL_REQUESTS_TOOL, arguments: args });
		expect(result.isError).not.toBe(true);
		return result.structuredContent as unknown as Answer;
	}

	it("speaks the revision the client asked for", async () => {
		const client = await agentFor(radar([]), "bob", era);
		expect(client.getNegotiatedProtocolVersion()).toMatch(new RegExp(`^${revision}`));
	});

	it("offers one read-only tool whose description tells an agent what every set holds", async () => {
		const client = await agentFor(radar([]), "bob", era);
		const { tools } = await client.listTools();
		expect(tools.map((tool) => tool.name)).toEqual([PULL_REQUESTS_TOOL]);
		const [tool] = tools;
		expect(tool?.annotations?.readOnlyHint).toBe(true);
		for (const id of SET_IDS) expect(tool?.description).toContain(`- ${id}: `);
		expect(tool?.description).toContain("acme");
		expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(["set", "limit"]);
	});

	it("answers what to review next: requests of the viewer in board order, then requests of the viewer's team", async () => {
		const mcp = radar([
			snapshot({ number: 1, title: "Add billing export", author: ana, reviewRequests: [askedOf(bob, hour(0))] }),
			snapshot({ number: 2, author: cora, labels: ["hotfix"], createdAt: hour(20), headCommittedAt: hour(20), reviewRequests: [askedOf(bob, hour(20))] }),
			snapshot({
				number: 3,
				author: ana,
				createdAt: hour(4),
				reviewRequests: [{ kind: "team", slug: web.slug, name: web.name, asCodeOwner: true, requestedAt: hour(4) }],
			}),
			snapshot({ number: 4, author: bob, reviewRequests: [askedOf(ana)] }),
			snapshot({ number: 5, author: ana, reviewRequests: [askedOf(cora)] }),
		]);

		const queue = await ask(mcp, "bob", { set: "needs_my_review" });
		expect(queue.viewer).toBe("bob");
		expect(numbers(queue)).toEqual([2, 1, 3]);
		expect(queue.pullRequests[0]).toEqual({
			repo: "acme/web",
			number: 2,
			title: "Change 2",
			url: "https://github.com/acme/web/pull/2",
			author: "cora",
			state: "needs_review",
			hoursInState: 6,
			why: ["Review requested from bob"],
			priority: true,
		});
		expect(queue.pullRequests[1]).toMatchObject({ title: "Add billing export", author: "ana", hoursInState: 26 });
		expect(queue.pullRequests[2]).toMatchObject({ team: "Web", codeOwner: true, why: ["Review requested from the Web team"] });

		const next = await ask(mcp, "bob", { set: "needs_my_review", limit: 1 });
		expect(numbers(next)).toEqual([2]);
		expect(next.total).toBe(3);
	});

	it("answers which pull requests are ready to merge, and marks the ones that already merge without help", async () => {
		const mcp = radar([
			snapshot({ number: 1, author: ana, ...approvedBy(bob, hour(2)) }),
			snapshot({ number: 2, author: cora, ...approvedBy(bob, hour(3)), inMergeQueue: true }),
			snapshot({ number: 3, author: cora, ...approvedBy(bob, hour(4)), autoMerge: true }),
			snapshot({ number: 4, author: renovate, ...approvedBy(bob, hour(1)) }),
			snapshot({ number: 5, author: ana, ...approvedBy(bob), mergeable: "CONFLICTING" }),
			snapshot({ number: 6, author: ana, reviewRequests: [askedOf(bob)] }),
		]);

		const ready = await ask(mcp, "bob", { set: "ready_to_merge" });
		expect(numbers(ready)).toEqual([1, 2, 3, 4]);
		expect(ready.pullRequests.map((pr) => pr.merge)).toEqual([undefined, "in_queue", "auto_merge", undefined]);
		expect(ready.pullRequests.map((pr) => pr.bot)).toEqual([undefined, undefined, undefined, true]);
		expect(ready.pullRequests[0]).toEqual({
			repo: "acme/web",
			number: 1,
			title: "Change 1",
			url: "https://github.com/acme/web/pull/1",
			author: "ana",
			state: "ready_to_merge",
			hoursInState: 24,
			why: ["Approved by bob"],
		});
		expect(ready.pullRequests[1]?.why).toEqual(["Approved by bob", "In the merge queue"]);
	});

	it("answers which of the viewer's pull requests have failing checks, and names the checks", async () => {
		const mcp = radar([
			snapshot({ number: 1, author: ana, reviewRequests: [askedOf(bob)], checks: [check("test", "failing"), check("lint", "passing")] }),
			snapshot({ number: 2, author: ana, ...approvedBy(bob, hour(2)), checks: [check("build", "failing"), check("e2e", "failing")] }),
			snapshot({ number: 3, author: ana, isDraft: true, createdAt: hour(5), checks: [check("test", "failing")] }),
			snapshot({ number: 4, author: ana, reviewRequests: [askedOf(bob)], checks: [check("test", "pending")] }),
			snapshot({ number: 5, author: bob, reviewRequests: [askedOf(ana)], checks: [check("test", "failing")] }),
		]);

		const failing = await ask(mcp, "ana", { set: "my_failing_checks" });
		expect(numbers(failing)).toEqual([1, 2, 3]);
		expect(failing.pullRequests.map((pr) => pr.failingChecks)).toEqual([["test"], ["build", "e2e"], ["test"]]);
		expect(failing.pullRequests.map((pr) => pr.state)).toEqual(["needs_review", "approved_blocked", "draft"]);
		expect(failing.pullRequests[1]?.why).toEqual(["Approved by bob", "Blocked: a required check is failing (build, e2e)"]);

		expect(numbers(await ask(mcp, "bob", { set: "my_failing_checks" }))).toEqual([5]);
	});

	it("centers every answer on the viewer the caller named, on one shared endpoint", async () => {
		const mcp = radar([
			snapshot({ number: 1, author: ana, ...changesRequestedBy(bob) }),
			snapshot({ number: 2, author: ana, reviewRequests: [askedOf(bob)] }),
			snapshot({ number: 3, author: cora, ...changesRequestedBy(bob) }),
		]);

		const [anaTurn, anaWaiting, coraTurn, bobTurn] = await Promise.all([
			ask(mcp, "ana", { set: "my_turn" }),
			ask(mcp, "ana", { set: "waiting_on_others" }),
			ask(mcp, "cora", { set: "my_turn" }),
			ask(mcp, "bob", { set: "my_turn" }),
		]);
		expect([anaTurn.viewer, numbers(anaTurn)]).toEqual(["ana", [1]]);
		expect(numbers(anaWaiting)).toEqual([2]);
		expect([coraTurn.viewer, numbers(coraTurn)]).toEqual(["cora", [3]]);
		expect(numbers(bobTurn)).toEqual([]);
		expect(anaTurn.pullRequests[0]?.why).toEqual(["bob requested changes 1 day ago"]);

	});

	it("refuses an argument it does not have, so a query that names another person never looks answered", async () => {
		const client = await agentFor(radar([snapshot({ number: 1, author: ana, ...changesRequestedBy(bob) })]), "ana", era);
		const outcome = await client
			.callTool({ name: PULL_REQUESTS_TOOL, arguments: { set: "my_turn", login: "cora" } })
			.then((result) => (result.isError === true ? "refused" : "answered"))
			.catch(() => "refused");
		expect(outcome).toBe("refused");
	});

	it("says that a likely-ready pull request is a guess, with the confidence and the evidence", async () => {
		const mcp = radar([
			snapshot({
				number: 1,
				author: ana,
				headSha: asSha("c2"),
				headCommittedAt: hour(3),
				...changesRequestedBy(bob),
			}),
		]);

		const [pr] = (await ask(mcp, "bob", { set: "needs_my_review" })).pullRequests;
		expect(pr).toMatchObject({
			state: "likely_ready_for_rereview",
			confidence: "medium",
			why: ["bob requested changes 1 day ago", "New commits since bob's review", "bob requested changes without leaving threads, so this guess is less certain"],
		});
	});

	it("lists other people's help-wanted pull requests", async () => {
		const mcp = radar([
			snapshot({ number: 1, author: ana, reviewRequests: [askedOf(cora, hour(0))] }),
			snapshot({ number: 2, author: bob, reviewRequests: [askedOf(cora, hour(0))] }),
			snapshot({ number: 3, author: ana, createdAt: hour(20), reviewRequests: [askedOf(cora, hour(20))] }),
		]);
		expect(numbers(await ask(mcp, "bob", { set: "help_wanted" }))).toEqual([1]);
	});

	it("lists any lane of the shared board, with a bot's pull requests last", async () => {
		const mcp = radar([
			snapshot({ number: 1, author: ana, reviewRequests: [askedOf(cora)] }),
			snapshot({ number: 2, author: renovate, createdAt: hour(0), reviewRequests: [askedOf(cora)] }),
			snapshot({ number: 3, author: cora, createdAt: hour(1), reviewRequests: [askedOf(ana, hour(1))] }),
			snapshot({ number: 4, author: ana, ...approvedBy(cora), mergeable: "CONFLICTING" }),
			snapshot({ number: 5, author: ana, ...changesRequestedBy(cora) }),
		]);

		const needsReview = await ask(mcp, "bob", { set: "needs_review" });
		expect(numbers(needsReview)).toEqual([1, 3, 2]);
		expect(needsReview.pullRequests[2]).toMatchObject({ author: "renovate", bot: true });

		const blocked = await ask(mcp, "bob", { set: "approved_blocked" });
		expect(numbers(blocked)).toEqual([4]);
		expect(blocked.pullRequests[0]?.why).toEqual(["Approved by cora", "Blocked: conflicts with the base branch"]);

		expect(numbers(await ask(mcp, "bob", { set: "changes_requested" }))).toEqual([5]);
	});

	it("tells the agent whom it acts for and that Radar only reads", async () => {
		const client = await agentFor(radar([]), "bob", era);
		const instructions = client.getInstructions() ?? "";
		expect(instructions).toContain("bob");
		expect(instructions).toContain("acme");
		expect(instructions).toMatch(/never writes/);
	});

	it("sends the same answer as text, without the fields that do not apply", async () => {
		const client = await agentFor(radar([snapshot({ number: 1, author: ana, reviewRequests: [askedOf(bob)] })]), "bob", era);
		const result = await client.callTool({ name: PULL_REQUESTS_TOOL, arguments: { set: "needs_my_review" } });
		const [block] = result.content;
		expect(block?.type === "text" ? JSON.parse(block.text) : null).toEqual(result.structuredContent);
		expect(block?.type === "text" ? block.text : "").toBe(
			'{"viewer":"bob","total":1,"pullRequests":[{"repo":"acme/web","number":1,"title":"Change 1","url":"https://github.com/acme/web/pull/1","author":"ana","state":"needs_review","hoursInState":26,"why":["Review requested from bob"]}]}',
		);
	});

	it("refuses a subscription stream, because Radar has nothing to notify", async () => {
		const meta = {
			"io.modelcontextprotocol/protocolVersion": "2026-07-28",
			"io.modelcontextprotocol/clientInfo": { name: "agent", version: "0" },
			"io.modelcontextprotocol/clientCapabilities": {},
		};
		const response = await radar([]).fetch(
			new Request("http://radar.test/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
					"mcp-method": "subscriptions/listen",
					"mcp-protocol-version": "2026-07-28",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "subscriptions/listen", params: { notifications: { toolsListChanged: true }, _meta: meta } }),
			}),
			asLogin("bob"),
		);
		const stream = response.headers.get("content-type")?.includes("event-stream") === true;
		if (stream) await response.body?.cancel();
		expect(stream).toBe(false);
	});

	it("refuses a set it does not have, so no query can name another person", async () => {
		const client = await agentFor(radar([snapshot({ number: 1, author: ana, reviewRequests: [askedOf(bob)] })]), "ana", era);
		const outcome = await client
			.callTool({ name: PULL_REQUESTS_TOOL, arguments: { set: "blocked_by", login: "bob" } })
			.then((result) => (result.isError === true ? "refused" : "answered"))
			.catch(() => "refused");
		expect(outcome).toBe("refused");
	});
});
