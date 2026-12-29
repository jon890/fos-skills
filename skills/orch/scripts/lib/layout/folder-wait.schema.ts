// 자동 이동을 기다리기 시작한 때와 마지막 확인 시각은 유닉스 시각(ms)이다.
import { objectOr } from "../../core/json.ts"

export const STORED = {
  path: "store-gate/folder-wait.json",
  summary: "작업 폴더의 자동 이동을 처음 시도한 시각과 마지막 확인 시각, 새 worker 대기를 알렸는지 적는다.",
  cleanup: "옮기거나 보류하거나 자동 이동 대상에서 빠지면 지운다.",
}

export type FolderWait = { since: number; checked: number; notified: boolean }

export function parseFolderWait(value: unknown): FolderWait | null {
  const { since, checked, notified } = objectOr(value)
  if (typeof since !== "number" || !Number.isSafeInteger(since) || since <= 0 || typeof checked !== "number" || !Number.isSafeInteger(checked) || checked < since || typeof notified !== "boolean")
    return null
  return { since, checked, notified }
}
