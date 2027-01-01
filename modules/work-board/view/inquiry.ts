// Claude Code와 Orca가 함께 쓰는 상태 문의 판정이다. 파일 읽기, 잠금, 기록과 전달은 호출자가 맡는다.
// 창은 token만 돌려준다. 나머지는 신뢰한 원본에서 다시 읽으며 경로나 명령, 본문을 입력으로 받지 않는다.
export type InquirySubject =
  | { kind: "pr"; number: number }
  | { kind: "wait"; number: number; reasonId: string }
  | { kind: "item"; id: string; created: string }
  | { kind: "worker"; dispatch: string }
  | { kind: "warning"; source: string; cause: string; number?: number }
  | { kind: "schedule" | "session"; id: string }

// source와 owner는 실경로·장치·파일 번호로 만든 저장소 지문이다. 선택 키나 표시명이 아니다.
export type InquiryScope = { source: string; owner: string; subject: InquirySubject }
export type InquirySnapshot = InquiryScope & {
  selection: string // 창, 작업 공간과 선택 세대
  version: string // 현재 원본과 소속을 확인한 버전
  sourceAllowed: boolean
  ownerAllowed: boolean
  mainOwner: string // 메인 목록을 실제로 조회한 저장소 지문
  mains: readonly string[] // owner에서 검증된 메인만
}

export type InquiryTicket = {
  token: string
  selection: string
  version: string
  topic: string
  main: string
  previous: number // 클릭 시점의 마지막 종결 번호. 첫 문의는 0
}

export type InquiryReceipt = {
  toRun: string
  topic: string
  previous: number
  number: number
  version: number
  state: "reserved" | "uncertain" | "delivered" | "closed"
}

type Decision =
  | { kind: "blocked"; reason: "input" | "access" | "changed" | "main" | "history" }
  | { kind: "existing"; receipt: InquiryReceipt }
  | { kind: "create"; owner: string; main: string; topic: string; previous: number }

const present = (s: string) => typeof s === "string" && s.trim().length > 0
const positive = (n: number) => Number.isSafeInteger(n) && n > 0

// 브리지의 확인 요청 전용 입력만 받는다. 토큰은 해당 창에서 발급한 표에서 찾는다.
export function inquiryToken(data: unknown): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length !== 1 || !Object.hasOwn(data, "token")) return null
  const token = (data as { token: unknown }).token
  return typeof token === "string" && /^[A-Za-z0-9_-]{22,128}$/.test(token) ? token : null
}

// 같은 이름이나 같은 PR 번호만으로 대상을 합치지 않는다. 직렬화 순서는 입력 객체 키 순서와 무관하다.
export function inquiryTopic({ source, owner, subject: s }: InquiryScope): string | null {
  if (!present(source) || !present(owner) || !s) return null
  const key = (...parts: (string | number)[]) => JSON.stringify([source, owner, s.kind, ...parts])
  switch (s.kind) {
    case "pr":
      return positive(s.number) ? key(s.number) : null
    case "wait":
      return positive(s.number) && present(s.reasonId) ? key(s.number, s.reasonId) : null
    case "item":
      return present(s.id) && present(s.created) ? key(s.id, s.created) : null
    case "worker":
      return present(s.dispatch) ? key(s.dispatch) : null
    case "warning":
      if (!present(s.source) || !present(s.cause)) return null
      if (s.number === undefined) return key(s.source, s.cause)
      return positive(s.number) ? key(s.source, s.cause, s.number) : null
    case "schedule":
    case "session":
      return present(s.id) ? key(s.id) : null
    default:
      return null
  }
}

function checkTarget(ticket: InquiryTicket, now: InquirySnapshot | null): Extract<Decision, { kind: "blocked" }> | null {
  if (!now || now.sourceAllowed !== true || now.ownerAllowed !== true) return { kind: "blocked", reason: "access" }
  if (!present(ticket.topic) || inquiryTopic(now) !== ticket.topic || !present(ticket.selection) || now.selection !== ticket.selection || !present(ticket.version) || now.version !== ticket.version)
    return { kind: "blocked", reason: "changed" }
  if (now.mainOwner !== now.owner || !present(ticket.main) || !Array.isArray(now.mains) || now.mains.length !== 1 || now.mains[0] !== ticket.main) return { kind: "blocked", reason: "main" }
  return null
}

// 화면에 토큰을 내보내기 전에 서버가 보관할 불변 값만 복사한다.
export function issueInquiryTicket(token: string, now: InquirySnapshot | null, previous: number): InquiryTicket | null {
  if (!now || !inquiryToken({ token }) || !Number.isSafeInteger(previous) || previous < 0) return null
  const topic = inquiryTopic(now)
  if (!topic || !Array.isArray(now.mains)) return null
  const ticket = { token, topic, previous, main: now.mains[0], selection: now.selection, version: now.version }
  return checkTarget(ticket, now) ? null : ticket
}

function valid(r: InquiryReceipt) {
  return (
    present(r.toRun) &&
    present(r.topic) &&
    positive(r.number) &&
    positive(r.version) &&
    Number.isSafeInteger(r.previous) &&
    r.previous >= 0 &&
    r.previous < r.number &&
    ["reserved", "uncertain", "delivered", "closed"].includes(r.state)
  )
}

// 받는 저장소의 번호 잠금 안에서 호출한다. 이력이 비었음과 조회 실패(null)를 구분한다.
// 해당 문의의 종결 이력도 포함한다. 늦은 클릭은 뒤에 생긴 다른 문의로 연결하지 않는다.
export function decideInquiry(input: unknown, ticket: InquiryTicket | null, now: InquirySnapshot | null, history: readonly InquiryReceipt[] | null): Decision {
  const token = inquiryToken(input)
  if (!token || !ticket || token !== ticket.token || !Number.isSafeInteger(ticket.previous) || ticket.previous < 0) return { kind: "blocked", reason: "input" }
  const error = checkTarget(ticket, now)
  if (error) return error
  const invalid = { kind: "blocked", reason: "history" } as const
  if (!now || !Array.isArray(history) || history.some((r) => !r || !valid(r)) || new Set(history.map((r) => r.number)).size !== history.length) return invalid
  const rows = history.filter((r: InquiryReceipt) => r.topic === ticket.topic).sort((a, b) => a.number - b.number)
  let previous = 0
  let replay: InquiryReceipt | undefined
  for (const row of rows) {
    if (row.previous !== previous) return invalid
    if (row.previous === ticket.previous) replay = row
    if (row.state !== "closed" && row !== rows.at(-1)) return invalid
    previous = row.number
  }
  if (replay) return { kind: "existing", receipt: replay }
  if (ticket.previous !== previous || (rows.length && rows.at(-1)?.state !== "closed")) return invalid
  return { kind: "create", owner: now.owner, main: ticket.main, topic: ticket.topic, previous }
}

// 요청 잠금 안에서 최초 발송 직전 다시 검사한다. 발송 여부가 모호한 건은 조회만 한다.
export function canDeliverInquiry(ticket: InquiryTicket, now: InquirySnapshot | null, receipt: InquiryReceipt, number: number): boolean {
  return (
    valid(receipt) &&
    receipt.toRun === ticket.main &&
    receipt.state === "reserved" &&
    receipt.number === number &&
    receipt.topic === ticket.topic &&
    receipt.previous === ticket.previous &&
    !checkTarget(ticket, now)
  )
}

// 수신처와 번호가 같아도 과거 버전이거나 다른 발신 저장소의 답이면 반영하지 않는다.
export function newerInquiryReply(current: InquiryReceipt, next: InquiryReceipt): boolean {
  return (
    valid(current) &&
    valid(next) &&
    current.toRun === next.toRun &&
    next.state === "closed" &&
    current.topic === next.topic &&
    current.number === next.number &&
    current.previous === next.previous &&
    next.version > current.version
  )
}

export type InquiryRow = {
  context?: string
  token?: string
  action?: "ask" | "retry" | "check"
  text?: string
  receipt?: InquiryReceipt
}
export type Inquiries = Record<string, InquiryRow>
export const inquiryKey = (...parts: unknown[]) => JSON.stringify(parts)

// 원본이 사라진 문의만 기존 요청 옆에 표시한다. 같은 번호의 다른 저장소나 동명 카드를 합치지 않는다.
export function detachedInquiries(rows?: Inquiries) {
  return Object.keys(rows ?? {}).filter((key) => key.startsWith('["receipt",'))
}

export const sessionOnly = "이 예약은 세션 안에서만 확인할 수 있습니다."
export const unavailableInquiry = "원본이나 담당 메인을 확인할 수 없습니다."
export const changedInquiry = "대상이나 담당 메인이 바뀌었습니다. 새로고침 후 다시 확인해 주세요."

// 이력의 상태에 따라 버튼을 하나만 제공한다. 일반 입력과 승인 상태는 공유하지 않는다.
export function inquiryControl(row: InquiryRow | undefined, busy = false, failure = "") {
  if (busy) return { text: "접수를 확인하고 있습니다." }
  const text = failure || row?.text || (!row ? unavailableInquiry : "")
  if (!row?.token || !row.action) return { text }
  const label = { ask: "확인 요청", retry: "다시 보내기", check: "수신 확인" }[row.action]
  return { text, label: row.context ? row.context + " · " + label : label, input: { token: row.token } }
}

export function inquiryWindow() {
  const last = new Map<string, InquiryRow>()
  const pending = new Set<string>()
  const errors = new Map<string, string>()
  function control(key: string, row: InquiryRow | undefined) {
    const old = last.get(key)
    const a = old?.receipt,
      b = row?.receipt
    if (a && b && a.topic === b.topic && a.number === b.number && (a.version > b.version || (b.state === "closed" && a.state !== "closed" && !newerInquiryReply(a, b)))) row = old
    if (old?.token !== row?.token || row?.receipt) errors.delete(key)
    if (row) last.set(key, row)
    else last.delete(key)
    return inquiryControl(row, pending.has(key), errors.get(key))
  }
  async function send(key: string, input: { token: string }, submit: (input: { token: string }) => Promise<boolean>, refresh: () => Promise<void>, draw: () => void) {
    if (pending.has(key) || last.get(key)?.token !== input.token) return
    pending.add(key)
    errors.delete(key)
    draw()
    try {
      if (!(await submit(input))) errors.set(key, changedInquiry)
    } catch {
      errors.set(key, "접수 여부를 확인하지 못했습니다. 내역을 다시 확인해 주세요.")
    } finally {
      try {
        await refresh()
      } finally {
        pending.delete(key)
        draw()
      }
    }
  }
  return { control, send }
}
