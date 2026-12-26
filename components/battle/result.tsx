"use client";

import { useEffect, useState } from "react";
import { mistakeType } from "@/client/ai/catalog";
import { battleHref, nextInSheetRun } from "@/client/battle/sheet-run";
import { useWords } from "@/client/battle/words";
import { addReport } from "@/client/store/battle-repo";
import {
  type BattleOutcome,
  battleOutcome,
  gameSummary,
} from "@/client/store/game-repo";
import { RubyText } from "@/components/ruby-text";
import { LinkButton, Page } from "@/components/ui";
import { isMastered } from "@/domain/game/review";
import type { XpPart } from "@/domain/game/xp";
import type { Battle, Mistake } from "@/shared/battle";
import type { ChildProfile } from "@/shared/schemas";
import { Monster } from "./monster";
import { ReportPanel } from "./report-panel";

/**
 * S-23 結果（撃破・あと一歩）。解説をもう一度見られる。解説の画面からも報告できる。
 * バトルが終わるまで要らないので、最初の読み込みから外し、バトルの間に読み込む（app/battle/page.tsx・U1-PERF-2）
 */
export function Result({
  battle,
  mistake,
  child,
  sheetId,
}: {
  battle: Battle;
  mistake: Mistake;
  child: ChildProfile;
  sheetId?: string;
}) {
  const w = useWords();
  const won = battle.state.result === "defeated";
  const t = mistakeType(mistake.mistakeTypeId);
  const [outcome, setOutcome] = useState<BattleOutcome | null>(null);
  const [nextId, setNextId] = useState<string | null>(null);
  useEffect(() => {
    battleOutcome(child.id, battle.id).then((o) => setOutcome(o ?? null));
    if (!sheetId) return;
    gameSummary(child.id).then((g) => {
      const sheet = g.sheets.find((x) => x.sheet.id === sheetId);
      const candidates = (sheet?.mistakes ?? [])
        .filter((v) => !isMastered(v.state))
        .map((v) => v.mistake.id);
      setNextId(nextInSheetRun(sheetId, candidates) ?? null);
    });
  }, [child.id, battle.id, sheetId]);
  return (
    <Page
      title={won ? w.defeated : w.almost}
      footer={
        <>
          {sheetId && nextId ? (
            <LinkButton href={battleHref(nextId, sheetId)}>{w.next}</LinkButton>
          ) : null}
          {sheetId ? (
            <LinkButton href={`/sheets/detail#${sheetId}`} variant="secondary">
              テストに もどる
            </LinkButton>
          ) : null}
          <LinkButton href="/home" variant={sheetId ? "secondary" : "primary"}>
            ホームに もどる
          </LinkButton>
        </>
      }
    >
      <div className="flex flex-col items-center gap-2">
        <Monster typeId={mistake.mistakeTypeId} size={120} motion="none" />
        <output className="text-center text-lg font-bold">
          {won
            ? `${t.monster}を かえりうちに した！`
            : `${t.monster}は にげた… あした また でてくるよ`}
        </output>
      </div>
      {outcome ? <Rewards outcome={outcome} /> : null}
      <section className="card flex flex-col gap-1 p-4">
        <h2 className="font-bold">さいしょの まちがい</h2>
        <p>{mistake.question}</p>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3">
          <dt className="font-bold">きみの こたえ</dt>
          <dd>{mistake.childAnswer}</dd>
          <dt className="font-bold">せいかい</dt>
          <dd>{mistake.correctAnswer}</dd>
        </dl>
        <p className="text-sm">{mistake.explanation}</p>
      </section>
      <section className="flex flex-col gap-2">
        <h2 className="font-bold">かいせつを みる</h2>
        {battle.problems.map((p, i) => (
          <details key={p.prompt} className="card p-3">
            <summary className="tap cursor-pointer">
              {i + 1}もんめ{" "}
              {battle.state.problems[i].outcome === "cleared" ? "⭕" : "△"}
            </summary>
            <p className="mt-2 whitespace-pre-wrap">
              <RubyText text={p.prompt} ruby={p.ruby} />
            </p>
            <p className="font-bold">こたえ：{p.answer}</p>
            {battle.lastAnswers[i] ? (
              <p>きみの こたえ：{battle.lastAnswers[i]}</p>
            ) : null}
            <p>
              <RubyText text={p.explanation} ruby={p.ruby} />
            </p>
            <ReportPanel
              onSend={async (reason, freeText) => {
                const { verification, ...problem } = p;
                await addReport({
                  reason,
                  freeText,
                  problem,
                  childAnswer: battle.lastAnswers[i],
                  mistake: {
                    subject: mistake.subject,
                    grade: mistake.grade,
                    question: mistake.question,
                    childAnswer: mistake.childAnswer,
                    correctAnswer: mistake.correctAnswer,
                    mistakeTypeId: mistake.mistakeTypeId,
                  },
                  rescued: false,
                  ...verification,
                });
                return "おしえてくれて ありがとう。しらべておくね";
              }}
            />
          </details>
        ))}
      </section>
    </Page>
  );
}

const XP_LABELS: Record<XpPart["kind"], string> = {
  firstDefeat: "げきは",
  revisitDefeat: "さいらいを げきは",
  mastered: "かんぜん げきは！",
  noHintBonus: "ヒントなしで ぜんもん せいかい",
  hints: "ヒント",
  almost: "さいごまで がんばった",
  practice: "れんしゅう",
};

const DEX_LABELS = { seen: "", bronze: "どう", silver: "ぎん", gold: "きん" };

/** もらった XP・レベルアップ・図鑑・連続記録（BR-6-3〜6-5） */
function Rewards({ outcome }: { outcome: BattleOutcome }) {
  const w = useWords();
  const levelUp = outcome.levelAfter.level > outcome.levelBefore.level;
  const dexUp =
    outcome.dexAfter !== outcome.dexBefore && outcome.dexAfter !== "seen";
  return (
    <section className="card flex flex-col gap-2 p-4" aria-labelledby="rewards">
      <h2 id="rewards" className="font-bold">
        もらった XP：{outcome.xpGained}
      </h2>
      <ul className="text-sm">
        {outcome.xpParts.map((p) => (
          <li key={p.kind}>
            {XP_LABELS[p.kind]} {p.xp > 0 ? `+${p.xp}` : p.xp}
          </li>
        ))}
      </ul>
      {levelUp ? (
        <p className="text-lg font-bold text-primary">
          🎉 {w.level} {outcome.levelAfter.level} に あがった！
        </p>
      ) : null}
      {dexUp ? (
        <p className="font-bold">
          📖 {w.dex}の カードが「{DEX_LABELS[outcome.dexAfter]}」に なった！
        </p>
      ) : null}
      <p className="text-sm">
        🔥 {w.streak} {outcome.streak.current}にち
        {outcome.streak.current > 0 &&
        outcome.streak.current === outcome.streak.best
          ? "（いちばん ながい きろく！）"
          : ""}
      </p>
    </section>
  );
}
