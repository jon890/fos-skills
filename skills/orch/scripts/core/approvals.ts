// 승인 대기의 상태 규칙. 저장 형식은 core/approvals.schema.ts 가 정의한다. 시각과 외부 조회 결과는 호출자가 넘긴다.
import { covers, type GatedCall } from "./approval-command.ts"
import { KINDS, positive, text, type Approval, type ApprovalFile, type ApprovalKind, type Press, type Preview } from "./approvals.schema.ts"

export { emptyFile } from "./approvals.schema.ts"
export type { Approval, ApprovalFile } from "./approvals.schema.ts"

export const contentSha = (preview: Preview | null | undefined) => preview?.source?.sha256 ?? preview?.sha256
export type DeclinedApproval = Approval & { closedAt: string; press: NonNullable<Approval["press"]> }
export type AddInput = Omit<Approval, "version" | "state" | "createdAt" | "closedAt" | "declineHandledAt" | "ranAt" | "press" | "note" | "reason" | "links"> & {
  links?: string[]
  keepOpen?: boolean
  replaceKind?: boolean
  replace?: boolean
}
export type AddResult = { file: ApprovalFile; entry: Approval; replaced: boolean; kept: boolean } | { file: ApprovalFile; error: "kind" | "content"; openKind: ApprovalKind }
export const KEEP_DAYS = 7
const HANGUL = /[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7A3]/
const COMMAND_TOKEN = /^(?:[A-Za-z_./~]|\$[A-Za-z_]\w*\/|\$\{[A-Za-z_]\w*\}\/)[A-Za-z0-9_./~+-]*$/
// 명령 앞의 묶음 괄호와 환경 변수. 값은 따옴표 안의 빈칸까지 한 값으로 읽는다
const COMMAND_PREFIX = /^(?:[({]\s*)*(?:[A-Za-z_]\w*=(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\[^\r\n]|[^\s"'\\])*(?:\s|\\\r?\n)+)*/
const QUOTED = /"(?:\\[\s\S]|[^"\\])*"|'[^']*'/g
// 다른 머신의 명령일 수 있어 PATH 는 보지 않는다. 첫 토큰이 명령 꼴이면 인자 속 한글은 받는다.
export const COMMAND_STEP_HINT = "다른 세션이나 다른 머신에서 할 사람 단계는 --kind step 을 쓴다"

function stripQuotes(token: string): string {
  if (token.length >= 2 && ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'")))) return token.slice(1, -1)
  return token
}

function koreanSentence(value: string): boolean {
  const words = value.match(/[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7A3]+/g) ?? []
  if (words.length >= 2) return true
  return words.some((word) => /(?:니까|세요|시오|니다|요|까|죠)[.!?…]*$/.test(word))
}

// 한글로 시작하거나, 명령 꼴이 아닌 한글 문장이면 사람 단계로 안내한다.
export function commandStepRefusal(command: string): string | null {
  const trimmed = command.trim()
  if (!trimmed) return null
  if (HANGUL.test(trimmed[0] ?? "")) return COMMAND_STEP_HINT
  const first = stripQuotes(trimmed.replace(COMMAND_PREFIX, "").split(/\s+/)[0] ?? "")
  // 괄호로 시작하는 글은 사람 단계일 수도 있어, 따옴표 밖에 한글이 있으면 명령으로 보지 않는다
  const grouped = /^[({]/.test(trimmed) && HANGUL.test(trimmed.replace(QUOTED, ""))
  if (first && COMMAND_TOKEN.test(first) && !grouped) return null
  if (koreanSentence(trimmed) || HANGUL.test(first[0] ?? "")) return COMMAND_STEP_HINT
  return null
}

export function httpsLink(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === "https:" && url.hostname !== ""
  } catch {
    return false
  }
}

export function validateAdd(input: AddInput): { ok: true } | { ok: false; missing: string[] } | { ok: false; error: string } {
  if (text(input.kind) && !KINDS.includes(input.kind)) return { ok: false, error: "모르는 승인 종류다" }
  const missing: string[] = []
  for (const name of ["title", "kind"] as const) if (!text(input[name])) missing.push(name)
  if (input.kind !== "command" && !input.preview) missing.push("preview")
  if (input.kind === "command" && !text(input.command)) missing.push("command")
  if (input.kind === "step") {
    if (!text(input.item)) missing.push("item")
    if (!positive(input.step)) missing.push("step")
  }
  if (input.kind === "real") for (const name of ["target", "change", "rollback"] as const) if (!text(input.real?.[name])) missing.push(name)
  if (missing.length) return { ok: false, missing }
  if (input.kind === "command" && input.command) {
    const refusal = commandStepRefusal(input.command)
    if (refusal) return { ok: false, error: refusal }
  }
  const links = input.links ?? []
  if (!Array.isArray(links)) return { ok: false, error: "https 주소만 받는다" }
  const bad = links.filter((item) => typeof item !== "string" || !httpsLink(item))
  if (bad.length) return { ok: false, error: `https 주소만 받는다: ${bad.join(", ")}` }
  return { ok: true }
}

export function latest(file: ApprovalFile, id: string): Approval | null {
  return file.entries.filter((e) => e.id === id).reduce<Approval | null>((best, e) => (!best || e.version > best.version ? e : best), null)
}

// 버전 번호는 승인 파일 전체에서 매긴다. 다른 카드가 중간에 올라올 수 있다.
export function previousCard(file: ApprovalFile, entry: Approval): Approval | null {
  return latest({ ...file, entries: file.entries.filter((row) => row.version < entry.version) }, entry.id)
}

export function isDeclined(entry: Approval | null): entry is DeclinedApproval {
  return entry?.state === "declined" && entry.kind === "post" && entry.press?.action === "decline" && entry.closedAt !== null
}

// 아직 할 일이 남은 카드인가. 승인했지만 쓰지 않은 카드와 고치기로 한 카드도 항목을 다시 찾는다
export function isPending(entry: Approval): boolean {
  return entry.state === "open" || entry.state === "approved" || entry.state === "revise"
}

// keepOpen 은 열린 대기를 유지한다. 나머지는 종류를 바꿀 때 replaceKind, 같은 종류의 제목이나 미리보기 내용이 달라질 때 replace 가 필요하다.
export function applyAdd(file: ApprovalFile, input: AddInput, now: Date): AddResult {
  const open = file.entries.find((e) => e.id === input.id && e.state === "open")
  if (open && input.keepOpen) return { file, entry: open, replaced: false, kept: true }
  if (open) {
    if (open.kind !== input.kind) {
      if (!input.replaceKind) return { file, error: "kind", openKind: open.kind }
    } else if (!input.replace && (open.title !== input.title || contentSha(open.preview) !== contentSha(input.preview))) {
      return { file, error: "content", openKind: open.kind }
    }
  }
  if (!Number.isSafeInteger(file.seq + 1)) throw new Error("승인 버전 번호의 한도를 넘었다")
  const { keepOpen: _keep, replaceKind: _replaceKind, replace: _replace, links, ...fields } = input
  const entry: Approval = { ...fields, links: links ?? [], version: file.seq + 1, state: "open", createdAt: now.toISOString(), closedAt: null, press: null, note: null, reason: null }
  return {
    file: { seq: entry.version, entries: [...file.entries.map((e) => (e === open ? { ...e, state: "replaced" as const, closedAt: now.toISOString() } : e)), entry] },
    entry,
    replaced: !!open,
    kept: false,
  }
}

export function applyCancel(file: ApprovalFile, id: string, reason: string | null, now: Date): { file: ApprovalFile } | { error: "열린 대기가 없다" } {
  const open = file.entries.find((e) => e.id === id && e.state === "open")
  if (!open) return { error: "열린 대기가 없다" }
  return { file: { ...file, entries: file.entries.map((e) => (e === open ? { ...e, state: "cancelled", closedAt: now.toISOString(), reason } : e)) } }
}

// 누른 뒤 확인 단계를 거치지 않은 카드(approved, revise)가 누른 지 days 일이 지났는지. 미리보기 정리가 이 카드를 닫힌 카드로 본다.
// 누른 시각은 press.at 이고, 없으면 closedAt 이다(누르면 둘이 같다). 시각을 읽지 못하면 만료로 보지 않는다.
// 기한은 PRESS_MIN_DAYS 보다 짧게 잡지 않는다. folder_days 가 0 이면 누른 직후 확인 전에 카드가 닫힌다.
// 경계는 폴더 기한(lib/cleanup/folder-retention.ts)과 같이 기한을 넘었을 때다
export const PRESS_MIN_DAYS = 1

export function pressExpired(entry: Approval, nowMs: number, days: number): boolean {
  if (entry.state !== "approved" && entry.state !== "revise") return false
  const at = Date.parse(entry.press?.at ?? entry.closedAt ?? "")
  return Number.isFinite(at) && nowMs - at > Math.max(days, PRESS_MIN_DAYS) * 86400000
}

// 누른 지 days 일이 지난 approved, revise 카드를 cancelled(이유 expired)로 닫는다. only 를 주면 그 `<id>@<버전>` 만 닫는다.
// 같은 id 로 다시 올린 카드의 앞 기록은 이미 처리한 답이라 상태를 바꾸지 않는다
// closedAt 은 누른 시각 그대로 둔다. 지금 시각으로 바꾸면 닫힌 카드의 대기 시간(lib/cleanup/folder-retention.ts)이 다시 생긴다
export function applyExpire(file: ApprovalFile, now: Date, days: number, only: ReadonlySet<string> | null = null): { file: ApprovalFile; expired: Approval[] } {
  const expired: Approval[] = []
  const entries = file.entries.map((e) => {
    if (!pressExpired(e, now.getTime(), days) || latest(file, e.id) !== e || (only && !only.has(`${e.id}@${e.version}`))) return e
    const closed: Approval = { ...e, state: "cancelled", reason: "expired" }
    expired.push(closed)
    return closed
  })
  return { file: { ...file, entries }, expired }
}

export function prune(file: ApprovalFile, now: Date): ApprovalFile {
  return { ...file, entries: file.entries.filter((e) => !e.closedAt || now.getTime() - Date.parse(e.closedAt) <= KEEP_DAYS * 86400000) }
}

export type CheckFacts = {
  askedVersion: number | null
  previewSha: string | null
  message: { found: false } | { found: true; sender: string }
  workers: { ok: false } | { ok: true; workerHandles: Set<string> }
}
export type CheckReason =
  | "기록 없음"
  | "아직 누르지 않음"
  | "이미 사용함"
  | "고쳐 달라"
  | "보내지 않음"
  | "취소됨"
  | "미리보기가 바뀜"
  | "버전이 다름"
  | "worker 가 보냄"
  | "신호를 읽지 못함"
  | "다른 저장소의 지식 카드"
  | "지식 카드 id 가 지금 꼴과 다름"
  | "지식 묶음은 보내기 명령이 확인함"

export function stateReason(entry: Approval | null): CheckReason | null {
  if (!entry) return "기록 없음"
  return ({ open: "아직 누르지 않음", approved: null, used: "이미 사용함", revise: "고쳐 달라", declined: "보내지 않음", cancelled: "취소됨", replaced: "아직 누르지 않음" } as const)[entry.state]
}

export function checkVerdict(entry: Approval | null, facts: CheckFacts): { ok: true } | { ok: false; reason: CheckReason } {
  const reason = stateReason(entry)
  if (reason || !entry) return { ok: false, reason: reason ?? "기록 없음" }
  if (entry.preview && (!facts.previewSha || facts.previewSha !== entry.preview.sha256)) return { ok: false, reason: "미리보기가 바뀜" }
  if (facts.askedVersion !== null && facts.askedVersion !== entry.version) return { ok: false, reason: "버전이 다름" }
  if (entry.press?.action !== "approve" || !facts.message.found || !facts.workers.ok) return { ok: false, reason: "신호를 읽지 못함" }
  if ([facts.message.sender, entry.press.terminal, entry.terminal].some((h) => !!h && facts.workers.ok && facts.workers.workerHandles.has(h))) return { ok: false, reason: "worker 가 보냄" }
  return { ok: true }
}

export function applyUsed(file: ApprovalFile, id: string, version: number, nonce: string, now: Date): { file: ApprovalFile } | { reason: CheckReason } {
  const entry = latest(file, id)
  const reason = stateReason(entry)
  if (!entry || entry.version !== version || reason) return { reason: reason ?? "버전이 다름" }
  if (entry.press?.action !== "approve" || entry.press.nonce !== nonce) return { reason: "신호를 읽지 못함" }
  return { file: { ...file, entries: file.entries.map((e) => (e === entry ? { ...e, state: "used", closedAt: now.toISOString() } : e)) } }
}

// 승인을 명령 실행에 쓸 수 있는 시간. check 를 통과했거나 채팅 승인으로 닫은 때부터 센다.
// 실행 직전에 확인하는 승인이라 보통 몇 분 안에 쓴다. 하루를 넘긴 승인은 그사이 대상의 상태가 달라졌을 수 있어 다시 묻는다
export const RUN_GRANT_MS = 24 * 3_600_000
// ready 는 지금 쓸 수 있다. waiting 은 답을 기다리는 중, unchecked 는 눌렀지만 check 전, ran 은 이미 씀, expired 는 기한이 지남이다. refused 는 승인이 아니거나 같은 id 로 다시 올린 앞 기록이다
export type RunGrant = "ready" | "waiting" | "unchecked" | "ran" | "expired" | "refused"

// 인정하는 승인은 check 를 통과한 카드(used)와, 사용자가 채팅이나 선택 질문에서 승인해 `cancel --reason chat` 으로 닫은 카드다
export function runGrant(file: ApprovalFile, entry: Approval, now: Date): RunGrant {
  if (latest(file, entry.id) !== entry) return "refused"
  if (entry.state === "open") return "waiting"
  if (entry.state === "approved") return "unchecked"
  if (entry.state !== "used" && !(entry.state === "cancelled" && entry.reason === "chat")) return "refused"
  if (entry.ranAt) return "ran"
  return now.getTime() - Date.parse(entry.closedAt ?? "") <= RUN_GRANT_MS ? "ready" : "expired"
}

// 명령마다 쓸 승인을 하나씩 고른다. 하나라도 없으면 그 명령을 missing 으로 낸다. 승인 하나는 명령 하나에만 쓴다.
// 앞부분이 긴 승인을 먼저 쓴다. 넓은 승인을 먼저 쓰면 그 승인만 맞는 다른 명령이 남는다
export function pickGrants(file: ApprovalFile, calls: readonly GatedCall[], now: Date, usable: (entry: Approval) => boolean): { entries: Approval[] } | { missing: GatedCall } {
  const ready = file.entries.filter((e) => e.thenRun && runGrant(file, e, now) === "ready" && usable(e)).sort((a, b) => (b.thenRun?.length ?? 0) - (a.thenRun?.length ?? 0) || a.version - b.version)
  const entries: Approval[] = []
  for (const call of calls) {
    const found = ready.find((e) => !entries.includes(e) && covers(e.thenRun ?? [], call))
    if (!found) return { missing: call }
    entries.push(found)
  }
  return { entries }
}

export function applyRan(file: ApprovalFile, used: readonly Approval[], now: Date): ApprovalFile {
  return { ...file, entries: file.entries.map((e) => (used.includes(e) ? { ...e, ranAt: now.toISOString() } : e)) }
}

export type PressInput = { id: string; version: number; action: Press["action"]; terminal: string | null; origin: string; nonce: string; note: string | null }
export type PressRefusal =
  | "내용이 바뀌었어요"
  | "다른 창에서 이미 눌렀어요"
  | "코디네이터가 거뒀어요"
  | "대기가 없어요"
  | "고칠 내용이 비었어요"
  | "직접 실행하는 대기예요"
  | "외부 게시만 거절할 수 있어요"

// 창이 사람이 누른 버튼을 기록한다. 지금 버전이고 열려 있을 때만 쓰고, 아니면 이유를 돌려준다.
export function applyPress(file: ApprovalFile, input: PressInput, now: Date): { file: ApprovalFile; entry: Approval } | { refusal: PressRefusal } {
  const entry = latest(file, input.id)
  if (!entry) return { refusal: "대기가 없어요" }
  if (entry.version !== input.version) return { refusal: "내용이 바뀌었어요" }
  if (entry.state !== "open") return { refusal: entry.state === "cancelled" ? "코디네이터가 거뒀어요" : "다른 창에서 이미 눌렀어요" }
  if (input.action === "decline" && entry.kind !== "post") return { refusal: "외부 게시만 거절할 수 있어요" }
  if (entry.kind === "command") return { refusal: "직접 실행하는 대기예요" }
  const note = input.action === "approve" ? "" : (input.note ?? "").trim()
  if (input.action === "revise" && !note) return { refusal: "고칠 내용이 비었어요" }
  const pressed: Approval = {
    ...entry,
    state: ({ approve: "approved", revise: "revise", decline: "declined" } as const)[input.action],
    closedAt: now.toISOString(),
    press: { action: input.action, terminal: input.terminal, origin: input.origin, at: now.toISOString(), nonce: input.nonce },
    note: note || null,
  }
  return { file: { ...file, entries: file.entries.map((e) => (e === entry ? pressed : e)) }, entry: pressed }
}

// 신호를 보내지 못했을 때 누름 기록을 지운다. 그 사이 다른 쓰기가 같은 기록을 바꿨으면 건드리지 않는다.
export function revertPress(file: ApprovalFile, id: string, version: number, nonce: string): { file: ApprovalFile } | { skipped: true } {
  const entry = latest(file, id)
  if (!entry || entry.version !== version || entry.press?.nonce !== nonce || entry.declineHandledAt) return { skipped: true }
  if (entry.state !== "approved" && entry.state !== "revise" && entry.state !== "declined") return { skipped: true }
  return { file: { ...file, entries: file.entries.map((e) => (e === entry ? { ...e, state: "open", closedAt: null, press: null, note: null } : e)) } }
}

export const DECLINE_SUBJECT = /^DECLINED [A-Za-z0-9][A-Za-z0-9._-]* [1-9]\d*$/

export function signalMatches(payload: Record<string, unknown>, entry: Approval): boolean {
  return (
    entry.press?.action === "approve" &&
    payload.source === "board-approval" &&
    payload.action === "approve" &&
    payload.id === entry.id &&
    payload.version === entry.version &&
    payload.nonce === entry.press.nonce
  )
}

export function waitedText(createdAt: string, now: Date): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - Date.parse(createdAt)) / 60000))
  return minutes >= 1440 ? `${Math.floor(minutes / 1440)}일` : minutes >= 60 ? `${Math.floor(minutes / 60)}시간` : `${minutes}분`
}

export function formatLine(entry: Approval, now: Date, full: boolean): string {
  const detail = entry.state === "open" ? waitedText(entry.createdAt, now) : full ? `${entry.state} v${entry.version}` : ""
  const title = entry.title.replace(/[\r\n]+/g, " ")
  const urls = (entry.links ?? []).filter(httpsLink)
  return `APPROVAL ${entry.id} ${entry.kind} ${detail} ${title}${urls.length ? ` ${urls.join(" ")}` : ""}`
}
