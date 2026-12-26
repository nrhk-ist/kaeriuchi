import { z } from "zod";

/** 呼び出す先は東京だけ（U2-PRIV-4・BR-U2-2） */
export const ALLOWED_AI_REGION = "ap-northeast-1";

/**
 * リージョンをまたぐ推論のプロファイルは、日本の中（東京・大阪）だけで処理する "jp." だけを使う。
 * "apac." "global." などは、国外で処理されることがあるため使わない（BR-U2-2）。
 */
const OVERSEAS_PREFIX = /^(us|us-gov|eu|apac|global|au|ca)\./i;

/**
 * 答える前に考える量（Nova 2 だけ）。考えた分も出力のトークンとして費用がかかる。
 * "high" は出力の上限を付けられず、時間と費用が読めないため使わない。
 */
const Reasoning = z.preprocess(
  (v) => (v === "" ? undefined : v),
  z.enum(["off", "low", "medium"]).default("off"),
);
export type ReasoningEffort = z.infer<typeof Reasoning>;
const REASONING_MODEL = /(^|\.)amazon\.nova-2-/;

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v === "" ? undefined : v));

const Env = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  /** 本番の環境かどうか。ビルドの NODE_ENV とは別に、公開する環境で "production" にする */
  APP_ENV: z
    .enum(["local", "ci", "preview", "staging", "production"])
    .default("local"),
  APP_URL: z.url().default("http://localhost:3000"),
  AI_PROVIDER: z.enum(["mock", "bedrock", "anthropic"]).default("mock"),
  SYNC_STORE: z.enum(["memory", "postgres", "dynamo"]).default("memory"),
  /** dev：メールを送らず、リンクを画面とログに出す。native：自分たちのログイン（U8。メールは SES） */
  AUTH_PROVIDER: z.enum(["dev", "native"]).default("dev"),
  /** ログイン用のメールの送信元（AUTH_PROVIDER=native のとき。SES で確認したアドレス） */
  MAIL_FROM: optionalString,
  /** 運営者の名前と問い合わせのアドレス（同意の文・プライバシーポリシーに出す。リポジトリには書かない） */
  OPERATOR_NAME: optionalString,
  SUPPORT_EMAIL: optionalString,
  /** Postgres の接続先（SYNC_STORE=postgres のとき。パスワードは Secrets Manager から入れる） */
  DATABASE_URL: optionalString,
  /** Postgres のパスワード（DATABASE_URL に入れずに、Secrets Manager から別に入れる） */
  DATABASE_PASSWORD: optionalString,
  /** RDS の証明書の束（PEM）の場所。本番は TLS で相手を確かめる（U8-PRIV-3） */
  DATABASE_CA_FILE: optionalString,

  /* ---------- AWS・Bedrock（AI_PROVIDER=bedrock のとき） ---------- */
  /** 社用・個人用の切り替え（~/.aws/config のプロファイル名）。認証情報そのものは書かない */
  AWS_PROFILE: optionalString,
  AWS_REGION: z.string().default(ALLOWED_AI_REGION),
  BEDROCK_MODEL_ANALYZE: optionalString,
  BEDROCK_MODEL_GENERATE: optionalString,
  BEDROCK_MODEL_VERIFY: optionalString,
  BEDROCK_MODEL_GRADE: optionalString,
  BEDROCK_REASONING_ANALYZE: Reasoning,
  BEDROCK_REASONING_GENERATE: Reasoning,
  BEDROCK_REASONING_VERIFY: Reasoning,
  BEDROCK_REASONING_GRADE: Reasoning,
  /** 呼び出しの記録の保存期間の上限（日）。これより長ければ警告する */
  BEDROCK_LOG_RETENTION_MAX_DAYS: z.coerce
    .number()
    .int()
    .positive()
    .default(30),
});

export type Config = z.infer<typeof Env>;

export interface BedrockModels {
  analyze: string;
  generate: string;
  verify: string;
  grade: string;
}

/**
 * 設定を読み、中身をチェックする（U1-PORT-3）。
 * 本番の環境で開発用の設定のままなら、エラーにする（nfr-design.md §5）。
 */
export function parseConfig(env: Record<string, string | undefined>): Config {
  const config = Env.parse(env);
  if (config.APP_ENV === "production") {
    const devOnly: string[] = [];
    if (config.AI_PROVIDER === "mock") devOnly.push("AI_PROVIDER=mock");
    if (config.SYNC_STORE === "memory") devOnly.push("SYNC_STORE=memory");
    if (config.AUTH_PROVIDER === "dev") devOnly.push("AUTH_PROVIDER=dev");
    if (devOnly.length > 0) {
      throw new Error(
        `本番の環境で開発用の設定が使われています: ${devOnly.join(", ")}`,
      );
    }
  }
  if (
    config.APP_ENV === "production" &&
    (!config.OPERATOR_NAME || !config.SUPPORT_EMAIL)
  )
    throw new Error(
      "本番の環境では OPERATOR_NAME と SUPPORT_EMAIL が要ります（同意の文に出す）",
    );
  if (config.SYNC_STORE === "postgres" && !config.DATABASE_URL)
    throw new Error("SYNC_STORE=postgres のときは DATABASE_URL が要ります");
  if (
    config.APP_ENV === "production" &&
    config.SYNC_STORE === "postgres" &&
    !config.DATABASE_CA_FILE
  )
    throw new Error(
      "本番の環境では DATABASE_CA_FILE が要ります（データベースとは TLS で、相手を確かめてつなぐ）",
    );
  if (config.AUTH_PROVIDER === "native" && !config.MAIL_FROM)
    throw new Error("AUTH_PROVIDER=native のときは MAIL_FROM が要ります");
  if (config.AI_PROVIDER === "bedrock") {
    bedrockModels(config);
    bedrockReasoning(config);
  }
  return config;
}

/** Bedrock の設定を確かめて、役割ごとのモデル ID を返す */
export function bedrockModels(config: Config): BedrockModels {
  if (config.AWS_REGION !== ALLOWED_AI_REGION) {
    throw new Error(
      `AI の呼び出しは東京リージョン（${ALLOWED_AI_REGION}）だけで行います: AWS_REGION=${config.AWS_REGION}`,
    );
  }
  const models = {
    analyze: config.BEDROCK_MODEL_ANALYZE,
    generate: config.BEDROCK_MODEL_GENERATE,
    verify: config.BEDROCK_MODEL_VERIFY,
    grade: config.BEDROCK_MODEL_GRADE,
  };
  const missing = Object.entries(models)
    .filter(([, id]) => !id)
    .map(([role]) => `BEDROCK_MODEL_${role.toUpperCase()}`);
  if (missing.length > 0) {
    throw new Error(`Bedrock のモデル ID が足りません: ${missing.join(", ")}`);
  }
  const overseas = Object.values(models).filter((id) =>
    OVERSEAS_PREFIX.test(id ?? ""),
  );
  if (overseas.length > 0) {
    throw new Error(
      `国外で処理されることがあるモデル ID は使いません（リージョンをまたぐものは "jp." だけ）: ${overseas.join(", ")}`,
    );
  }
  return models as BedrockModels;
}

/** 役割ごとの、答える前に考える量。対応していないモデルに付けていれば止める */
export function bedrockReasoning(
  config: Config,
): Record<keyof BedrockModels, ReasoningEffort> {
  const models = bedrockModels(config);
  const reasoning = {
    analyze: config.BEDROCK_REASONING_ANALYZE,
    generate: config.BEDROCK_REASONING_GENERATE,
    verify: config.BEDROCK_REASONING_VERIFY,
    grade: config.BEDROCK_REASONING_GRADE,
  };
  for (const role of Object.keys(reasoning) as (keyof BedrockModels)[]) {
    if (reasoning[role] !== "off" && !REASONING_MODEL.test(models[role]))
      throw new Error(
        `BEDROCK_REASONING_${role.toUpperCase()} は Nova 2 のモデルだけで使えます: ${models[role]}`,
      );
  }
  return reasoning;
}

let cached: Config | undefined;

export function getConfig(): Config {
  cached ??= parseConfig(process.env);
  return cached;
}

/** テスト用 */
export function resetConfigForTesting() {
  cached = undefined;
}

/** 同意の文に出す運営者（開発では仮の値） */
export function operatorOf(config: Config) {
  return {
    name: config.OPERATOR_NAME ?? "（開発用の運営者）",
    supportEmail: config.SUPPORT_EMAIL ?? "support@example.invalid",
  };
}
