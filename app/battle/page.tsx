"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, generate, gradeFreeText } from "@/client/ai/api";
import { mistakeType } from "@/client/ai/catalog";
import { flushRegrades } from "@/client/ai/regrade";
import { markSheetRun, parseBattleHash } from "@/client/battle/sheet-run";
import { useHashId } from "@/client/pwa/hash-id";
import {
  abandonBattle,
  activeBattle,
  addRegrade,
  addReport,
  appendProblem,
  createBattle,
  finishBattle,
  finishedBattles,
  getMistake,
  saveBattle,
} from "@/client/store/battle-repo";
import { currentDay } from "@/client/store/clock";
import { toRecord } from "@/client/store/records";
import { AnswerInput } from "@/components/battle/answer-input";
import { HpBar } from "@/components/battle/hp-bar";
import { Monster } from "@/components/battle/monster";
import { ReportPanel } from "@/components/battle/report-panel";
import { ChildGate } from "@/components/child-gate";
import { ReadAloud } from "@/components/read-aloud";
import { RubyText } from "@/components/ruby-text";
import { Button, LinkButton, Loading, Page } from "@/components/ui";
import { type ChildAnswer, gradeLocally } from "@/domain/battle/grading";
import {
  answer,
  type BattleState,
  canRescue,
  hp,
  maxHp,
  next,
  rescue,
  showHint,
} from "@/domain/battle/state";
import { nextMode, reviewState } from "@/domain/game/review";
import type { BattleMode } from "@/domain/game/types";
import type { Battle, Mistake, ReportReason } from "@/shared/battle";
import { MIN_BATTLE_PROBLEMS } from "@/shared/problem";
import type { ChildProfile } from "@/shared/schemas";

type ResultView = typeof import("@/components/battle/result").Result;

type Load =
  | { kind: "loading" }
  | { kind: "generating" }
  | { kind: "failed"; message: string }
  | { kind: "ready" };

const FAILED = "うまく つくれなかったよ。あとで もう一回 ためしてね";

function BattleBody({
  child,
  mistake,
  mode,
  sheetId,
}: {
  child: ChildProfile;
  mistake: Mistake;
  /** 新しく始めるときのバトルの種類（続きから再開するときは、保存した種類を使う） */
  mode: BattleMode;
  sheetId?: string;
}) {
  const [battle, setBattleState] = useState<Battle | null>(null);
  const battleRef = useRef<Battle | null>(null);
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [streamDone, setStreamDone] = useState(false);
  /** 通信が切れていて「おなじ？」と聞いている答え */
  const [askSame, setAskSame] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [announce, setAnnounce] = useState("");
  const started = useRef(false);
  const finished = useRef(false);
  /** 結果の画面。最初の読み込みを軽くするため、バトルの間に読み込んでおく。読み込めなければ null */
  const [Result, setResult] = useState<ResultView | null>();
  useEffect(() => {
    import("@/components/battle/result")
      .then((m) => setResult(() => m.Result))
      .catch(() => setResult(null));
  }, []);

  const setBattle = useCallback((b: Battle) => {
    battleRef.current = b;
    setBattleState(b);
  }, []);

  /** 問題を作る（または、続きから再開する） */
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const ctrl = new AbortController();
    (async () => {
      flushRegrades();
      const existing = await activeBattle(mistake.id);
      if (existing && existing.problems.length >= MIN_BATTLE_PROBLEMS) {
        setBattle(existing);
        setStreamDone(true);
        setLoad({ kind: "ready" });
        return;
      }
      // 作っている途中でアプリを閉じたなど、問題がそろっていないものは作り直す
      if (existing) await abandonBattle(existing.id);
      setLoad({ kind: "generating" });
      // 1問ずつ順番に保存する（届く順と保存の順がずれないように）
      let chain = Promise.resolve();
      const onProblem = (p: Parameters<typeof appendProblem>[1]) => {
        chain = chain.then(async () => {
          const cur = battleRef.current;
          const b = cur
            ? await appendProblem(cur, p)
            : await createBattle(mistake, [p], mode);
          setBattle(b);
          setLoad({ kind: "ready" });
        });
        return chain;
      };
      try {
        await generate(
          {
            analysis: {
              subject: mistake.subject,
              unit: mistake.unit,
              question: mistake.question,
              childAnswer: mistake.childAnswer,
              correctAnswer: mistake.correctAnswer,
              mistakeTypeId: mistake.mistakeTypeId,
              explanation: mistake.explanation,
              confidence: { question: 1, childAnswer: 1, correctAnswer: 1 },
              piiDetected: false,
              gradingMarksFound: false,
            },
            grade: child.grade,
            // 再来とれんしゅうは、前とは違う問題を2問（BR-45-3）
            mode: mode === "first" ? "first" : "revisit",
            avoid: mistake.usedPrompts,
          },
          onProblem,
          ctrl.signal,
        );
        await chain;
      } catch (e) {
        if ((e as Error).name === "AbortError") return;
        await chain;
        if (!battleRef.current) {
          setLoad({
            kind: "failed",
            message: e instanceof ApiError ? e.childMessage : FAILED,
          });
          return;
        }
      }
      const b = battleRef.current;
      if (!b || b.problems.length < MIN_BATTLE_PROBLEMS) {
        // 2問そろわなければ戦わない。ミスモンは残す（BR-45-2）
        if (b) await abandonBattle(b.id);
        battleRef.current = null;
        setBattleState(null);
        setLoad({ kind: "failed", message: FAILED });
        return;
      }
      setStreamDone(true);
    })();
    return () => ctrl.abort();
  }, [mistake, child.grade, setBattle, mode]);

  const update = useCallback(
    async (state: BattleState, lastAnswer?: string) => {
      const b = battleRef.current;
      if (!b) return;
      const lastAnswers = [...b.lastAnswers];
      if (lastAnswer !== undefined) lastAnswers[b.state.index] = lastAnswer;
      let saved = await saveBattle({ ...b, state, lastAnswers });
      if (state.phase === "finished" && !finished.current) {
        finished.current = true;
        saved = await finishBattle(saved);
        if (sheetId) markSheetRun(sheetId, saved.mistakeId);
      }
      setBattle(saved);
    },
    [setBattle, sheetId],
  );

  if (load.kind === "loading") return <Loading />;
  if (load.kind === "failed") {
    return (
      <Page title="ざんねん…">
        <p role="alert">{load.message}</p>
        <LinkButton href="/home">ホームに もどる</LinkButton>
      </Page>
    );
  }
  if (load.kind === "generating" || !battle) {
    return (
      <Page title="ミスモンが かまえている…">
        <div className="flex flex-col items-center gap-3" aria-busy="true">
          <Monster typeId={mistake.mistakeTypeId} />
          <output>かえりうち もんだいを つくっているよ…</output>
        </div>
      </Page>
    );
  }

  const s = battle.state;
  const t = mistakeType(mistake.mistakeTypeId);

  if (s.phase === "finished") {
    if (Result === undefined) return <Loading />;
    // 記録は保存してある。通信が切れていて結果の画面を読み込めなかったとき
    if (Result === null)
      return (
        <Page title="バトルが おわったよ">
          <p>けっかは きろくしたよ。</p>
          <LinkButton href="/home">ホームに もどる</LinkButton>
        </Page>
      );
    return (
      <Result
        battle={battle}
        mistake={mistake}
        child={child}
        sheetId={sheetId}
      />
    );
  }

  const p = battle.problems[s.index];
  const progress = s.problems[s.index];
  const isLast = s.index + 1 >= battle.problems.length;
  const waitingNext = isLast && !streamDone;

  const apply = async (correct: boolean, text: string, selfJudged = false) => {
    const nextState = answer(s, correct, { selfJudged });
    await update(nextState, text);
    const q = nextState.problems[s.index];
    setAnnounce(
      correct
        ? `せいかい！ ダメージ ${q.damage}。のこり HP ${hp(nextState)}`
        : nextState.phase === "revealed"
          ? `こたえは ${p.answer} だよ`
          : "おしい！ ヒントを みてね",
    );
  };

  const onAnswer = async (ans: ChildAnswer, text: string) => {
    setBusy(true);
    try {
      const verdict = gradeLocally(p, ans);
      if (verdict !== "unsure") return await apply(verdict === "correct", text);
      // 一覧にはないが似ている：通信できれば AI、できなければ「おなじ？」（U45-OFF-2）
      if (navigator.onLine) {
        try {
          const correct = await gradeFreeText({
            problem: p,
            answer: text,
            grade: child.grade,
          });
          return await apply(correct, text);
        } catch {
          // 下の「おなじ？」に進む
        }
      }
      setAskSame(text);
    } finally {
      setBusy(false);
    }
  };

  const onSame = async (same: boolean) => {
    const text = askSame ?? "";
    setAskSame(null);
    const { verification: _v, ...problem } = p;
    await addRegrade({
      problem,
      answer: text,
      grade: child.grade,
      childSaidSame: same,
    });
    await apply(same, text, same);
  };

  const onReport = async (reason: ReportReason, freeText?: string) => {
    const rescuing = reason === "marked-wrong" && canRescue(s);
    const { verification, ...problem } = p;
    await addReport({
      reason,
      freeText,
      problem,
      childAnswer: battle.lastAnswers[s.index],
      mistake: {
        subject: mistake.subject,
        grade: mistake.grade,
        question: mistake.question,
        childAnswer: mistake.childAnswer,
        correctAnswer: mistake.correctAnswer,
        mistakeTypeId: mistake.mistakeTypeId,
      },
      rescued: rescuing,
      ...verification,
    });
    if (rescuing) {
      const nextState = rescue(s);
      await update(nextState);
      setAnnounce(
        `せいかいに したよ。ダメージ 100。のこり HP ${hp(nextState)}`,
      );
      return "せいかいに したよ！ おしえてくれて ありがとう。しらべておくね";
    }
    if (reason === "marked-wrong" && s.rescueUsed) {
      return "おしえてくれて ありがとう。しらべておくね（せいかいに できるのは、1かいの バトルで 1もん までだよ）";
    }
    return "おしえてくれて ありがとう。しらべておくね";
  };

  return (
    <Page
      title={
        child.displayMode === "junior"
          ? t.label
          : `${t.monster}と たたかう${battle.mode === "practice" ? "（れんしゅう）" : battle.mode === "revisit" ? "（さいらい）" : ""}`
      }
      footer={
        <LinkButton href="/home" variant="secondary">
          やめる（つづきから できるよ）
        </LinkButton>
      }
    >
      <div className="flex flex-col items-center gap-2">
        <Monster
          key={`${s.index}-${s.phase}`}
          typeId={mistake.mistakeTypeId}
          size={120}
          motion={s.phase === "hit" ? "hit" : "idle"}
        />
        <HpBar hp={hp(s)} max={maxHp(s)} />
      </div>
      <p className="sr-only" aria-live="polite">
        {announce}
      </p>
      <section
        className="card flex flex-col gap-3 p-4"
        aria-labelledby="q-title"
      >
        <h2 id="q-title" className="text-sm font-bold text-muted">
          {s.index + 1}もんめ
          {streamDone ? ` / ${battle.problems.length}もん` : ""}
        </h2>
        <p className="whitespace-pre-wrap text-2xl">
          <RubyText text={p.prompt} ruby={p.ruby} />
        </p>
        <ReadAloud text={p.prompt} />

        {p.hints.slice(0, progress.hints).map((h, i) => (
          <p key={h} className="rounded-[var(--radius)] bg-bg p-2">
            💡 ヒント{i + 1}：<RubyText text={h} ruby={p.ruby} />
          </p>
        ))}

        {s.phase === "asking" && askSame === null ? (
          <>
            {s.lastWrong ? (
              <p role="alert" className="font-bold text-danger">
                おしい！ もう一回 やってみよう
              </p>
            ) : null}
            <AnswerInput problem={p} disabled={busy} onSubmit={onAnswer} />
            {progress.hints < Math.min(2, p.hints.length) ? (
              <Button
                variant="secondary"
                className="self-start"
                onClick={() => update(showHint(s))}
              >
                ヒントを みる
              </Button>
            ) : null}
          </>
        ) : null}

        {askSame !== null ? (
          <div className="flex flex-col gap-2">
            <p>
              いまは インターネットに つながっていないよ。せいかいは「{p.answer}
              」。きみの こたえ「{askSame}」と おなじ？
            </p>
            <div className="flex gap-2">
              <Button onClick={() => onSame(true)}>おなじ</Button>
              <Button variant="secondary" onClick={() => onSame(false)}>
                ちがう
              </Button>
            </div>
          </div>
        ) : null}

        {s.phase === "hit" ? (
          <div className="flex flex-col gap-2">
            <p className="text-2xl font-bold text-primary">
              {progress.rescued ? "せいかいに したよ！" : "せいかい！"} ダメージ{" "}
              {progress.damage}！
            </p>
            <Button disabled={waitingNext} onClick={() => update(next(s))}>
              {waitingNext
                ? "つぎの もんだいを まっているよ…"
                : isLast
                  ? "けっかを みる"
                  : "つぎへ"}
            </Button>
          </div>
        ) : null}

        {s.phase === "revealed" ? (
          <div className="flex flex-col gap-2">
            <p className="font-bold">こたえは「{p.answer}」だよ</p>
            <p>
              <RubyText text={p.explanation} ruby={p.ruby} />
            </p>
            <Button disabled={waitingNext} onClick={() => update(next(s))}>
              {waitingNext
                ? "つぎの もんだいを まっているよ…"
                : isLast
                  ? "けっかを みる"
                  : "つぎへ"}
            </Button>
          </div>
        ) : null}
      </section>
      <ReportPanel
        key={`${s.index}-${s.phase}-${progress.wrong}`}
        onSend={onReport}
      />
    </Page>
  );
}

function BattleLoader({ child, hash }: { child: ChildProfile; hash: string }) {
  const { mistakeId: id, sheetId } = parseBattleHash(hash);
  const [mistake, setMistake] = useState<Mistake | null>();
  const [mode, setMode] = useState<BattleMode>("first");
  useEffect(() => {
    (async () => {
      const m = await getMistake(id);
      if (!m || m.childId !== child.id) return setMistake(null);
      // 記録から、再来の日が来ているかを決める（BR-6-2）
      const records = (await finishedBattles(m.id)).flatMap((b) => {
        const r = toRecord(b);
        return r ? [r] : [];
      });
      const { today } = await currentDay();
      setMode(nextMode(reviewState(records), today));
      setMistake(m);
    })();
  }, [id, child.id]);
  if (mistake === undefined) return <Loading />;
  if (mistake === null)
    return (
      <Page title="ミスモンが みつからないよ">
        <LinkButton href="/home">ホームに もどる</LinkButton>
      </Page>
    );
  return (
    <BattleBody child={child} mistake={mistake} mode={mode} sheetId={sheetId} />
  );
}

/** S-22 バトル（U5）。再来・れんしゅう・テストのまとめての復習（U6） */
export default function BattlePage() {
  const id = useHashId();
  return (
    <ChildGate>
      {(child) =>
        id === undefined ? (
          <Loading />
        ) : id ? (
          <BattleLoader child={child} hash={id} />
        ) : (
          <Page title="ミスモンが みつからないよ">
            <LinkButton href="/home">ホームに もどる</LinkButton>
          </Page>
        )
      }
    </ChildGate>
  );
}
