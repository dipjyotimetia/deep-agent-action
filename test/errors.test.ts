import { expect, test } from "bun:test";
import { errorMessage } from "../src/errors.js";

test("errorMessage reads errors and tolerates any other thrown value", () => {
  expect(errorMessage(new TypeError("bad input"))).toBe("bad input");
  expect(errorMessage("plain string")).toBe("plain string");
  expect(errorMessage(undefined)).toBe("undefined");
});
