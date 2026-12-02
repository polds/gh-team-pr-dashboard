import { describe, expect, it } from "vitest";
import { z } from "zod";
import { asLogin } from "@radar/core";
import { AGENT_TOKEN_DAYS, MEMBERSHIP_TTL_MS, createAgentTokens, createMembershipCache } from "../src/agent.ts";
import { systemClock } from "../src/clock.ts";
import type { Clock } from "../src/clock.ts";
import { silentLogger } from "../src/log.ts";
import { createSealedCodec } from "../src/session.ts";
import { createStore } from "../src/store.ts";

const ana = asLogin("ana");
const bob = asLogin("bob");
const DAY = 86_400_000;

function slowGitHub() {
	const answers: ((member: boolean) => void)[] = [];
	return { answers, check: () => new Promise<boolean>((resolve) => answers.push(resolve)) };
}

function clockAt(start: number) {
	let now = start;
	const clock: Clock = { ...systemClock, now: () => new Date(now) };
	return {
		clock,
		set: (ms: number) => {
			now = ms;
		},
	};
}

describe("the membership cache", () => {
	it("gives overlapping requests for one person one answer, so an older answer never replaces a newer one", async () => {
		const github = slowGitHub();
		const time = clockAt(0);
		const cache = createMembershipCache({ check: github.check, clock: time.clock });

		const first = cache.isMember(ana);
		time.set(1_000);
		const second = cache.isMember(ana);
		expect(github.answers).toHaveLength(1);
		github.answers[0]?.(true);
		expect(await Promise.all([first, second])).toEqual([true, true]);

		time.set(2_000);
		expect(await cache.isMember(ana)).toBe(true);
		expect(github.answers).toHaveLength(1);
	});

	it("counts the hour from when the check began, so a slow answer does not buy extra time", async () => {
		const github = slowGitHub();
		const time = clockAt(0);
		const cache = createMembershipCache({ check: github.check, clock: time.clock });

		const first = cache.isMember(ana);
		time.set(30_000);
		github.answers[0]?.(true);
		expect(await first).toBe(true);

		time.set(MEMBERSHIP_TTL_MS);
		const afterTheHour = cache.isMember(ana);
		expect(github.answers).toHaveLength(2);
		github.answers[1]?.(false);
		expect(await afterTheHour).toBe(false);
	});

	it("does not remember a failed check, and lets the next request ask again", async () => {
		let calls = 0;
		const cache = createMembershipCache({
			check: async () => {
				calls += 1;
				if (calls === 1) throw new Error("GitHub responded 502");
				return true;
			},
			clock: systemClock,
		});
		await expect(cache.isMember(ana)).rejects.toThrow("502");
		expect(await cache.isMember(ana)).toBe(true);
		expect(calls).toBe(2);
	});
});

describe("agent tokens", () => {
	const at = (ms: number) => new Date(ms);
	const tokens = () => {
		const store = createStore({ file: null, clock: systemClock, log: silentLogger });
		return { store, tokens: createAgentTokens({ mode: "github", secret: "s".repeat(64), store }) };
	};

	it("opens a token as the person who created it until it expires", () => {
		const { tokens: agentTokens } = tokens();
		const { token, expiresAt } = agentTokens.mint(ana, at(1_000));
		expect(expiresAt).toBe(1_000 + AGENT_TOKEN_DAYS * DAY);
		expect(agentTokens.open(token, at(2_000))).toMatchObject({ login: "ana" });
		expect(agentTokens.open(token, at(expiresAt - 1))).toMatchObject({ login: "ana" });
		expect(agentTokens.open(token, at(expiresAt))).toBeNull();
	});

	it("ends every token a person created so far, and leaves other people's tokens alone", () => {
		const { tokens: agentTokens } = tokens();
		const first = agentTokens.mint(ana, at(1_000)).token;
		const second = agentTokens.mint(ana, at(2_000)).token;
		const bobs = agentTokens.mint(bob, at(1_500)).token;

		agentTokens.endAll(ana, at(3_000));

		expect(agentTokens.open(first, at(3_001))).toBeNull();
		expect(agentTokens.open(second, at(3_001))).toBeNull();
		expect(agentTokens.open(bobs, at(3_001))).toMatchObject({ login: "bob" });
	});

	it("opens a token that the person creates after ending the old ones", () => {
		const { tokens: agentTokens } = tokens();
		agentTokens.endAll(ana, at(3_000));
		const fresh = agentTokens.mint(ana, at(3_001)).token;
		expect(agentTokens.open(fresh, at(3_002))).toMatchObject({ login: "ana" });
	});

	it("ends a token created in the same millisecond as the end, so a tie never keeps a token alive", () => {
		const { tokens: agentTokens } = tokens();
		const tied = agentTokens.mint(ana, at(3_000)).token;
		agentTokens.endAll(ana, at(3_000));
		expect(agentTokens.open(tied, at(3_001))).toBeNull();
	});

	it("keeps every token created after an end alive and ends every token created before one, even inside one millisecond", () => {
		const { tokens: agentTokens } = tokens();
		const now = at(3_000);
		agentTokens.endAll(ana, now);
		const afterFirstEnd = agentTokens.mint(ana, now).token;
		expect(agentTokens.open(afterFirstEnd, now)).toMatchObject({ login: "ana" });

		agentTokens.endAll(ana, now);
		expect(agentTokens.open(afterFirstEnd, now)).toBeNull();
		const afterSecondEnd = agentTokens.mint(ana, now).token;
		expect(agentTokens.open(afterSecondEnd, now)).toMatchObject({ login: "ana" });
	});

	it("ends a person's tokens whatever case GitHub gave their login when each token was created", () => {
		const { tokens: agentTokens } = tokens();
		const asAna = agentTokens.mint(asLogin("Ana"), at(1_000)).token;
		const asBob = agentTokens.mint(bob, at(1_000)).token;
		agentTokens.endAll(asLogin("ana"), at(2_000));
		expect(agentTokens.open(asAna, at(2_001))).toBeNull();
		expect(agentTokens.open(asBob, at(2_001))).toMatchObject({ login: "bob" });
	});

	it("keeps the tokens ended when a later end comes with an earlier clock", () => {
		const { tokens: agentTokens } = tokens();
		const token = agentTokens.mint(ana, at(2_000)).token;
		agentTokens.endAll(ana, at(3_000));
		agentTokens.endAll(ana, at(1_000));
		expect(agentTokens.open(token, at(3_001))).toBeNull();
	});

	it("refuses a token that would live longer than the lifetime allows, so a shorter lifetime takes effect at once", () => {
		const { tokens: agentTokens } = tokens();
		const forge = createSealedCodec({
			mode: "github",
			secret: "s".repeat(64),
			purpose: "agent token v1",
			schema: z.object({ login: z.string(), issuedAt: z.number(), expiresAt: z.number() }),
		});
		const exact = `radar_agent_${forge.seal({ login: "ana", issuedAt: 1_000, expiresAt: 1_000 + AGENT_TOKEN_DAYS * DAY })}`;
		const longer = `radar_agent_${forge.seal({ login: "ana", issuedAt: 1_000, expiresAt: 1_001 + AGENT_TOKEN_DAYS * DAY })}`;
		expect(agentTokens.open(exact, at(2_000))).toMatchObject({ login: "ana" });
		expect(agentTokens.open(longer, at(2_000))).toBeNull();
	});

	it("drops an end once every token it could cover has expired", () => {
		const { store, tokens: agentTokens } = tokens();
		agentTokens.endAll(ana, at(1_000));
		agentTokens.endAll(bob, at(1_000 + AGENT_TOKEN_DAYS * DAY + 1));
		expect(store.tokensEndedAt(ana)).toBeNull();
		expect(store.tokensEndedAt(bob)).toBe(1_000 + AGENT_TOKEN_DAYS * DAY + 1);
	});
});
