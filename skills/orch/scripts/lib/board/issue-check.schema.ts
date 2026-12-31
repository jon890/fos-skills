// store/board/issue-conditions.json 의 형식. 읽고 쓰는 곳은 lib/board/issue-check.ts 이고, 보드 새로 고침의 회차 잠금 안에서만 쓴다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/board/issue-conditions.json",
  summary: "이슈의 조건으로 닫기를 시작해도 된다는 사용자의 첫 답과, 이슈 본문의 체크를 넣고 뺀 기록, 완료 댓글과 닫기, 다시 열기 기록, 덮은 글을 되살린 개정, 고치는 동안 단 짧은 맡음 댓글을 적는다.",
  cleanup: "바꾼 기록은 되돌리기에, 되살린 개정은 체크를 뺀 때를 셀 때 쓰므로 지우지 않는다. 보내지 못한 것으로 확인한 기록과 지운 짧은 맡음은 다음 회차가 뺀다.",
}

// 사용자가 닫을 목록을 보고 답한 때와 그 목록의 번호. except 는 빼 달라고 한 이슈의 열쇠다. 이 칸이 없으면 이슈를 바꾸지 않는다
export type Start = { at: string; list: string; except: string[]; reported?: boolean }

// 체크를 넣거나 뺄 조건. detail 은 조건 아래에 단 설명의 원문이고, 글이나 설명이 달라졌으면 건드리지 않는다. prs 는 근거 PR 이다
export type Mark = { text: string; detail?: string; prs: number[] }

// 본문을 한 번 보낸 일. after 는 보내기 전의 마지막 개정이고, 한 번도 고치지 않은 이슈면 null 이다. before 는 그때 본문의 해시, sent 는 보낸 본문의 해시다.
// texts 는 그때 바꾼 조건의 글이다. accepted 는 GitHub 가 받았다고 답한 것이고, lost 는 보냈지만 답을 받지 못한 것이다
export type Attempt = { after: string | null; before: string; sent: string; at: string; texts: string[]; accepted?: true; lost?: true }

// again 은 사람의 글을 덮어 그 글에 체크만 다시 넣어 보낸 일이다
export type Write = Attempt & { checked: boolean; again?: Attempt }

// writing 체크를 넣는 중, done 넣었다, undoing 되돌리는 중, undone 되돌렸다. 중간에 끊기면 write 를 보고 이어 간다
export type CheckRecord = {
  id: string
  issue: string
  url: string
  state: "writing" | "done" | "undoing" | "undone"
  at: string
  marks: Mark[]
  // 체크와 같은 회차에 닫을 예정이었으면 끊긴 뒤에도 같은 번호를 쓴다
  pendingClose?: boolean
  // 완료 댓글을 보내기 전에 표지와 근거를 남긴다. 응답을 놓치면 같은 표지를 찾고, 닫거나 다시 연 뒤에만 각 단계를 마친다
  close?: {
    token: string
    login: string
    reopened: string | null
    snapshot: string
    body: string
    evidence?: Mark[]
    comment?: number
    sent?: boolean
    // 완료 댓글과 별개로 닫기 요청을 보내기 직전에 기록한다.
    requested?: true
    closed?: string
    cancelled?: boolean
    opened?: boolean
    reverted?: boolean
    manual?: boolean
  }
  // 체크를 넣은 우리 개정의 id. 이 뒤에 빠졌다가 다시 들어간 체크는 사람의 것으로 본다
  edit?: string
  write?: Write
  // 사람의 글이 가려졌을 수 있다는 알림. told 면 메인 세션이 받았거나 되돌리기가 화면에 냈다. told 가 없으면 지우지 않는다.
  // sent 는 메인 세션에 보냈지만 도착을 모르는 것이다. 다시 보내지 않고, 되돌리기를 부르면 화면에 낸다
  alert?: { text: string; told?: true; sent?: true }
  undoneAt?: string
  // 되돌릴 때 빼지 않은 조건과 그 이유. 화면에 낼 줄 그대로다
  left?: string[]
}

// 이슈를 고치는 동안 단 맡음 댓글. 댓글을 달기 전에 token 을 적고, 단 뒤 댓글 번호를 적는다
export type ShortClaim = { token: string; url: string; comment?: number; at: string }

export type Checks = {
  start?: Start
  records: CheckRecord[]
  // 열쇠는 이슈의 열쇠(<owner>/<repo>#<번호>)다
  claims: Record<string, ShortClaim>
  // 이슈를 맡은 다른 인스턴스에 이미 알린 것. 값은 맡은 쪽과 채울 조건의 해시다
  told: Record<string, string>
  // 체크를 넣다 덮은 사람의 글을 되살린 개정의 id. 그 개정에서 빠진 체크는 사람이 뺀 것으로 세지 않는다
  restored: string[]
}

const text = (value: unknown): value is string => typeof value === "string" && value !== ""

const attempt = (one: unknown): boolean =>
  isObject(one) && (one.after === null || text(one.after)) && text(one.before) && text(one.sent) && text(one.at) && Array.isArray(one.texts) && one.texts.every(text)

// 형식이 틀리면 던진다. 빈 값으로 읽으면 되돌릴 기록과 끊긴 쓰기를 잃는다
export function parseChecks(value: unknown): Checks {
  const broken = () => new Error("조건 기록 issue-conditions.json 의 형식이 틀렸다")
  if (!isObject(value) || !Array.isArray(value.records) || !isObject(value.claims) || !isObject(value.told)) throw broken()
  const { start } = value
  if (start !== undefined && !(isObject(start) && text(start.at) && text(start.list) && Array.isArray(start.except) && start.except.every(text))) throw broken()
  for (const one of value.records) {
    if (!isObject(one) || !text(one.id) || !text(one.issue) || !text(one.url) || !["writing", "done", "undoing", "undone"].includes(one.state as string) || !Array.isArray(one.marks)) throw broken()
    if (!one.marks.every((mark) => isObject(mark) && text(mark.text) && Array.isArray(mark.prs))) throw broken()
    const c = one.close
    if (
      c !== undefined &&
      !(isObject(c) && (c.requested === undefined || c.requested === true) && text(c.token) && text(c.login) && text(c.snapshot) && text(c.body) && (c.reopened === null || text(c.reopened)))
    )
      throw broken()
    const busy = one.state === "writing" || one.state === "undoing"
    if (busy !== (one.write !== undefined) || (busy && !attempt(one.write))) throw broken()
  }
  if (!Object.values(value.claims).every((one) => isObject(one) && text(one.token) && text(one.url) && text(one.at))) throw broken()
  if (value.restored !== undefined && !(Array.isArray(value.restored) && value.restored.every(text))) throw broken()
  const checks = value as Checks
  return { ...checks, restored: checks.restored ?? [] }
}
