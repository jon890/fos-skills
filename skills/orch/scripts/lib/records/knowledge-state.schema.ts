// store/notes/knowledge.json 의 형식. 읽는 곳은 lib/records/knowledge-due.ts 의 readKnowledgeState, 쓰는 곳은 lib/records/knowledge-state.ts 의 writeState 다.
// 지식 묶음 단계의 진행 표시다. 쓰기는 lib/records/knowledge.ts 가 후보와 같은 knowledge/.lock 잠금 안에서 부른다.
// 근거는 docs/features/knowledge/knowledge-candidates/design.md 의 「묶음 단계와 진행 표시」 다
import { isObject } from "../../core/json.ts"
import { parseBundleKey } from "../../core/knowledge-bundle-key.ts"
import { candidatesHash, type PayloadCandidate } from "../../core/knowledge-public.ts"

export const STORED = {
  path: "store/notes/knowledge.json",
  summary: "지식 묶음마다 담은 후보, 승인, 전송과 회신이 어디까지 진행됐는지 적는다.",
  cleanup: "묶음 키의 날짜로 30일을 세어 지난 묶음을 지운다. 전송 재시도와 회신 대기 기록은 보존한다.",
}

// 공개 전송의 첫 승인 고정본(docs/features/knowledge/knowledge-public-repo/design.md 의 「수신과 최종 승인」). 받는 쪽이 요청 본문과 이 고정본을 대조한다
export type PublicDay = {
  deliveryId: string
  // 처음 보낼 때 고른 목적지. 회신도 이 목적지에서 읽는다
  destination: string
  // candidates 의 지문(core/knowledge-public.ts 의 candidatesHash). 맞지 않으면 읽을 때 고정본이 없는 것으로 본다
  hash: string
  candidates: PayloadCandidate[]
}

// 묶음 확인본의 본문 해시(sha256)와 후보 범위. 확인본이 없던 옛 첫 카드에서 만든 것은 본문 대신 후보 범위의 JSON 을 해시한다. 후보 범위는 후보 id 마다 사실 줄 수다
export type BundleSnapshot = { hash: string; candidates: Record<string, number> }

// 카드에 보인 HTML 의 해시(sha256)와 그 카드가 가리키는 확인본
export type BundleBinding = { sha256: string; snapshot: BundleSnapshot }

export type KnowledgeDay = {
  // 후보 id 마다 묶을 때의 사실 줄 수. 승인을 적을 때 승인한 카드의 범위로 바꾼다
  candidates: Record<string, number>
  // 승인을 확인한 카드. 채팅 승인이면 version 이 "chat" 이다. 승인 전이면 null
  approved: { card: string; version: number | "chat" } | null
  // 전송 ID 와 요청 번호. ID 는 보내기 전에, 번호는 받은 뒤 적는다. 번호를 받기 전이거나 직접 처리해 요청을 보내지 않은 묶음은 number 가 null, 보내기 전에는 전체가 null 이다
  delivery: { id: string; number: number | null } | null
  // 처음 보낸 Run. 다시 보낼 때도 이 Run 으로 보낸다. 보내기 전이면 null
  run: string | null
  // 공개 전송이면 처음 보낼 때의 목적지와 본문을 고정한 것
  public?: PublicDay
  // 실패 회신으로 다시 열린 후보 id
  returned?: string[]
  // 요청 번호를 후보 상태에 아직 반영하지 않았으면 false, 반영했거나 직접 처리했으면 true 다. 이 칸이 없는 옛 요청은 기존 후보 상태를 유지한다
  applied?: boolean
  // 채팅에서 확인한 카드 버전
  chatVersion?: number
  // 채팅으로 승인받고 직접 처리한 묶음의 후보마다 사실 수. 보낸 기록이 없어 따로 남긴다
  selfApproved?: Record<string, number>
  // 일반 전송이면 처음 보낼 때의 목적지, 본문, 담은 후보 id 를 고정한 것
  plain?: { destination: string; body: string; ids: string[] }
  // 지금 묶음의 확인본
  snapshot?: BundleSnapshot
  // 카드 버전마다 그 카드에 보인 확인본과 HTML 해시.
  bindings?: Record<string, BundleBinding>
  // 갱신하기 전의 옛 첫 카드 범위. previewSha 는 그 카드의 미리보기 해시이고, 미리보기가 없었으면 null 이다
  legacy?: { version: number; previewSha: string | null; candidates: Record<string, number> }
  // 승인을 쓴 직후에 끊겼을 때의 복구 정보. 승인을 쓰기 전에 적고, 승인을 쓰지 못했거나 approved 를 적으면 지운다. 남아 있고 카드가 쓴 상태면 이 확인본으로 이어 보낸다
  pending?: { version: number; binding: BundleBinding }
}

export type KnowledgeState = {
  // 보낸 결과 읽기(syncReplies)가 마지막으로 돈 묶음 날짜(YYYY-MM-DD). 읽지 못한 회신이 있어도 바뀐다. 돈 적이 없으면 null
  syncedOn: string | null
  // 열쇠는 그날 첫 묶음이면 `<날짜>`, 두 번째부터 `<날짜>-<순번>` 이다. 날짜는 한국 시간 06시에 바뀐다
  days: Record<string, KnowledgeDay>
}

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

function dayOf(value: Record<string, unknown>): KnowledgeDay {
  const a = value.approved
  const d = value.delivery
  const day: KnowledgeDay = {
    candidates: countsOf(value.candidates),
    approved: isObject(a) && typeof a.card === "string" && (typeof a.version === "number" || a.version === "chat") ? { card: a.card, version: a.version as number | "chat" } : null,
    delivery: isObject(d) && typeof d.id === "string" ? { id: d.id, number: typeof d.number === "number" ? d.number : null } : null,
    run: typeof value.run === "string" ? value.run : null,
  }
  if (Array.isArray(value.returned)) day.returned = value.returned.filter((id): id is string => typeof id === "string")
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
  if (pub) day.public = pub
  return day
}

// 객체가 아니면 null 이다. 읽는 쪽이 파일 이름을 붙여 던진다. 열쇠가 묶음 키가 아니거나 값이 객체가 아닌 묶음은 빼고, 형식이 다른 칸은 비운다
export function parseKnowledgeState(value: unknown): KnowledgeState | null {
  if (!isObject(value)) return null
  const state: KnowledgeState = { syncedOn: typeof value.syncedOn === "string" ? value.syncedOn : null, days: {} }
  if (isObject(value.days)) for (const [key, day] of Object.entries(value.days)) if (parseBundleKey(key) && isObject(day)) state.days[key] = dayOf(day)
  return state
}
