import { describe, expect, it } from "vitest";
import { asLogin } from "@radar/core";
import type { Derived } from "@radar/core";
import { courtText, turnText } from "../src/labels.ts";
import { derived } from "./fixtures.ts";

const addressing = (facts: Partial<Derived> = {}) => derived({ state: "changes_requested", court: "author", reasons: [], ...facts });
const shared = addressing({ reasons: [{ kind: "review_also_pending", from: [asLogin("rex")], again: [], teams: [] }] });

describe("the turn line", () => {
	it("names the court for a bystander, and \"your move\" for anyone the card waits on", () => {
		expect(turnText(addressing(), undefined)).toBe("With the author");
		expect(turnText(addressing(), "author")).toBe("Your move");
		expect(turnText(derived(), "direct")).toBe("Your move");
		expect(turnText(derived(), "team")).toBe("Your team's move");
	});

	it("names both sides when the author has feedback to address and a review is still pending", () => {
		expect(turnText(shared, undefined)).toBe("With the author and reviewers");
		expect(turnText(shared, "author")).toBe("Your move, review also pending");
		expect(turnText(shared, "direct")).toBe("Your move, and the author's");
		expect(turnText(shared, "team")).toBe("Your team's move, and the author's");
		expect(courtText(shared)).toBe("With the author and reviewers");
	});
});
