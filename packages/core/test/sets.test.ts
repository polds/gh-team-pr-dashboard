import { describe, expect, it } from "vitest";
import { LANES, SETS, SET_IDS } from "../src/index.ts";
import type { Card, SetId } from "../src/index.ts";
import { asAuthor, bot, card, direct, hour, human, viaTeam } from "./builders.ts";

const rex = human("rex");
const cora = human("cora");
const renovate = bot("renovate");

const failing = (...names: string[]): Card["checks"] => ({ verdict: "failing", failing: names, pending: [], total: names.length + 1 });
const numbersIn = (set: SetId, cards: Card[], viewer = rex) => SETS[set].select(cards, viewer.login).map((c) => c.number);

describe("needs_my_review", () => {
	it("lists requests made of the viewer by name in board order, then requests made of the viewer's teams", () => {
		const cards = [
			card({ number: 1, since: hour(5), derived: { actors: [direct(rex)] } }),
			card({ number: 2, since: hour(0), derived: { actors: [viaTeam(rex, "web")] } }),
			card({ number: 3, since: hour(9), priority: true, derived: { actors: [direct(rex)] } }),
			card({ number: 4, since: hour(1), derived: { actors: [direct(rex)] } }),
		];
		expect(numbersIn("needs_my_review", cards)).toEqual([3, 4, 1, 2]);
	});

	it("keeps a request that still waits on the viewer after another reviewer asked for changes", () => {
		const cards = [card({ number: 1, derived: { state: "changes_requested", court: "author", actors: [asAuthor(cora), direct(rex)] } })];
		expect(numbersIn("needs_my_review", cards)).toEqual([1]);
	});

	it("leaves out requests made of other people, the viewer's own pull requests, and pull requests that ended", () => {
		const cards = [
			card({ number: 1, derived: { actors: [direct(cora)] } }),
			card({ number: 2, author: rex, derived: { state: "changes_requested", court: "author", actors: [asAuthor(rex)] } }),
			card({ number: 3, derived: { state: "merged", court: "nobody", actors: [direct(rex)] } }),
		];
		expect(numbersIn("needs_my_review", cards)).toEqual([]);
	});
});

describe("my_turn and waiting_on_others", () => {
	const cards = [
		card({ number: 1, author: rex, derived: { state: "changes_requested", court: "author", actors: [asAuthor(rex)] } }),
		card({ number: 2, author: rex, derived: { state: "ready_to_merge", court: "author", actors: [asAuthor(rex)] } }),
		card({ number: 3, author: rex, derived: { state: "in_review", actors: [direct(cora)] } }),
		card({ number: 4, author: rex, derived: { state: "ready_to_merge", court: "ci", reasons: [{ kind: "in_merge_queue" }] } }),
		card({ number: 5, author: cora, derived: { state: "changes_requested", court: "author", actors: [asAuthor(cora)] } }),
	];

	it("splits the viewer's own pull requests by whether the viewer is the one who must act", () => {
		expect(numbersIn("my_turn", cards)).toEqual([1, 2]);
		expect(numbersIn("waiting_on_others", cards)).toEqual([3, 4]);
	});

	it("gives another viewer that viewer's pull requests", () => {
		expect(numbersIn("my_turn", cards, cora)).toEqual([5]);
	});
});

describe("my_failing_checks", () => {
	it("lists the viewer's open pull requests with a failing check in board order, whatever their state", () => {
		const cards = [
			card({ number: 1, author: rex, since: hour(4), checks: failing("test") }),
			card({ number: 2, author: rex, since: hour(2), checks: failing("lint"), derived: { state: "draft", court: "author", actors: [asAuthor(rex)] } }),
			card({ number: 3, author: rex, since: hour(3), checks: failing("build"), derived: { state: "approved_blocked", court: "author", blockers: ["ci_failing"] } }),
		];
		expect(numbersIn("my_failing_checks", cards)).toEqual([2, 3, 1]);
	});

	it("leaves out other people's failures, passing and pending checks, and pull requests that ended", () => {
		const cards = [
			card({ number: 1, author: cora, checks: failing("test") }),
			card({ number: 2, author: rex, checks: { verdict: "passing", failing: [], pending: [], total: 2 } }),
			card({ number: 3, author: rex, checks: { verdict: "pending", failing: [], pending: ["test"], total: 2 } }),
			card({ number: 4, author: rex, checks: failing("test"), derived: { state: "merged", court: "nobody" } }),
			card({ number: 5, author: rex, checks: failing("test"), derived: { state: "closed", court: "nobody" } }),
		];
		expect(numbersIn("my_failing_checks", cards)).toEqual([]);
	});
});

describe("ready_to_merge", () => {
	it("lists the board's lane for anyone's pull requests, then the bot pull requests in the same state", () => {
		const ready = { state: "ready_to_merge", court: "author" } as const;
		const cards = [
			card({ number: 1, author: renovate, isBotPr: true, since: hour(0), derived: ready }),
			card({ number: 2, author: cora, since: hour(3), derived: ready }),
			card({ number: 3, author: rex, since: hour(1), derived: ready }),
			card({ number: 4, author: rex, derived: { state: "approved_blocked", court: "author", blockers: ["conflicts"] } }),
			card({ number: 5, author: renovate, isBotPr: true, derived: { state: "needs_review" } }),
			card({ number: 6, author: renovate, isBotPr: true, derived: { state: "merged", court: "nobody" } }),
			card({ number: 7, author: cora, since: hour(2), derived: { ...ready, court: "ci", reasons: [{ kind: "in_merge_queue" }] } }),
		];
		expect(numbersIn("ready_to_merge", cards)).toEqual([3, 7, 2, 1]);
	});
});

describe("the lane sets", () => {
	it("cover every lane of the board, each with its bot pull requests last", () => {
		const cards = [
			card({ number: 1, author: cora, since: hour(2), derived: { state: "needs_review" } }),
			card({ number: 2, author: renovate, isBotPr: true, since: hour(0), derived: { state: "needs_review" } }),
			card({ number: 3, author: rex, since: hour(1), derived: { state: "needs_review" } }),
			card({ number: 4, author: cora, derived: { state: "in_review" } }),
			card({ number: 5, author: cora, derived: { state: "changes_requested", court: "author" } }),
			card({ number: 6, author: cora, derived: { state: "likely_ready_for_rereview" } }),
			card({ number: 7, author: cora, derived: { state: "approved_blocked", court: "author", blockers: ["conflicts"] } }),
			card({ number: 8, author: cora, derived: { state: "draft", court: "author" } }),
			card({ number: 9, author: cora, derived: { state: "merged", court: "nobody" } }),
		];
		expect(numbersIn("needs_review", cards)).toEqual([3, 1, 2]);
		expect(numbersIn("in_review", cards)).toEqual([4]);
		expect(numbersIn("changes_requested", cards)).toEqual([5]);
		expect(numbersIn("likely_ready_for_rereview", cards)).toEqual([6]);
		expect(numbersIn("approved_blocked", cards)).toEqual([7]);
		expect(LANES.every((lane) => SET_IDS.includes(lane.id))).toBe(true);
	});

	it("give every viewer the same list", () => {
		const cards = [card({ number: 1, author: rex, derived: { state: "in_review" } })];
		expect(numbersIn("in_review", cards, rex)).toEqual(numbersIn("in_review", cards, cora));
	});
});

describe("help_wanted", () => {
	it("lists other people's pull requests that the board marks help wanted", () => {
		const cards = [
			card({ number: 1, author: cora, helpWanted: { suggested: [] } }),
			card({ number: 2, author: cora }),
			card({ number: 3, author: rex, helpWanted: { suggested: [] } }),
		];
		expect(numbersIn("help_wanted", cards)).toEqual([1]);
	});
});
