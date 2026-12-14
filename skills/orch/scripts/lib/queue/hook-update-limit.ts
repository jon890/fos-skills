// before-merge 의 base 합치기 요청(종료 코드 11, lib/coordinator/events.ts)이 한도를 넘어 보류한 PR 의 기록이다. 머지 큐가 쓰고 상주 루프가 읽는다.
//
// 파일: <orch 루트>/state/hook-update-limit.json. 누가 큐를 걸었든(루프의 자동 머지, 코디네이터가 직접 건 큐) 같은 자리에 쓴다.
//   값: PR 번호(문자열)에서 { head, at, reason } 로 가는 객체다.
//     head    한도로 보류할 때의 PR HEAD(40자리 SHA). 큐가 마지막으로 합친 HEAD 다
//     at      보류한 시각(ISO 8601 UTC)
//     reason  핸들러가 마지막 요청에 낸 이유
//   쓰기는 옆 파일에 쓰고 rename 한다. 없거나 깨졌으면 빈 기록이다. 형식이 틀린 항목은 버린다.
//
// 쓰는 때(머지 큐만 쓴다): 읽고 고쳐 쓰는 동안 잠금이 없다. 저장소에 머지 큐는 하나만 돌아(큐 잠금) 쓰는 쪽이 하나라서다.
//   큐 밖에서 쓰기를 더하면 잠금을 함께 둔다.
//   한도 보류   그 PR 의 항목을 지금 HEAD 로 쓴다(queue/steps/update.ts 의 mergeForHook)
//   머지        그 PR 의 항목을 지운다(queue/steps/merge.ts 의 processPr)
// 읽는 때(상주 루프는 읽기만 한다):
//   자동 머지   head 가 이번 틱의 HEAD 와 같으면 걸지 않는다(loop/steps/auto-merge.ts, core/merge-readiness.ts 의 attempted 조건)
//   최신화      같은 조건이면 update-branch 도 worker 합치기 지시도 하지 않는다(loop/steps/refresh.ts)
//   head 가 다르면 그 브랜치에 새 커밋이 push 된 것으로 보고 항목을 무시한다. 지우지는 않는다. 쓰는 쪽을 큐 하나로 둔다.
//   닫힌 PR 의 항목은 남는다. 한도 보류는 드물고 항목이 작아 정리 규칙을 두지 않는다.
// 코디네이터가 직접 건 큐는 이 기록을 읽지 않는다. 사람이 다시 거는 길을 막지 않는다.

import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeParent, pathOf } from '../paths.ts'

export type HookUpdateLimit = { head: string; at: string; reason: string }
export type HookUpdateLimits = Record<string, HookUpdateLimit>

export function hookUpdateLimitFile(repo: string): string {
  return join(pathOf('state', repo), 'hook-update-limit.json')
}

function isEntry(value: unknown): value is HookUpdateLimit {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  return typeof v.head === 'string' && v.head !== '' && typeof v.at === 'string' && typeof v.reason === 'string'
}

export function readHookUpdateLimits(repo: string): HookUpdateLimits {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(hookUpdateLimitFile(repo), 'utf8'))
  } catch {
    return {}
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const found: HookUpdateLimits = {}
  for (const [key, value] of Object.entries(raw)) if (/^\d+$/.test(key) && isEntry(value)) found[key] = value
  return found
}

// 한도로 보류한 HEAD 인지. 루프의 자동 머지와 최신화가 묻는다
export function updateLimited(limits: HookUpdateLimits, pr: number, head: string): boolean {
  return limits[String(pr)]?.head === head
}

function write(repo: string, limits: HookUpdateLimits): void {
  const file = hookUpdateLimitFile(repo)
  makeParent(file, repo)
  const temporary = `${file}.tmp`
  writeFileSync(temporary, `${JSON.stringify(limits)}\n`, 'utf8')
  renameSync(temporary, file)
}

// 쓰지 못하면 예외를 던진다. 부르는 쪽(머지 큐)이 경고 한 줄을 내고 보류는 그대로 한다
export function recordHookUpdateLimit(repo: string, pr: number, entry: HookUpdateLimit): void {
  const limits = readHookUpdateLimits(repo)
  limits[String(pr)] = entry
  write(repo, limits)
}

// 항목이 없으면 파일을 건드리지 않는다
export function clearHookUpdateLimit(repo: string, pr: number): void {
  const limits = readHookUpdateLimits(repo)
  if (!Object.hasOwn(limits, String(pr))) return
  delete limits[String(pr)]
  write(repo, limits)
}
