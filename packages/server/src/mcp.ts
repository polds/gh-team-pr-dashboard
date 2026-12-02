import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import type { McpRequestContext } from "@modelcontextprotocol/server";
import { SETS, SET_IDS, asLogin, explain } from "@radar/core";
import type { Card, Login, Reason } from "@radar/core";
import { z } from "zod";
import type { Board } from "./board.ts";
import type { Clock } from "./clock.ts";
import type { Config } from "./config.ts";

export interface Mcp {
	fetch(request: Request, authenticatedViewer: Login): Promise<Response>;
}

export interface McpDeps {
	board: Pick<Board, "cards">;
	clock: Pick<Clock, "now">;
	config: Pick<Config, "org">;
}

export const PULL_REQUESTS_TOOL = "radar_pull_requests";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const HOUR_MS = 3_600_000;

const inputSchema = z.strictObject({
	set: z.enum(SET_IDS).describe("The set to list."),
	limit: z
		.number()
		.int()
		.min(1)
		.max(MAX_LIMIT)
		.default(DEFAULT_LIMIT)
		.describe("The most pull requests to return. Pass 1 to get only the next one."),
});

const pullRequestSchema = z.object({
	repo: z.string().describe("owner/name on github.com."),
	number: z.number(),
	title: z.string(),
	url: z.string(),
	author: z.string(),
	state: z.enum([
		"draft",
		"needs_review",
		"in_review",
		"changes_requested",
		"likely_ready_for_rereview",
		"approved_blocked",
		"ready_to_merge",
		"merged",
		"closed",
	]),
	hoursInState: z.number().describe("Whole hours since the pull request entered its state."),
	why: z.array(z.string()).describe("The reasons the board shows for the state."),
	priority: z.literal(true).optional().describe("It has a priority label, so it sorts first."),
	bot: z.literal(true).optional().describe("A bot wrote it."),
	confidence: z
		.enum(["high", "medium", "confirmed"])
		.optional()
		.describe("Set only for likely_ready_for_rereview, which is a guess. confirmed means that the author said it is ready."),
	team: z.string().optional().describe("The review was asked of this team, which the viewer is on, and not of the viewer by name."),
	codeOwner: z.literal(true).optional().describe("The viewer's review was asked as a code owner."),
	failingChecks: z.array(z.string()).optional().describe("Names of the failing checks, required or not."),
	merge: z
		.enum(["in_queue", "auto_merge"])
		.optional()
		.describe("It merges without more help: it is in the merge queue, or auto-merge is on. Do not enqueue it again."),
});

const outputSchema = z.object({
	viewer: z.string().describe("The GitHub login of the person the answer is for."),
	total: z.number().describe("The size of the whole set. It is larger than the list when limit cut the list."),
	pullRequests: z.array(pullRequestSchema),
});

type PullRequest = z.infer<typeof pullRequestSchema>;

const flag = (on: boolean) => (on ? true : undefined);

function pullRequestOf(card: Card, viewer: Login, now: Date): PullRequest {
	const { derived } = card;
	const via = derived.actors.find((actor) => actor.login === viewer)?.via;
	const because = (kind: Reason["kind"]) => derived.reasons.some((reason) => reason.kind === kind);
	return {
		repo: card.repo,
		number: card.number,
		title: card.title,
		url: card.url,
		author: card.author.login,
		state: derived.state,
		hoursInState: Math.max(0, Math.floor((now.getTime() - Date.parse(card.since)) / HOUR_MS)),
		why: derived.reasons.map((reason) => explain(reason, now)),
		priority: flag(card.priority),
		bot: flag(card.isBotPr),
		confidence: derived.confidence ?? undefined,
		team: via?.kind === "team" ? via.name : undefined,
		codeOwner: flag(via !== undefined && via.kind !== "author" && via.asCodeOwner),
		failingChecks: card.checks.failing.length > 0 ? card.checks.failing : undefined,
		merge: because("in_merge_queue") ? "in_queue" : because("auto_merge_enabled") ? "auto_merge" : undefined,
	};
}

function describeTool(org: string): string {
	return [
		`Lists one set of open pull requests from the PR Review Radar board of the ${org} GitHub organization.`,
		"The viewer is the person you act for. Every set is in the order to act on: priority label first, then longest wait. In a set of everyone's pull requests, the ones that a bot wrote come last.",
		"This tool only reads. Review, enqueue, or push with your GitHub tools.",
		"Sets:",
		...SET_IDS.map((id) => `- ${id}: ${SETS[id].description}`),
	].join("\n");
}

const instructionsFor = (org: string, viewer: Login) =>
	`PR Review Radar shows every open pull request in the ${org} GitHub organization and whose turn it is. You act for ${viewer}. Radar never writes to GitHub, so review, merge, and push with your own GitHub tools.`;

/** The SDK passes the factory only its own auth record, so the viewer travels in `extra`. The token fields stay empty because the caller already authenticated the request. */
const VIEWER = "viewer";

function viewerOf(context: McpRequestContext): Login {
	const viewer = context.authInfo?.extra?.[VIEWER];
	if (typeof viewer !== "string") throw new Error("The MCP handler ran without a viewer.");
	return asLogin(viewer);
}

/** The SDK would hold a `subscriptions/listen` stream open for as long as the client likes, past the life of the token that opened it, under one cap that all viewers share. Radar sends no notification, so it opens none. */
const NO_SUBSCRIPTIONS = { maxSubscriptions: 0 };

export function createMcp({ board, clock, config }: McpDeps): Mcp {
	const description = describeTool(config.org);

	const handler = createMcpHandler((context) => {
		const viewer = viewerOf(context);
		const server = new McpServer({ name: "pr-review-radar", version: "0.1.0" }, { instructions: instructionsFor(config.org, viewer) });
		server.registerTool(
			PULL_REQUESTS_TOOL,
			{
				title: "Pull requests by board set",
				description,
				inputSchema,
				outputSchema,
				annotations: { readOnlyHint: true, openWorldHint: false },
			},
			({ set, limit }) => {
				const now = clock.now();
				const cards = SETS[set].select(board.cards(), viewer);
				const result: z.infer<typeof outputSchema> = {
					viewer,
					total: cards.length,
					pullRequests: cards.slice(0, limit).map((card) => pullRequestOf(card, viewer, now)),
				};
				return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
			},
		);
		return server;
	}, NO_SUBSCRIPTIONS);

	return {
		fetch: (request, viewer) =>
			handler.fetch(request, { authInfo: { token: "", clientId: "", scopes: [], extra: { [VIEWER]: viewer } } }),
	};
}
