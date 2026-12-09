import { registerRateLimitPolicy, resetRateLimitState } from "@bio-mcp/shared/http/rest-fetch";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NLM_MIN_INTERVAL_MS, NLM_RATE_LIMIT_KEY, nlmSearch } from "./nlm";

describe("nlmSearch rate-limit policy registration (BONUS-LH-1)", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		resetRateLimitState();
		registerRateLimitPolicy({ key: NLM_RATE_LIMIT_KEY, minIntervalMs: NLM_MIN_INTERVAL_MS });
	});

	it("registers nlm-clinical-tables policy at module load and throttles concurrent nlmSearch calls", async () => {
		const dispatchTimes: number[] = [];
		let t0 = 0;
		const fetcher = vi.fn(async () => {
			dispatchTimes.push(Date.now() - t0);
			return new Response(JSON.stringify([1, ["5A11"], null, [["5A11", "Type 2 diabetes mellitus", "stem"]]]), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		});
		vi.stubGlobal("fetch", fetcher);

		t0 = Date.now();
		const results = await Promise.all([
			nlmSearch("diabetes"),
			nlmSearch("asthma"),
		]);

		expect(results).toHaveLength(2);
		expect(results[0].results[0].code).toBe("5A11");
		expect(dispatchTimes).toHaveLength(2);
		const gapMs = dispatchTimes[1] - dispatchTimes[0];
		expect(gapMs).toBeGreaterThanOrEqual(NLM_MIN_INTERVAL_MS - 30);
	});
});
