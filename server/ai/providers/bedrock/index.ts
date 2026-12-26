import "server-only";
import {
  BedrockRuntimeClient,
  type ContentBlock,
  ConverseCommand,
  type ConverseCommandInput,
  type ConverseCommandOutput,
} from "@aws-sdk/client-bedrock-runtime";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { z } from "zod";
import type { BedrockModels, ReasoningEffort } from "@/server/config";
import { familyOf } from "../../models";
import {
  analyzePrompt,
  classifyPrompt,
  generatePrompt,
  gradePrompt,
  type Prompt,
  solvePrompt,
} from "../../prompts";
import type {
  AIProvider,
  AiRole,
  CallContext,
  WithUsage,
} from "../../provider";
import {
  ClassifyResult,
  GradeResult,
  MistakeAnalysis,
  ProblemDrafts,
  SolveResult,
} from "../../schemas";

/**
 * Amazon Bedrock のプロバイダー（Nova・Claude・Qwen など。モデルは設定で決める）。
 * AWS の SDK を使ってよいのは、このディレクトリの中だけ（U2-PORT-1）。
 * 認証情報は AWS の標準の仕組み（AWS_PROFILE、SSO、実行環境のロール）から読む（U2-SEC-1）。
 */

const MAX_TOKENS: Record<AiRole, number> = {
  analyze: 1200,
  classify: 400,
  generate: 1200,
  verify: 300,
  grade: 300,
};

/** 考える分のトークン（出力の上限に含まれるため、足しておく） */
const REASONING_TOKENS: Record<ReasoningEffort, number> = {
  off: 0,
  low: 4000,
  medium: 10_000,
};

/**
 * 渡す JSON の形。Nova は、いちばん外側に type・properties・required しか置けない
 * （AWS の Nova のガイド「Defining a tool」）。ほかのモデルでも、これで足りる。
 */
function inputSchemaOf(schema: z.ZodType) {
  const { type, properties, required } = z.toJSONSchema(schema, {
    target: "draft-7",
  });
  return { type, properties, required };
}

/** 文章で返った答えから、JSON を取り出す（前後の説明や ``` は捨てる） */
function jsonIn(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) return undefined;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

type ModelRequest = Pick<
  ConverseCommandInput,
  "toolConfig" | "additionalModelRequestFields" | "inferenceConfig"
>;

/** モデルに合わせた頼み方（答えの形・考える量・出力の上限）。違いは models.ts の分け方で決まる */
function requestFor(
  modelId: string,
  schema: z.ZodType,
  effort: ReasoningEffort,
  answerTokens: number,
): { rule?: string; request: ModelRequest } {
  const json = inputSchemaOf(schema);
  const tools = [
    {
      toolSpec: {
        name: "submit",
        description: "結果を返す",
        inputSchema: { json: json as never },
      },
    },
  ];
  const inferenceConfig = { maxTokens: answerTokens, temperature: 0.2 };
  const forced = {
    inferenceConfig,
    toolConfig: { tools, toolChoice: { tool: { name: "submit" } } },
  };
  switch (familyOf(modelId)) {
    case "text":
      return {
        rule: `ツールは使えません。代わりに、次の JSON Schema に合う JSON を1つだけ、文章で返してください。説明や \`\`\` は付けないでください。\n${JSON.stringify(json)}`,
        request: { inferenceConfig },
      };
    case "tool":
      return { request: forced };
    case "nova-2":
      if (effort === "off") return { request: forced };
      // 考えさせるときに必ずツールを呼ばせてよいかは、AWS の資料に書かれていない。
      // 任せる形（auto）にして、文章で返ったときも読む
      return {
        request: {
          inferenceConfig: {
            ...inferenceConfig,
            maxTokens: answerTokens + REASONING_TOKENS[effort],
          },
          toolConfig: { tools, toolChoice: { auto: {} } },
          additionalModelRequestFields: {
            reasoningConfig: { type: "enabled", maxReasoningEffort: effort },
          },
        },
      };
    case "claude": {
      // 考えるのを止められないモデルがあるため、off は、いちばん少ない low にする
      const claudeEffort = effort === "off" ? "low" : effort;
      return {
        rule: "結果は、必ず submit ツールを1回だけ呼んで返してください。",
        request: {
          inferenceConfig: {
            maxTokens: answerTokens + REASONING_TOKENS[claudeEffort],
          },
          toolConfig: { tools, toolChoice: { auto: {} } },
          additionalModelRequestFields: {
            thinking: { type: "adaptive" },
            output_config: { effort: claudeEffort },
          },
        },
      };
    }
  }
}

/** 役割ごとに使うモデルの設定。間違いのタイプの判定は、解析と同じモデルを使う */
const MODEL_OF: Record<AiRole, keyof BedrockModels> = {
  analyze: "analyze",
  classify: "analyze",
  generate: "generate",
  verify: "verify",
  grade: "grade",
};

/** やり直しの回数（スキーマの検証の失敗と、一時的なエラー。BR-U2-3） */
const MAX_RETRIES = 2;
const RETRYABLE = new Set([
  "ThrottlingException",
  "ServiceUnavailableException",
  "InternalServerException",
  "ModelNotReadyException",
]);

export class InvalidOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidOutputError";
  }
}

export interface BedrockProviderOptions {
  region: string;
  profile?: string;
  models: BedrockModels;
  /** 答える前に考える量（書かなければ off。使えないモデルでは無視する） */
  reasoning?: Record<keyof BedrockModels, ReasoningEffort>;
  /** テスト用：SDK のクライアントを差し替える */
  client?: BedrockRuntimeClient;
  /** テスト用：待ち時間を短くする */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function backoffMs(attempt: number): number {
  // 0.5秒、1秒…に、ゆらぎを付ける（U2-PERF-3）
  const base = 500 * 2 ** attempt;
  return base / 2 + Math.random() * (base / 2);
}

export function createBedrockProvider(
  opts: BedrockProviderOptions,
): AIProvider {
  const client =
    opts.client ??
    new BedrockRuntimeClient({
      region: opts.region,
      credentials: fromNodeProviderChain(
        opts.profile ? { profile: opts.profile } : {},
      ),
      maxAttempts: 1, // やり直しは自分で行う（スキーマの失敗もまとめて数えるため）
    });
  const sleep = opts.sleep ?? defaultSleep;

  async function callTool<I, S extends z.ZodType>(
    role: AiRole,
    prompt: Prompt<I>,
    input: I,
    schema: S,
    ctx: CallContext,
    image?: { mime: "image/jpeg" | "image/png"; data: Uint8Array },
  ): Promise<WithUsage<z.infer<S>>> {
    const modelId = opts.models[MODEL_OF[role]];
    const effort = opts.reasoning?.[MODEL_OF[role]] ?? "off";
    const { rule, request } = requestFor(
      modelId,
      schema,
      effort,
      MAX_TOKENS[role],
    );
    const content: ContentBlock[] = [];
    if (image) {
      content.push({
        image: {
          format: image.mime === "image/png" ? "png" : "jpeg",
          source: { bytes: image.data },
        },
      });
    }
    content.push({ text: prompt.user(input) });

    let inputTokens = 0;
    let outputTokens = 0;
    let lastError: unknown;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (attempt > 0) await sleep(backoffMs(attempt - 1));
      let res: ConverseCommandOutput;
      try {
        res = await client.send(
          new ConverseCommand({
            modelId,
            system: [
              { text: rule ? `${prompt.system}\n\n${rule}` : prompt.system },
            ],
            messages: [{ role: "user", content }],
            ...request,
            // 呼び出しの記録と、アプリのログを突き合わせるため（中身はアプリのログに出さない）
            requestMetadata: {
              requestId: ctx.requestId,
              promptVersion: prompt.id,
            },
          }),
          { abortSignal: ctx.signal },
        );
      } catch (e) {
        lastError = e;
        const name = (e as { name?: string }).name ?? "";
        if (RETRYABLE.has(name) && attempt < MAX_RETRIES) continue;
        throw e;
      }

      inputTokens += res.usage?.inputTokens ?? 0;
      outputTokens += res.usage?.outputTokens ?? 0;
      const blocks = res.output?.message?.content ?? [];
      const toolUse = blocks.find((c) => c.toolUse)?.toolUse;
      const parsed = schema.safeParse(
        toolUse
          ? toolUse.input
          : jsonIn(blocks.map((c) => c.text ?? "").join("")),
      );
      if (parsed.success) {
        return {
          value: parsed.data,
          usage: {
            model: modelId,
            inputTokens,
            outputTokens,
            retries: attempt,
          },
        };
      }
      ctx.onInvalid?.(
        `${role}:${res.stopReason ?? "?"}:${parsed.error.issues
          .map((i) => `${i.path.join(".") || "(全体)"}=${i.code}`)
          .join("+")}`,
      );
      lastError = new InvalidOutputError(
        res.stopReason === "max_tokens"
          ? `AI の出力が長すぎて、途中で切れました（${prompt.id}）`
          : `AI の出力がスキーマに合いません（${prompt.id}）`,
      );
    }
    throw lastError;
  }

  return {
    name: "bedrock",

    analyzeMistake(input, ctx) {
      return callTool(
        "analyze",
        analyzePrompt,
        {
          grade: input.grade,
          subjectHint: input.subjectHint,
          catalog: input.mistakeTypeCatalog,
        },
        MistakeAnalysis,
        ctx,
        input.image,
      );
    },

    classifyMistake(input, ctx) {
      const { mistakeTypeCatalog, ...rest } = input;
      return callTool(
        "classify",
        classifyPrompt,
        { ...rest, catalog: mistakeTypeCatalog },
        ClassifyResult,
        ctx,
      );
    },

    async *generateCounterProblems(input, ctx) {
      // 役割ごとに1問ずつ、同時に作る。できた問題から、すぐ返す（U45-PERF-1）
      const { roles, ...rest } = input;
      const calls = roles.map((role, i) =>
        callTool(
          "generate",
          generatePrompt,
          { ...rest, role },
          ProblemDrafts,
          ctx,
        )
          .then(({ value, usage }) => ({
            i,
            ok: true as const,
            value: { ...value.problems[0], role },
            usage,
          }))
          .catch((error: unknown) => ({ i, ok: false as const, error })),
      );
      let failures = 0;
      let lastError: unknown;
      const waiting = new Map(calls.map((call, i) => [i, call]));
      while (waiting.size > 0) {
        const r = await Promise.race(waiting.values());
        waiting.delete(r.i);
        if (r.ok) yield { value: r.value, usage: r.usage };
        else {
          failures++;
          lastError = r.error;
        }
      }
      // 全部だめなときだけ、エラーにする（一部だけなら、作り直しで補う）
      if (failures === calls.length && lastError) throw lastError;
    },

    solve(input, ctx) {
      return callTool("verify", solvePrompt, input, SolveResult, ctx);
    },

    gradeFreeText(input, ctx) {
      return callTool("grade", gradePrompt, input, GradeResult, ctx);
    },
  };
}
