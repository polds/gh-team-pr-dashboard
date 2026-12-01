import { describe, expect, it } from "vitest";
import { asLogin } from "@radar/core";
import { MEMBERSHIP_TTL_MS, createMembershipCache } from "../src/agent.ts";
import { systemClock } from "../src/clock.ts";
import type { Clock } from "../src/clock.ts";

const ana = asLogin("ana");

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
