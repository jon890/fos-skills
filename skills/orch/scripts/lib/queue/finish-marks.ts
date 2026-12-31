// 머지 뒤 마무리(finish-pr.ts)가 그 PR 에 돈 적이 있는지 남기는 표시다. 사용처: finish-pr.ts(남긴다), cleanup-sweep.ts(본다).
//
// 코디네이터가 급할 때 `gh pr merge` 로 바로 머지하면 마무리(배포 확인, 업무 완료, 보드 done)가 빠진다. 상주 루프의 정리는 워크트리만 치워
// 빠진 줄 아무도 모른다(2026-11-02 PR 다섯 개). 머지 큐의 로그(finish-<PR>.out)는 끝나면 휴지통으로 옮겨져 근거로 쓸 수 없어 따로 남긴다.
//
// 시작 표시와 대기 기록은 finish-started.schema.ts 와 finish-wait.schema.ts 가 정의한다. 오래된 표시는 cleanup/steps/state.ts 에서 휴지통으로 옮긴다.
//
// 머지가 확인된 시각도 한 번만 남긴다(merged-at.schema.ts). finish-pr.ts 가 머지를 확인한 직후 만들고, 이미 있으면 다시 쓰지 않는다.
// 세션 마무리의 오늘 끝낸 일이 이 시각으로 고른다. 확인 전 로그의 수정 시각은 쓰지 않는다. 오래된 파일은 cleanup/steps/state.ts 가 수정 시각으로 휴지통에 옮긴다.

import { existsSync, mkdirSync, readFileSync, linkSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { saveText } from "../fs.ts"
import { finishRunning } from "./finish-claim.ts"
import { readState, stateFile, writeState } from "../state-layout.ts"

const DIR = "finish-started"
const MERGED_DIR = "merged-at"

function valid(pr: string | number): boolean {
  return /^\d+$/.test(String(pr))
}

// 큐만 실행권을 쥐고 대기 파일을 만든다. 종료 신호로 finally 가 실행되지 않아도 어느 시작이 큐의 것인지 남는다.
// 대기 파일을 시작 위치에 하드 링크로 공개한다. 먼저 시작한 직접 실행의 파일은 덮지 않고, 뒤에 직접 실행이
// 시작 파일을 교체하면 두 파일이 갈라진다. 같은 초에 다시 시작해도 시각만으로 실행을 구분하지 않는다.
export function markFinishStarted(repo: string, pr: string | number, mode: "direct" | "queue" = "direct"): void {
  if (!valid(pr)) throw new Error(`PR 번호가 아니다: ${pr}`)
  const n = String(pr)
  const now = new Date()
  const text = `${now.toISOString().replace(/\.\d{3}Z$/, "Z")}\n`
  if (mode === "direct") return saveText(stateFile(repo, DIR, n), text)
  writeState(repo, ({ at }) => {
    const started = at(DIR, n)
    const waiting = at("finish-wait", n)
    // 재시도는 기존 파일을 교체하지 않고 배정 이력의 한 시간 보호를 갱신한다.
    if (existsSync(started)) return utimesSync(started, now, now)
    if (existsSync(at(MERGED_DIR, n))) return saveText(stateFile(repo, DIR, n), text)
    mkdirSync(dirname(started), { recursive: true })
    mkdirSync(dirname(waiting), { recursive: true })
    writeFileAtomic(waiting, text)
    try {
      linkSync(waiting, started)
    } catch (error) {
      // 앞의 확인 뒤 직접 실행이 먼저 시작했다.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
  })
}

function sameFile(a: string, b: string): boolean {
  const first = statSync(a, { bigint: true, throwIfNoEntry: false })
  const second = statSync(b, { bigint: true, throwIfNoEntry: false })
  return !!first && !!second && first.dev === second.dev && first.ino === second.ino
}

// 머지 확인 시각은 작업 폴더보다 먼저 정리될 수 있다. 그때 누락으로 뒤집히지 않게 대기 링크만 끊는다.
function endMergeWait(repo: string, pr: string | number): void {
  const n = String(pr)
  writeState(repo, ({ at }) => {
    const waiting = at("finish-wait", n)
    if (sameFile(waiting, at(DIR, n))) unlinkSync(waiting)
  })
}

// 시작 시각은 배정 이력의 보호 기간에도 쓰므로 지우지 않는다. 대기 기록이 없는 예전 시작 표시도 그대로 인정한다.
export function finishStatus(repo: string, pr: string | number): "running" | "started" | "missing" {
  if (!valid(pr)) return "missing"
  const n = String(pr)
  return readState(repo, ({ at }) => {
    if (existsSync(at(MERGED_DIR, n))) return "started"
    if (finishRunning(repo, n)) return "running"
    const started = at(DIR, n)
    if (!existsSync(started)) return "missing"
    if (sameFile(at("finish-wait", n), started)) return "missing"
    return "started"
  })
}

export function finishStarted(repo: string, pr: string | number): boolean {
  return finishStatus(repo, pr) !== "missing"
}

const MERGED_AT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/

// 머지가 확인된 시각을 한 번만 남긴다. 이미 있으면 다시 쓰지 않는다. 실패하면 던진다.
// 만들고 시각을 쓰기 전에 죽으면 빈 파일이 남는다. 시각이 아닌 내용은 남긴 적이 없는 것으로 보고 새로 쓴다
export function markMergedAt(repo: string, pr: string | number, at = new Date()): void {
  if (!valid(pr)) throw new Error(`PR 번호가 아니다: ${pr}`)
  try {
    saveMergedAt(repo, pr, at)
  } catch (error) {
    // 이미 머지는 확인했다. 대기 해제까지 실패해도 호출자가 기록할 시각 오류는 바꾸지 않는다.
    try {
      endMergeWait(repo, pr)
    } catch {
      // 원래 오류를 보존한다.
    }
    throw error
  }
  endMergeWait(repo, pr)
}

function saveMergedAt(repo: string, pr: string | number, at: Date): void {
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
