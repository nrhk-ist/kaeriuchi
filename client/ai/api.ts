import type { AnalyzeResponse } from "@/shared/capture";
import type { Grade } from "@/shared/constants";
import type {
  ClassifyResult,
  GenerateLine,
  ProblemDraft,
  Subject,
  VerifiedProblem,
} from "@/shared/problem";
import { readActiveChild } from "../store/active-child";
import { getDB } from "../store/db";
import { syncNow } from "../sync/status";

/**
 * AI の API を呼ぶ（画面から）。
 * 1日の回数は子どもごとに数えるので、いま使っている子どもの ID を付ける（U8 §6）。
 * サーバーはその子がログインした保護者の子どもかを確かめるので、まだ送っていない子どもなら、先に同期する。
 */

async function childHeader(): Promise<Record<string, string>> {
  const childId = readActiveChild();
  if (!childId) return {};
  const unsent = await getDB()
    .outbox.where("entity")
    .equals("child")
    .filter((i) => i.id === childId)
    .count();
  if (unsent > 0) await syncNow().catch(() => {});
  return { "x-child-id": childId };
}

export class ApiError extends Error {
  constructor(
    readonly code: string,
    /** 子どもに見せてよい文（サーバーが決めたもの） */
    readonly childMessage: string,
  ) {
    super(code);
    this.name = "ApiError";
  }
}

const OFFLINE = new ApiError(
  "offline",
  "インターネットに つながっていないよ。つながってから ためしてね",
);

async function post(
  path: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<Response> {
  return send(
    path,
    { "content-type": "application/json" },
    JSON.stringify(body),
    signal,
  );
}

async function send(
  path: string,
  headers: Record<string, string>,
  body: BodyInit,
  signal?: AbortSignal,
): Promise<Response> {
  if (typeof navigator !== "undefined" && !navigator.onLine) throw OFFLINE;
  let res: Response;
  try {
    res = await fetch(path, {
      method: "POST",
      headers: { ...headers, ...(await childHeader()) },
      body,
      signal,
    });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    throw OFFLINE;
  }
  if (!res.ok) {
    const json = await res.json().catch(() => null);
    throw new ApiError(
      json?.error?.code ?? "error",
      json?.error?.message ?? "うまく いかなかったよ。もう一回 ためしてね",
    );
  }
  return res;
}

export interface ClassifyResponse {
  result: ClassifyResult;
  meta: { provider: string; model: string; promptVersion: string };
}

export async function classify(input: {
  subject: Subject;
  grade: Grade;
  question: string;
  childAnswer: string;
  correctAnswer: string;
}): Promise<ClassifyResponse> {
  return (await post("/api/ai/classify", input)).json();
}

export interface GenerateDone {
  verified: number;
  timedOut: boolean;
}

/**
 * 問題を作ってもらい、検証に通った問題を1問ずつ受け取る（NDJSON）。
 * 途中で通信が切れたら、そこまでに届いた数で終える。
 */
export async function generate(
  input: {
    analysis: unknown;
    grade: Grade;
    mode: "first" | "revisit";
    avoid: string[];
  },
  onProblem: (p: VerifiedProblem) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<GenerateDone> {
  const res = await post("/api/ai/generate", input, signal);
  const reader = res.body?.getReader();
  if (!reader) throw new ApiError("error", "うまく いかなかったよ");
  const decoder = new TextDecoder();
  let buffer = "";
  let received = 0;
  const handle = async (raw: string): Promise<GenerateDone | undefined> => {
    if (!raw.trim()) return;
    const line = JSON.parse(raw) as GenerateLine;
    if ("problem" in line) {
      received++;
      await onProblem(line.problem);
    } else if ("done" in line) {
      return { verified: line.meta.verified, timedOut: line.meta.timedOut };
    } else if ("error" in line && received === 0) {
      throw new ApiError(line.error.code, "うまく つくれなかったよ");
    }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const result = await handle(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        if (result) return result;
        nl = buffer.indexOf("\n");
      }
    }
    const result = await handle(buffer);
    if (result) return result;
  } catch (e) {
    if (e instanceof ApiError || (e as Error).name === "AbortError") throw e;
  }
  // 最後の行が届かなかった（通信が切れた）
  return { verified: received, timedOut: false };
}

/** 短い文の答えを AI で採点する（一覧で判断できないときだけ・BR-45-7） */
export async function gradeFreeText(input: {
  problem: ProblemDraft;
  answer: string;
  grade: Grade;
}): Promise<boolean> {
  const json = await (await post("/api/ai/grade", input)).json();
  return json.result.correct === true;
}

/**
 * 切り抜いた画像を読み取ってもらう（U3）。送るのは枠の中の画像だけ（U3-PRIV-2）。
 * 教科を選んでいれば一緒に送る（選ばなければ AI が推定する）。
 */
export async function analyzeImage(
  input: { image: Blob; grade: Grade; subject?: Subject },
  signal?: AbortSignal,
): Promise<AnalyzeResponse> {
  const form = new FormData();
  form.append("image", input.image, "crop.jpg");
  form.append("grade", input.grade);
  if (input.subject) form.append("subject", input.subject);
  return (await send("/api/ai/analyze", {}, form, signal)).json();
}
