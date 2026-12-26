/**
 * モデル ID から、頼み方の違いを決める。
 * モデルを替えるときに書き換えるのは設定のモデル ID だけで済むように、違いはここに集める。
 *
 * - nova-2：答える前に考える量を指定できる
 * - tool：決まったツールを必ず呼ばせられる（前の Nova、4.5 までの Claude）
 * - claude：いまの Claude（4.6 から）。temperature と、ツールを必ず呼ばせる指定が使えないものがある。
 *   考えるのを止められないものもあるため、量（effort）だけを指定する。
 *   （AWS の Bedrock のガイド「Adaptive thinking」、2026-12-26 に確認）
 * - text：ほか（Qwen など）。JSON を文章で返してもらう
 */
export type ModelFamily = "nova-2" | "tool" | "claude" | "text";

const LEGACY_CLAUDE =
  /claude-(?:v\d|instant|3-|(?:opus|sonnet|haiku)-4-(?:[0-5]|\d{8})(?!\d))/;

export function familyOf(modelId: string): ModelFamily {
  if (/(^|\.)amazon\.nova-2-/.test(modelId)) return "nova-2";
  if (/(^|\.)amazon\.nova-/.test(modelId)) return "tool";
  if (/(^|\.)anthropic\.claude-/.test(modelId))
    return LEGACY_CLAUDE.test(modelId) ? "tool" : "claude";
  return "text";
}

/** 答える前に考える量を指定できるか */
export const canReason = (modelId: string) =>
  ["nova-2", "claude"].includes(familyOf(modelId));
