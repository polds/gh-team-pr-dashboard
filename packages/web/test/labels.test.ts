import { describe, expect, it } from "vitest";
import { asLogin } from "@radar/core";
import type { Derived } from "@radar/core";
import { alsoWith, courtText } from "../src/labels.ts";
import { derived } from "./fixtures.ts";

const addressing = (facts: Partial<Derived> = {}) => derived({ state: "changes_requested", court: "author", reasons: [], ...facts });
const shared = addressing({ reasons: [{ kind: "review_also_pending", from: [asLogin("rex")], again: [], teams: [] }] });

describe("a pull request that waits on both sides", () => {
	it("names the other side on a second line: reviewers for the author and a bystander, the author for a requested reviewer", () => {
		expect(alsoWith(shared, undefined)).toBe("reviewers");
		expect(alsoWith(shared, "author")).toBe("reviewers");
		expect(alsoWith(shared, "direct")).toBe("author");
		expect(alsoWith(shared, "team")).toBe("author");
		expect(courtText(shared)).toBe("With the author and reviewers");
	});

	it("has no second line when only one side has work", () => {
		expect(alsoWith(addressing(), "author")).toBeNull();
		expect(alsoWith(derived(), "direct")).toBeNull();
		expect(courtText(addressing())).toBe("With the author");
	});
});
