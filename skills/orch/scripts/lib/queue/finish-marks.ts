// 머지 뒤 마무리(finish-pr.ts)가 그 PR 에 돈 적이 있는지 남기는 표시다. 사용처: finish-pr.ts(남긴다), cleanup-sweep.ts(본다).
//
// 코디네이터가 급할 때 `gh pr merge` 로 바로 머지하면 마무리(배포 확인, 업무 완료, 보드 done)가 빠진다. 상주 루프의 정리는 워크트리만 치워
// 빠진 줄 아무도 모른다(2026-11-02 PR 다섯 개). 머지 큐의 로그(finish-<PR>.out)는 끝나면 휴지통으로 옮겨져 근거로 쓸 수 없어 따로 남긴다.
//
// 위치: <orch 루트>/state/finish-started/<PR 번호>. 내용은 남긴 시각(ISO 8601 UTC) 한 줄이다. 오래된 표시는 cleanup/steps/state.ts 에서 휴지통으로 옮긴다.
//
// 머지가 확인된 시각은 <orch 루트>/state/merged-at/<PR 번호> 에 같은 꼴로 한 번만 남긴다. finish-pr.ts 가 머지를 확인한 직후 만들고, 이미 있으면 다시 쓰지 않는다.
// 세션 마무리의 오늘 끝낸 일이 이 시각으로 고른다. 확인 전 로그의 수정 시각은 쓰지 않는다. 오래된 파일은 cleanup/steps/state.ts 가 수정 시각으로 휴지통에 옮긴다.

import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ensure, pathOf } from "../paths.ts"

const DIR = "finish-started"
const MERGED_DIR = "merged-at"

function valid(pr: string | number): boolean {
  return /^\d+$/.test(String(pr))
}

// 실패하면 던진다
export function markFinishStarted(repo: string, pr: string | number): void {
  if (!valid(pr)) throw new Error(`PR 번호가 아니다: ${pr}`)
  const dir = join(ensure("state", repo), DIR)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, String(pr)), `${new Date().toISOString().replace(/\.\d{3}Z$/, "Z")}\n`)
}

export function finishStarted(repo: string, pr: string | number): boolean {
  return valid(pr) && existsSync(join(pathOf("state", repo), DIR, String(pr)))
}

// 머지가 확인된 시각을 한 번만 남긴다. 이미 있으면 다시 쓰지 않는다. 실패하면 던진다
export function markMergedAt(repo: string, pr: string | number, at = new Date()): void {
  if (!valid(pr)) throw new Error(`PR 번호가 아니다: ${pr}`)
  const dir = join(ensure("state", repo), MERGED_DIR)
  mkdirSync(dir, { recursive: true })
  try {
    writeFileSync(join(dir, String(pr)), `${at.toISOString().replace(/\.\d{3}Z$/, "Z")}\n`, { flag: "wx" })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return
    throw error
  }
}
