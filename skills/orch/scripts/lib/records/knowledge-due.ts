// 아침 처리에 지식 묶음 단계가 할 일이 있는지 파일만 읽어 판정한다(bundleDue). 훅, 루프 단계, doctor 가 부른다.
// Orca, 보드, 요청 모듈을 import 하지 않는다. 훅은 파일만 읽는다는 폴더 역할 설계의 제약을 지킨다.
// 승인 파일의 위치만 lib/board/approvals.ts 의 approvalsFile 로 구한다. finish.board 가 다른 루트를 가리키면 그 루트의 파일이다. 읽기만 하고 Orca 를 부르지 않는다.
// 근거는 docs/features/knowledge/knowledge-candidates/design.md 「묶음 단계와 진행 표시」 다.
// 진행 표시(knowledge.json)의 형식은 knowledge-state.schema.ts 가 정의한다. 쓰기는 lib/records/knowledge.ts 가 후보와 같은 잠금 안에서 한다.

import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parseFile, type Approval, type ApprovalFile } from "../../core/approvals.schema.ts"
import { latest } from "../../core/approvals.ts"
import { parseBundleKey } from "../../core/knowledge-bundle-key.ts"
import { kindOf, parse } from "../../core/knowledge.ts"
import { nightDate } from "./night-log.ts"
import { pathOf } from "../paths.ts"
import { approvalsFile } from "../board/approvals.ts"
import { bundleCardId } from "./knowledge-card.ts"
import { type BundleBinding, type KnowledgeDay, type KnowledgeState, parseKnowledgeState } from "./knowledge-state.schema.ts"
import { savedText, textOf } from "../fs.ts"
import { stateFile } from "../state-layout.ts"

// 진행 표시를 읽는다. 없으면 빈 표시다. JSON 이 깨졌으면 예외를 던진다(같은 묶음을 두 번 보내지 않으려고 추측하지 않는다)
export function readKnowledgeState(repo: string): KnowledgeState {
  const file = stateFile(repo, "knowledge.json")
  const source = savedText(file)
  if (source === null) return { syncedOn: null, days: {} }
  let body: unknown
  try {
    body = JSON.parse(source)
  } catch (e) {
    throw new Error(`${file}: 진행 표시를 읽지 못했다(${(e as Error).message})`)
  }
  const state = parseKnowledgeState(body)
  if (!state) throw new Error(`${file}: 진행 표시가 객체가 아니다`)
  return state
}

export function started(day: KnowledgeDay): boolean {
  return day.approved !== null || day.delivery !== null
}

export function usedBundleBinding(day: KnowledgeDay, card: Approval | null): BundleBinding | null {
  const pending = day.pending
  return pending && card?.state === "used" && pending.version === card.version && pending.binding.sha256 === card.preview?.sha256 ? pending.binding : null
}

export function reservedCandidates(repo: string, state: KnowledgeState, today: string, statuses: ReadonlyMap<string, string>, approvals: ApprovalFile): Set<string> {
  const reserved = new Set<string>()
  for (const [key, day] of Object.entries(state.days)) {
    const candidates = started(day) ? day.candidates : usedBundleBinding(day, latest(approvals, bundleCardId(repo, key)))?.snapshot.candidates
    if (!candidates) continue
    for (const id of Object.keys(candidates)) {
      if (parseBundleKey(key)!.date === today || (!day.delivery?.number && !day.applied) || (day.applied === false && !day.returned?.includes(id) && statuses.get(id) === "후보")) reserved.add(id)
    }
  }
  return reserved
}

function statuses(repo: string): Map<string, string> {
  const dir = pathOf("knowledge", repo)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return new Map()
  }
  const out = new Map<string, string>()
  for (const name of names) {
    if (!name.endsWith(".md") || name === "README.md" || name.startsWith(".")) continue
    try {
      const c = parse(readFileSync(join(dir, name), "utf8"), name.slice(0, -3))
      // 종류를 모르거나 주제가 없는 후보는 묶음 단계가 건너뛰므로 할 일로 세지 않는다
      if (c && c.values["주제"] && kindOf(c) !== null) out.set(c.id, c.values["상태"] ?? "")
    } catch {
      /* 읽지 못한 파일은 건너뛴다 */
    }
  }
  return out
}

function approvalFile(repo: string): ApprovalFile {
  const text = textOf(approvalsFile(repo))
  try {
    return text === null ? { seq: 0, entries: [] } : parseFile(text)
  } catch {
    return { seq: 0, entries: [] }
  }
}

// 오늘 묶음 단계가 할 일이 있는지. 다음 가운데 하나면 참이다. 보류만 있는 날은 거짓이다
//   오늘 항목이 없고 상태가 후보인 파일이 있다
//   오늘 항목은 있는데 승인 파일에 그 카드가 없고 후보가 있다(본문을 만든 뒤 카드를 올리기 전에 끊겼다)
//   보냄: R<번호> 후보가 있고 syncedOn 이 오늘이 아니다(회신을 읽을 날이다)
export function bundleDue(repo: string, now: Date = new Date()): boolean {
  const list = statuses(repo)
  if (!list.size) return false
  let state: KnowledgeState
  try {
    state = readKnowledgeState(repo)
  } catch {
    return true
  }
  const today = nightDate(now)
  const approvals = approvalFile(repo)
  const reserved = reservedCandidates(repo, state, today, list, approvals)
  const open = [...list].some(([id, status]) => status === "후보" && !reserved.has(id))
  if (open && (!state.days[today] || (!state.days[today].approved && !state.days[today].delivery && !latest(approvals, bundleCardId(repo, today))))) return true
  return state.syncedOn !== today && [...list.values()].some((s) => /^보냄\s*[:：]\s*R\d+/.test(s))
}
