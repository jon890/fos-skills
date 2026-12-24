// 머지 뒤 마무리(finish-pr.ts)가 그 PR 에 돈 적이 있는지 남기는 표시다. 사용처: finish-pr.ts(남긴다), cleanup-sweep.ts(본다).
//
// 코디네이터가 급할 때 `gh pr merge` 로 바로 머지하면 마무리(배포 확인, 업무 완료, 보드 done)가 빠진다. 상주 루프의 정리는 워크트리만 치워
// 빠진 줄 아무도 모른다(2026-11-02 PR 다섯 개). 머지 큐의 로그(finish-<PR>.out)는 끝나면 휴지통으로 옮겨져 근거로 쓸 수 없어 따로 남긴다.
//
// 위치와 내용은 finish-started.schema.ts 가 정의한다. 오래된 표시는 cleanup/steps/state.ts 에서 휴지통으로 옮긴다.
//
// 머지가 확인된 시각도 한 번만 남긴다(merged-at.schema.ts). finish-pr.ts 가 머지를 확인한 직후 만들고, 이미 있으면 다시 쓰지 않는다.
// 세션 마무리의 오늘 끝낸 일이 이 시각으로 고른다. 확인 전 로그의 수정 시각은 쓰지 않는다. 오래된 파일은 cleanup/steps/state.ts 가 수정 시각으로 휴지통에 옮긴다.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { saveText } from "../fs.ts"
import { stateFile } from "../state-layout.ts"

const DIR = "finish-started"
const MERGED_DIR = "merged-at"

function valid(pr: string | number): boolean {
  return /^\d+$/.test(String(pr))
}

// 실패하면 던진다
export function markFinishStarted(repo: string, pr: string | number): void {
  if (!valid(pr)) throw new Error(`PR 번호가 아니다: ${pr}`)
  saveText(stateFile(repo, DIR, String(pr)), `${new Date().toISOString().replace(/\.\d{3}Z$/, "Z")}\n`)
}

export function finishStarted(repo: string, pr: string | number): boolean {
  return valid(pr) && stateFile(repo, DIR, String(pr)).read(existsSync)
}

const MERGED_AT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/

// 머지가 확인된 시각을 한 번만 남긴다. 이미 있으면 다시 쓰지 않는다. 실패하면 던진다.
// 만들고 시각을 쓰기 전에 죽으면 빈 파일이 남는다. 시각이 아닌 내용은 남긴 적이 없는 것으로 보고 새로 쓴다
export function markMergedAt(repo: string, pr: string | number, at = new Date()): void {
  if (!valid(pr)) throw new Error(`PR 번호가 아니다: ${pr}`)
  stateFile(repo, MERGED_DIR, String(pr)).write((file) => {
    mkdirSync(dirname(file), { recursive: true })
    const text = `${at.toISOString().replace(/\.\d{3}Z$/, "Z")}\n`
    try {
      writeFileSync(file, text, { flag: "wx" })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      if (!MERGED_AT.test(readFileSync(file, "utf8").trim())) writeFileAtomic(file, text)
    }
  })
}
