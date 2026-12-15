import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { listenForCancellation } from "../src/cancellation.js";

describe("listenForCancellation", () => {
  test("the first SIGINT or SIGTERM aborts the signal", () => {
    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      const source = new EventEmitter();
      const signal = listenForCancellation(source);
      expect(signal.aborted).toBe(false);
      source.emit(sig);
      expect(signal.aborted).toBe(true);
    }
  });

  test("a second signal is harmless", () => {
    const source = new EventEmitter();
    const signal = listenForCancellation(source);
    source.emit("SIGINT");
    source.emit("SIGTERM");
    expect(signal.aborted).toBe(true);
  });
});
