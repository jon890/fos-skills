// store/board/approvals.json 의 형식. 상태를 바꾸는 규칙은 core/approvals.ts, 읽고 쓰는 곳은 lib/board/approvals.ts 다. 보드 창도 이 파일을 읽는다.
// 저장소의 모든 Run 이 함께 쓴다. `finish.board` 가 다른 루트의 보드를 가리키는 저장소는 그 루트의 파일을 쓴다(lib/board/board-file.ts 의 approvalRoot).
// 설계: docs/features/board/board-approval/design.md 「저장 꼴」.
// 잠금 approvals.json.lock 은 docs/adr/029-board-write-lock.md 의 withFileLock 규약을 쓴다. 쓰기를 끝내면 풀고, 30초 넘은 잠금은 넘겨받는다.
import { isObject } from "./json.ts"

export const STORED = {
  path: "store/board/approvals.json",
  summary: "사용자의 승인을 기다리는 카드와 끝난 카드의 이력을 적는다.",
  cleanup: "쓰기마다 끝난 지 7일이 지난 카드를 지운다. 닫힌 시각이 없는 열린 카드와 마지막 버전 번호는 남긴다.",
}

// 게시(post), 스펙 확인(spec), 사람 단계(step), 실제 환경 변경(real), 명령 실행(command)
export type ApprovalKind = "post" | "spec" | "step" | "real" | "command"
export const KINDS = ["post", "spec", "step", "real", "command"]

// open(열림), approved(승인, 아직 안 씀), used(사용함), revise(고쳐 달라), declined(보내지 않음), cancelled(취소), replaced(새 버전으로 바뀜).
// declined 는 거절 이력이고 post 카드만 이 상태가 된다. 이전 번들은 declined 를 읽지 못한다
export type ApprovalState = "open" | "approved" | "used" | "revise" | "declined" | "cancelled" | "replaced"
const STATES = ["open", "approved", "used", "revise", "declined", "cancelled", "replaced"]

// 보드 창에서 누른 버튼. 창이 쓴다
export type Press = {
  action: "approve" | "revise" | "decline"
  // 누른 스크립트의 ORCA_TERMINAL_HANDLE. 없으면 null
  terminal: string | null
  // 누름 이벤트의 출처
  origin: string
  // 누른 시각
  at: string
  // 누를 때 만든 값. 신호에도 실어 check 가 이 값으로 메시지를 찾는다
  nonce: string
}

export type Snapshot = {
  version: number
  directory: string
  sha256: string
  markdown: boolean
  sourceSha?: string
}

export type Preview = {
  // 기존 check는 아래 경로를 계속 검사한다. 비교용 사본은 직전 카드가 정리돼도 한 단계까지만 남긴다.
  archive?: { home: string; current: Snapshot; previous: Snapshot | null | "missing" }

  // 보여 줄 파일의 절대경로와 내용 해시. Markdown 원문을 HTML 로 바꿔 보이는 카드는 HTML 이다
  path: string
  sha256: string
  // Markdown 원문. 같은 내용인지는 원문의 해시로 가르고, check 는 둘 다 다시 잰다. HTML 을 만들지 못한 카드는 원문이 path 이고 이 칸이 없다
  source?: { path: string; sha256: string }
}

// 시각은 모두 ISO 8601 UTC 다
export type Approval = {
  // 영문, 숫자, `.`, `_`, `-` 만 쓴다. 같은 id 로 다시 올리면 새 항목이 생기고 버전이 오른다. 열린 카드는 id 마다 하나다
  id: string
  // 올릴 때 매긴 번호. 파일 안에서 겹치지 않는다
  version: number
  kind: ApprovalKind
  title: string
  state: ApprovalState
  // 카드를 올린 Run. 버튼을 누르면 이 Run 으로 신호를 보낸다
  run: string
  // 카드를 올린 터미널. command 카드의 "명령 채우기" 버튼은 이 터미널의 창에만 나오고, 입력란에 명령을 채우기만 한다
  terminal: string | null
  // command 카드는 null
  preview: Preview | null
  // 카드가 붙은 보드 항목 id 와 단계 번호. step 카드는 둘 다 있다
  item: string | null
  step: number | null
  // 승인 뒤 할 일
  then: string | null
  // 승인 뒤 실행할 명령의 앞부분(대상까지)을 낱말로 나눈 것. add --then-run 으로 받는다. Bash 훅(hooks/block-unapproved.ts)이 실행하려는 명령과 견준다. 주지 않은 카드에는 없다
  thenRun?: string[]
  // 위 명령을 실행하려고 이 승인을 쓴 시각. 훅이 적고, 있으면 다시 쓰지 못한다
  ranAt?: string | null
  // real 카드만 채운다. 바꿀 대상, 바꿀 것, 되돌리는 방법
  real: { target: string; change: string; rollback: string } | null
  // command 카드만 채운다
  command: string | null
  // 게시 대상 주소 목록. https 주소만 받는다. 칸이 없는 옛 기록은 빈 목록으로 읽는다
  links: string[]
  createdAt: string
  // 닫힌 시각. approved, revise, declined 는 누른 시각이고 used 는 check 를 통과한 시각이다. 지우는 7일을 이 시각부터 센다
  closedAt: string | null
  // 코디네이터가 거절을 마무리한 시각. 옛 기록과 아직 처리하지 않은 기록에는 없다
  declineHandledAt?: string | null
  // 누르지 않았으면 null
  press: Press | null
  // 고쳐 달라고 적은 글이나 고른 사람만 적는 거절 이유. 비었으면 null
  note: string | null
  // 취소한 이유. 미리보기 정리가 `cleanup.folder_days` 를 지난 approved, revise 카드를 닫으면 cancelled 와 `expired` 를 쓰고 closedAt 은 그대로 둔다
  reason: string | null
}

export type ApprovalFile = {
  // 마지막으로 매긴 버전. 올릴 때마다 1 늘리고, 카드를 지워도 줄이지 않아 같은 id 로 다시 올려도 버전이 겹치지 않는다.
  // 깨진 파일을 옮기고 새로 시작할 때는 그때의 시각(ms)에서 시작한다
  seq: number
  entries: Approval[]
}

export function emptyFile(): ApprovalFile {
  return { seq: 0, entries: [] }
}

export const text = (v: unknown): v is string => typeof v === "string" && v.trim() !== ""
export const positive = (v: unknown) => Number.isSafeInteger(v) && Number(v) > 0
const nullableText = (v: unknown) => v === null || typeof v === "string"
const date = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v))
const linkList = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((item) => typeof item === "string"))

function isApproval(v: unknown): v is Approval {
  if (!isObject(v)) return false
  return (
    text(v.id) &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v.id) &&
    positive(v.version) &&
    KINDS.includes(String(v.kind)) &&
    STATES.includes(String(v.state)) &&
    text(v.title) &&
    text(v.run) &&
    ["terminal", "item", "then", "command", "note", "reason"].every((k) => nullableText(v[k])) &&
    (v.step === null || positive(v.step)) &&
    date(v.createdAt) &&
    (v.closedAt === null || date(v.closedAt)) &&
    (v.declineHandledAt == null || date(v.declineHandledAt)) &&
    (v.thenRun === undefined || (Array.isArray(v.thenRun) && v.thenRun.length > 0 && v.thenRun.every((word) => typeof word === "string"))) &&
    (v.ranAt == null || date(v.ranAt)) &&
    (v.state !== "declined" || (v.kind === "post" && date(v.closedAt) && isObject(v.press) && v.press.action === "decline")) &&
    (v.preview === null ||
      (isObject(v.preview) &&
        text(v.preview.path) &&
        text(v.preview.sha256) &&
        (v.preview.source === undefined || (isObject(v.preview.source) && text(v.preview.source.path) && text(v.preview.source.sha256))))) &&
    (v.real === null || (isObject(v.real) && ["target", "change", "rollback"].every((k) => text((v.real as Record<string, unknown>)[k])))) &&
    (v.press === null ||
      (isObject(v.press) && ["approve", "revise", "decline"].includes(String(v.press.action)) && nullableText(v.press.terminal) && text(v.press.origin) && date(v.press.at) && text(v.press.nonce))) &&
    linkList(v.links)
  )
}

// 읽은 글을 바꾼다. 빈 글은 빈 파일이다. JSON 이 아니거나, 칸이 하나라도 틀리거나, 버전이나 열린 카드가 겹치면 던진다
export function parseFile(source: string): ApprovalFile {
  if (!source.trim()) return emptyFile()
  const v: unknown = JSON.parse(source)
  if (!isObject(v) || !Number.isSafeInteger(v.seq) || Number(v.seq) < 0 || !Array.isArray(v.entries) || !v.entries.every(isApproval)) throw new Error("승인 파일 꼴이 틀리다")
  const versions = new Set<number>()
  const opens = new Set<string>()
  for (const entry of v.entries) {
    if (entry.version > Number(v.seq) || versions.has(entry.version) || (entry.state === "open" && opens.has(entry.id))) throw new Error("승인 파일 버전이나 열린 대기가 겹친다")
    versions.add(entry.version)
    if (entry.state === "open") opens.add(entry.id)
  }
  // 링크 칸이 없는 옛 파일은 빈 배열로 읽는다. 새 기록은 applyAdd 가 칸을 항상 남긴다.
  return { seq: Number(v.seq), entries: (v.entries as Approval[]).map((entry) => ({ ...entry, links: entry.links ?? [] })) }
}
