// 아침 처리에 지식 묶음 단계가 할 일이 있는지 파일만 읽어 판정한다(bundleDue). 훅, 루프 단계, doctor 가 부른다.
// Orca, 보드, 요청 모듈을 import 하지 않는다. 훅은 파일만 읽는다는 폴더 역할 설계의 제약을 지킨다.
// 승인 파일의 위치만 lib/board/approvals.ts 의 approvalsFile 로 구한다. finish.board 가 다른 루트를 가리키면 그 루트의 파일이다. 읽기만 하고 Orca 를 부르지 않는다.
// 근거는 docs/features/knowledge/knowledge-candidates/design.md 「묶음 단계와 진행 표시」 다.
//
// 진행 표시 <orch 루트>/state/knowledge.json 의 꼴:
//   syncedOn  보낸 결과 읽기(syncReplies)가 마지막으로 돈 묶음 날짜
//   days      묶음 날짜마다 { candidates: { <후보 id>: <묶을 때 사실 줄 수> }, approved, delivery, run }
//     approved  승인을 확인한 카드 { card, version } . 채팅 승인이면 version 이 "chat" 이다
//     delivery  { id: 전송 ID, number: 요청 번호 또는 null }. 전송 ID 는 보내기 전에, 번호는 받은 뒤 적는다
//     run       처음 보낸 Run. 다시 보낼 때도 이 Run 으로 보낸다
// 쓰기는 lib/records/knowledge.ts 가 후보와 같은 잠금 안에서 한다.

import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { type Approval, type ApprovalFile, latest, parseFile } from "../../core/approvals.ts"
import { parseBundleKey } from "../../core/knowledge-bundle-key.ts"
import { isObject } from "../../core/json.ts"
import { kindOf, parse } from "../../core/knowledge.ts"
import { candidatesHash, type PayloadCandidate } from "../../core/knowledge-public.ts"
import { nightDate } from "./night-log.ts"
import { pathOf } from "../paths.ts"
import { approvalsFile } from "../board/approvals.ts"
import { bundleCardId } from "./knowledge-card.ts"
import { textOf } from "../fs.ts"

// 공개 전송의 첫 승인 고정본(docs/features/knowledge/knowledge-public-repo/design.md 의 「수신과 최종 승인」). 받는 쪽이 요청 본문과 이 고정본을 대조한다.
// destination 은 처음 보낼 때 고른 목적지다. 회신도 이 목적지에서 읽는다
export type PublicDay = { deliveryId: string; destination: string; hash: string; candidates: PayloadCandidate[] }
export type BundleSnapshot = { hash: string; candidates: Record<string, number> }
export type BundleBinding = { sha256: string; snapshot: BundleSnapshot }
export type KnowledgeDay = {
  candidates: Record<string, number>
  approved: { card: string; version: number | "chat" } | null
  delivery: { id: string; number: number | null } | null
  run: string | null
  public?: PublicDay
  returned?: string[]
  applied?: boolean
  chatVersion?: number
  // 채팅으로 승인받고 직접 처리한 묶음의 후보마다 사실 수. 보낸 기록이 없어 따로 남긴다
  selfApproved?: Record<string, number>
  plain?: { destination: string; body: string; ids: string[] }
  snapshot?: BundleSnapshot
  bindings?: Record<string, BundleBinding>
  legacy?: { version: number; previewSha: string | null; candidates: Record<string, number> }
  pending?: { version: number; binding: BundleBinding }
}
export type KnowledgeState = { syncedOn: string | null; days: Record<string, KnowledgeDay> }

const validHash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value)

function countsOf(value: unknown): Record<string, number> {
  return isObject(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === "number")) : {}
}

function snapshotOf(value: unknown): BundleSnapshot | undefined {
  if (!isObject(value) || !validHash(value.hash) || !isObject(value.candidates)) return undefined
  return { hash: value.hash, candidates: countsOf(value.candidates) }
}

function bindingOf(value: unknown): BundleBinding | undefined {
  if (!isObject(value) || !validHash(value.sha256)) return undefined
  const snapshot = snapshotOf(value.snapshot)
  return snapshot ? { sha256: value.sha256, snapshot } : undefined
}

// 진행 표시를 읽는다. 없으면 빈 표시다. JSON 이 깨졌으면 예외를 던진다(같은 묶음을 두 번 보내지 않으려고 추측하지 않는다)
export function readKnowledgeState(repo: string): KnowledgeState {
  const file = join(pathOf("state", repo), "knowledge.json")
  let source: string
  try {
    source = readFileSync(file, "utf8")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { syncedOn: null, days: {} }
    throw e
  }
  let body: unknown
  try {
    body = JSON.parse(source)
  } catch (e) {
    throw new Error(`${file}: 진행 표시를 읽지 못했다(${(e as Error).message})`)
  }
  if (!isObject(body)) throw new Error(`${file}: 진행 표시가 객체가 아니다`)
  const state: KnowledgeState = { syncedOn: typeof body.syncedOn === "string" ? body.syncedOn : null, days: {} }
  if (isObject(body.days)) {
    for (const [date, value] of Object.entries(body.days)) {
      if (!parseBundleKey(date) || !isObject(value)) continue
      const candidates = countsOf(value.candidates)
      const a = value.approved
      const approved = isObject(a) && typeof a.card === "string" && (typeof a.version === "number" || a.version === "chat") ? { card: a.card, version: a.version as number | "chat" } : null
      const d = value.delivery
      const delivery = isObject(d) && typeof d.id === "string" ? { id: d.id, number: typeof d.number === "number" ? d.number : null } : null
      state.days[date] = { candidates, approved, delivery, run: typeof value.run === "string" ? value.run : null }
      if (Array.isArray(value.returned)) state.days[date].returned = value.returned.filter((id): id is string => typeof id === "string")
      const day = state.days[date]
      if (typeof value.chatVersion === "number") day.chatVersion = value.chatVersion
      if (isObject(value.selfApproved)) day.selfApproved = countsOf(value.selfApproved)
      if (typeof value.applied === "boolean") day.applied = value.applied
      if (isObject(value.plain) && typeof value.plain.destination === "string" && typeof value.plain.body === "string" && Array.isArray(value.plain.ids)) {
        day.plain = { destination: value.plain.destination, body: value.plain.body, ids: value.plain.ids.filter((id): id is string => typeof id === "string") }
      }
      const snapshot = snapshotOf(value.snapshot)
      if (snapshot) day.snapshot = snapshot
      if (isObject(value.bindings)) {
        day.bindings = {}
        for (const [version, raw] of Object.entries(value.bindings)) {
          const binding = bindingOf(raw)
          if (binding) day.bindings[version] = binding
        }
      }
      if (isObject(value.legacy) && typeof value.legacy.version === "number" && (value.legacy.previewSha === null || validHash(value.legacy.previewSha))) {
        day.legacy = { version: value.legacy.version, previewSha: value.legacy.previewSha, candidates: countsOf(value.legacy.candidates) }
      }
      if (isObject(value.pending) && typeof value.pending.version === "number") {
        const binding = bindingOf(value.pending.binding)
        if (binding) day.pending = { version: value.pending.version, binding }
      }
      const pub = publicDayOf(value.public)
      if (pub) state.days[date].public = pub
    }
  }
  return state
}

// 지문이 맞는 고정본만 읽는다. 꼴이 깨졌으면 없는 것으로 본다(받는 쪽이 대조에 실패해 공개 처리를 보류한다)
function publicDayOf(value: unknown): PublicDay | null {
  if (!isObject(value) || typeof value.deliveryId !== "string" || typeof value.destination !== "string" || typeof value.hash !== "string" || !Array.isArray(value.candidates)) return null
  const candidates = value.candidates as PayloadCandidate[]
  try {
    return candidatesHash(candidates) === value.hash ? { deliveryId: value.deliveryId, destination: value.destination, hash: value.hash, candidates } : null
  } catch {
    return null
  }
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
      // 종류를 모르는 후보는 묶음 단계가 건너뛰므로 할 일로 세지 않는다
      if (c && kindOf(c) !== null) out.set(c.id, c.values["상태"] ?? "")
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
