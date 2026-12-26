import { getDB, type KaeriuchiDB } from "@/client/store/db";

/**
 * 同期の状態と、同期の呼び出し口（U8 §4）。
 * 同期の本体（engine.ts）は画面の表示には要らないので、同期するときに読み込む（U1-PERF-2）。
 */

export const STATUS = "sync-status";
export const SIGNED_OUT = "signed-out";

export interface SyncStatus {
  /** 最後に同期できた日（時刻は残さない・NFR-P11） */
  lastSyncedDay?: string;
  /** 続けて失敗した回数 */
  failures: number;
}

export type SyncOutcome =
  "ok" | "offline" | "not-linked" | "signed-out" | "failed";

export async function meta<T>(
  db: KaeriuchiDB,
  key: string,
): Promise<T | undefined> {
  return (await db.meta.get(key))?.value as T | undefined;
}

export async function getSyncStatus(): Promise<
  SyncStatus & { pending: number; signedOut: boolean }
> {
  const db = getDB();
  const status = (await meta<SyncStatus>(db, STATUS)) ?? { failures: 0 };
  return {
    ...status,
    pending: await db.outbox.count(),
    signedOut: await isSignedOut(),
  };
}

export async function isSignedOut(): Promise<boolean> {
  return (await meta<boolean>(getDB(), SIGNED_OUT)) === true;
}

/** いま同期する。本体を読み込めなかったとき（通信が切れたなど）は、失敗として扱う */
export async function syncNow(): Promise<SyncOutcome> {
  if (typeof navigator !== "undefined" && navigator.onLine === false)
    return "offline";
  try {
    const engine = await import("./engine");
    return await engine.syncNow();
  } catch {
    return "failed";
  }
}

/** 失敗が続いたときの、次にやり直すまでの時間（5秒から倍にして、最大 5分） */
export function retryDelay(failures: number): number {
  return Math.min(5 * 60_000, 5_000 * 2 ** Math.max(0, failures - 1));
}
