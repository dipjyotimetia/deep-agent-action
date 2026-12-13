import { describe, expect, test } from "bun:test";
import { requireProviderId } from "../src/agent/model.js";

describe("requireProviderId", () => {
  test("accepts a canonical provider and collapses aliases", () => {
    expect(requireProviderId("Anthropic")).toBe("anthropic");
    expect(requireProviderId("azure-openai")).toBe("azure");
    expect(requireProviderId("gemini")).toBe("google");
    expect(requireProviderId("custom")).toBe("openai-compatible");
    expect(requireProviderId("aws")).toBe("bedrock");
    expect(requireProviderId("google-vertexai")).toBe("vertexai");
  });

  test("rejects an unknown provider", () => {
    expect(() => requireProviderId("foo")).toThrow("Unsupported model provider");
  });
});
