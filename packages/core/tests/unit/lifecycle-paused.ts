import { expect } from "vitest";
import { DeadlineExceededError } from "../../src/error-classes.js";
import type { SendOptions } from "../../src/interfaces/lifecycle-api.js";
import { TEST_ADDRESS } from "../support/reliability-fixtures.js";
import { flush, type LifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

/** A send to the paused wallet waits for admission instead of failing fast, then times out. */
export async function expectWalletStillPaused(
	f: Pick<LifecycleFixture, "cannon" | "clock">,
	options: SendOptions = {},
): Promise<void> {
	const sending = f.cannon.send(REQUEST, {
		wallet: TEST_ADDRESS,
		admissionTimeoutMs: 1,
		...options,
	});
	const result = expect(sending).rejects.toMatchObject({
		outcome: "not-submitted",
		category: "deadline",
		cause: expect.any(DeadlineExceededError),
	});
	await flush();
	f.clock.advance(1);
	await result;
}
