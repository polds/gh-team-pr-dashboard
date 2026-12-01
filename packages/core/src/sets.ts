import { mineFor } from "./mine.ts";
import type { Login } from "./model.ts";
import { compareCards, layoutBoard } from "./order.ts";
import type { Card } from "./protocol.ts";

export const SET_IDS = ["needs_my_review", "my_turn", "waiting_on_others", "my_failing_checks", "ready_to_merge", "help_wanted"] as const;

export type SetId = (typeof SET_IDS)[number];

/**
 * A named list of pull requests that an agent can ask for. The viewer is the person the agent acts for,
 * and the only person a set centers on. No set takes another person's login.
 */
export interface PullRequestSet {
	/** What the set holds, in words an agent reads to pick it. */
	about: string;
	/** The cards of the set, in the order to act on them. */
	select(cards: Card[], viewer: Login): Card[];
}

const hasEnded = (card: Card) => card.derived.state === "merged" || card.derived.state === "closed";

export const SETS: Record<SetId, PullRequestSet> = {
	needs_my_review: {
		about:
			"Pull requests that wait on the viewer's review. Requests made of the viewer by name come first, then requests made of the viewer's teams. The first one is what to review next.",
		select: (cards, viewer) => {
			const mine = mineFor(viewer, cards);
			return [...mine.needsMyReview, ...mine.teamRequests];
		},
	},
	my_turn: {
		about:
			"The viewer's own pull requests that wait on the viewer: a reviewer asked for changes, a merge blocker is the author's to fix, or the pull request is approved and ready to merge.",
		select: (cards, viewer) => mineFor(viewer, cards).myTurn,
	},
	waiting_on_others: {
		about: "The viewer's own pull requests that wait on reviewers, on CI, or on the merge queue.",
		select: (cards, viewer) => mineFor(viewer, cards).waitingOnOthers,
	},
	my_failing_checks: {
		about: "The viewer's own open pull requests that have a failing check, drafts included.",
		select: (cards, viewer) =>
			cards.filter((card) => card.author.login === viewer && !hasEnded(card) && card.checks.failing.length > 0).sort(compareCards),
	},
	ready_to_merge: {
		about: "Every approved pull request that has no merge blocker, whoever wrote it. Pull requests that a bot wrote come last.",
		select: (cards) => {
			const { lanes, bots } = layoutBoard(cards);
			return [...lanes.ready_to_merge, ...bots.filter((card) => card.derived.state === "ready_to_merge")];
		},
	},
	help_wanted: {
		about:
			"Other people's pull requests that have waited on reviewers for longer than the board's help-wanted threshold. Offer them when needs_my_review is empty.",
		select: (cards, viewer) => layoutBoard(cards).helpWanted.filter((card) => card.author.login !== viewer),
	},
};
