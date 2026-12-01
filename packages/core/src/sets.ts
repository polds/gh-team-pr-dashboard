import { mineFor } from "./mine.ts";
import type { Login } from "./model.ts";
import { LANES, compareCards, layoutBoard } from "./order.ts";
import type { LaneId } from "./order.ts";
import type { Card } from "./protocol.ts";

const VIEWER_SET_IDS = ["needs_my_review", "my_turn", "waiting_on_others", "my_failing_checks", "help_wanted"] as const;

type ViewerSetId = (typeof VIEWER_SET_IDS)[number];

export type SetId = ViewerSetId | LaneId;

export const SET_IDS: readonly SetId[] = [...VIEWER_SET_IDS, ...LANES.map((lane) => lane.id)];

export interface PullRequestSet {
	description: string;
	/** The cards of the set, in the order to act on them. */
	select(cards: Card[], viewer: Login): Card[];
}

const hasEnded = (card: Card) => card.derived.state === "merged" || card.derived.state === "closed";

const LANE_DESCRIPTION: Record<LaneId, string> = {
	needs_review: "Everyone's pull requests that no reviewer has looked at yet.",
	in_review: "Everyone's pull requests that a reviewer has started on and that wait on reviewers.",
	changes_requested: "Everyone's pull requests that wait on their author to address a reviewer's feedback.",
	likely_ready_for_rereview:
		"Everyone's pull requests whose author seems to have addressed the feedback, so they wait on reviewers again. This state is a guess, and each one says how sure it is.",
	approved_blocked: "Everyone's approved pull requests that something still blocks from merging. The reasons name the blocker.",
	ready_to_merge:
		"Everyone's approved pull requests that have no merge blocker. One that is already in the merge queue or has auto-merge on says so, and needs no more help.",
};

const laneSet = (id: LaneId): PullRequestSet => ({
	description: LANE_DESCRIPTION[id],
	select: (cards) => {
		const { lanes, bots } = layoutBoard(cards);
		return [...lanes[id], ...bots.filter((card) => card.derived.state === id)];
	},
});

const VIEWER_SETS: Record<ViewerSetId, PullRequestSet> = {
	needs_my_review: {
		description:
			"Pull requests that wait on the viewer's review. Requests made of the viewer by name come first, then requests made of the viewer's teams. The first one is what to review next.",
		select: (cards, viewer) => {
			const mine = mineFor(viewer, cards);
			return [...mine.needsMyReview, ...mine.teamRequests];
		},
	},
	my_turn: {
		description:
			"The viewer's own pull requests that wait on the viewer: a reviewer asked for changes, a merge blocker is the author's to fix, or the pull request is approved and ready to merge.",
		select: (cards, viewer) => mineFor(viewer, cards).myTurn,
	},
	waiting_on_others: {
		description: "The viewer's own pull requests that wait on reviewers, on CI, or on the merge queue.",
		select: (cards, viewer) => mineFor(viewer, cards).waitingOnOthers,
	},
	my_failing_checks: {
		description: "The viewer's own open pull requests that have a failing check, drafts included.",
		select: (cards, viewer) =>
			cards.filter((card) => card.author.login === viewer && !hasEnded(card) && card.checks.failing.length > 0).sort(compareCards),
	},
	help_wanted: {
		description:
			"Other people's pull requests that have waited on reviewers for longer than the board's help-wanted threshold. Offer them when needs_my_review is empty.",
		select: (cards, viewer) => layoutBoard(cards).helpWanted.filter((card) => card.author.login !== viewer),
	},
};

export const SETS: Record<SetId, PullRequestSet> = {
	...VIEWER_SETS,
	...(Object.fromEntries(LANES.map((lane) => [lane.id, laneSet(lane.id)])) as Record<LaneId, PullRequestSet>),
};
