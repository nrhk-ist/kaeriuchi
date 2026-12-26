import { expect, it } from "vitest";
import { canReason, familyOf } from "./models";

it.each([
  ["jp.amazon.nova-2-lite-v1:0", "nova-2"],
  ["amazon.nova-pro-v1:0", "tool"],
  ["anthropic.claude-3-5-sonnet-20240620-v1:0", "tool"],
  ["anthropic.claude-sonnet-4-20250514-v1:0", "tool"],
  ["jp.anthropic.claude-haiku-4-5-20251001-v1:0", "tool"],
  ["jp.anthropic.claude-sonnet-4-6", "claude"],
  ["jp.anthropic.claude-haiku-5-5", "claude"],
  ["jp.anthropic.claude-sonnet-5-5", "claude"],
  ["jp.anthropic.claude-sonnet-6", "claude"],
  ["qwen.qwen3-vl-235b-a22b", "text"],
])("%s は %s の頼み方", (id, family) => {
  expect(familyOf(id)).toBe(family);
  expect(canReason(id)).toBe(family === "nova-2" || family === "claude");
});
