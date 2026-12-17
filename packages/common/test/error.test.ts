import { describe, expect, it } from "vitest";
import { messageOf } from "../src/error.ts";

describe("messageOf", () => {
	it("gives the message of an error", () => {
		expect(messageOf(new TypeError("no such file"))).toBe("no such file");
	});

	it("gives the value itself when it is not an error", () => {
		expect(messageOf("plain string")).toBe("plain string");
		expect(messageOf(42)).toBe("42");
	});
});
