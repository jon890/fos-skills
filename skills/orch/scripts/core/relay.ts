// 사람 없는 원격 인스턴스와 그 기능을 넘긴 맥 사이의 질문 전달 판단이다. 파일과 네트워크를 쓰지 않는다.
// 설계: docs/features/orch/instance-distribution/design.md 의 "질문 전달(PR4)". 기록 읽기와 쓰기는 lib/distribution/relay-records.ts, 흐름은 lib/distribution/relay.ts 가 맡는다.
//
// 메시지: 제목 뒤에 질문 번호(가져오기는 인계 번호)가 온다. 본문 첫 줄 `orch-relay v1`, 이어서 `키: 값` 줄, 본문이 있으면 `---` 뒤에 둔다.
//   [orch 질문] <번호>       원격에서 맥   id, rev, handoff, issue, from, to, kind(decision|confirm|notice), hash        --- 질문 본문
//   [orch 답] <번호>         맥에서 원격   id, rev, from, to, type(answer|followup), hash                              --- 답 본문
//   [orch 받음] <번호>       받은 쪽에서   id, rev, from, to, of(question|answer|closed), result(open|applied|already-closed|stale)
//   [orch 질문 닫힘] <번호>  원격에서 맥   id, from, to, by(session|worker|pull)
//   [orch 가져오기] <인계>   맥에서 원격   id, from, to
//   받음에도 from 과 to 를 둔다. 받는 쪽이 보낸 맥과 받는 맥을 다른 메시지와 같은 방법으로 확인한다.
// 질문 번호: `<받은 인계 번호>-q<순번>`. 순번은 그 인계의 기록 가운데 가장 큰 순번에 1 을 더한다(nextSeq).
// 중복 판정: 번호, 버전, 해시가 모두 같으면 같은 메시지다. 낮은 버전은 stale 이다.
// 다시 보내기: 받음 회신 없이 RETRY_MS 가 지나면 한 번 다시 보내고, 다시 보낸 뒤 RETRY_MS 가 지나면 한 번 알린다(resendAction).

import { createHash } from "node:crypto"
import { decisionProblems, hasPreviewLine } from "./decision-blocks.ts"

export const RETRY_MS = 30 * 60_000
export const RELAY_HEAD = "orch-relay v1"
export const FALLBACK_TEXT = "질문은 원격 인스턴스 세션에서 본다."
export const WAIT_ASKED = "맥에 질문을 전하고 답을 기다린다"
export const WAIT_UNREACHABLE = "맥이 응답하지 않아 답을 기다린다"
export const PULL_SUMMARY = "사용자 요청으로 맥으로 가져온다."

export const RELAY_SUBJECT = {
  question: "[orch 질문]",
  answer: "[orch 답]",
  ack: "[orch 받음]",
  closed: "[orch 질문 닫힘]",
  pull: "[orch 가져오기]",
} as const

export type RelayKind = "decision" | "confirm" | "notice"
export type AnswerType = "answer" | "followup"
export type AckOf = "question" | "answer" | "closed"
export type AckResult = "open" | "applied" | "already-closed" | "stale"
export type ClosedBy = "session" | "worker" | "pull"

export type QuestionMessage = { type: "question"; id: string; rev: number; handoff: string; issue: string; from: string; to: string; kind: RelayKind; hash: string; body: string }
export type AnswerMessage = { type: "answer"; id: string; rev: number; from: string; to: string; answerType: AnswerType; hash: string; body: string }
export type AckMessage = { type: "ack"; id: string; rev: number; from: string; to: string; of: AckOf; result: AckResult }
export type ClosedMessage = { type: "closed"; id: string; from: string; to: string; by: ClosedBy }
export type PullMessage = { type: "pull"; id: string; from: string; to: string }
export type RelayMessage = QuestionMessage | AnswerMessage | AckMessage | ClosedMessage | PullMessage

const HANDOFF_ID = /^ho-\d{14}-[a-z0-9]{1,8}$/
const RELAY_ID = /^(ho-\d{14}-[a-z0-9]{1,8})-q([1-9]\d*)$/
const KINDS: readonly string[] = ["decision", "confirm", "notice"]
const ANSWER_TYPES: readonly string[] = ["answer", "followup"]
const ACK_OF: readonly string[] = ["question", "answer", "closed"]
const ACK_RESULTS: readonly string[] = ["open", "applied", "already-closed", "stale"]
const CLOSED_BY: readonly string[] = ["session", "worker", "pull"]

export function isRelayId(id: string): boolean {
  return RELAY_ID.test(id)
}

export function relayId(handoff: string, seq: number): string {
  return `${handoff}-q${seq}`
}

// 질문 번호의 인계 번호와 순번. 꼴이 아니면 null
export function splitRelayId(id: string): { handoff: string; seq: number } | null {
  const m = RELAY_ID.exec(id)
  return m ? { handoff: m[1], seq: Number(m[2]) } : null
}

// 그 인계의 다음 순번. 기록이 지워지지 않으므로 번호가 다시 쓰이지 않는다
export function nextSeq(ids: string[], handoff: string): number {
  let max = 0
  for (const id of ids) {
    const parts = splitRelayId(id)
    if (parts && parts.handoff === handoff) max = Math.max(max, parts.seq)
  }
  return max + 1
}

// 본문 sha256 의 앞 12자. 줄 끝 공백 차이는 같은 본문으로 본다
export function bodyHash(body: string): string {
  return createHash("sha256")
    .update(body.replace(/[ \t]+$/gm, "").trim(), "utf8")
    .digest("hex")
    .slice(0, 12)
}

export function isRelaySubject(subject: string): boolean {
  const text = subject.trim()
  return Object.values(RELAY_SUBJECT).some((head) => text.startsWith(`${head} `))
}

function head(fields: Array<[string, string | number]>): string[] {
  return [RELAY_HEAD, ...fields.map(([key, value]) => `${key}: ${value}`)]
}

export function formatRelay(m: RelayMessage): { subject: string; body: string } {
  switch (m.type) {
    case "question":
      return {
        subject: `${RELAY_SUBJECT.question} ${m.id}`,
        body: [
          ...head([
            ["id", m.id],
            ["rev", m.rev],
            ["handoff", m.handoff],
            ["issue", m.issue],
            ["from", m.from],
            ["to", m.to],
            ["kind", m.kind],
            ["hash", m.hash],
          ]),
          "---",
          m.body,
        ].join("\n"),
      }
    case "answer":
      return {
        subject: `${RELAY_SUBJECT.answer} ${m.id}`,
        body: [
          ...head([
            ["id", m.id],
            ["rev", m.rev],
            ["from", m.from],
            ["to", m.to],
            ["type", m.answerType],
            ["hash", m.hash],
          ]),
          "---",
          m.body,
        ].join("\n"),
      }
    case "ack":
      return {
        subject: `${RELAY_SUBJECT.ack} ${m.id}`,
        body: head([
          ["id", m.id],
          ["rev", m.rev],
          ["from", m.from],
          ["to", m.to],
          ["of", m.of],
          ["result", m.result],
        ]).join("\n"),
      }
    case "closed":
      return {
        subject: `${RELAY_SUBJECT.closed} ${m.id}`,
        body: head([
          ["id", m.id],
          ["from", m.from],
          ["to", m.to],
          ["by", m.by],
        ]).join("\n"),
      }
    case "pull":
      return {
        subject: `${RELAY_SUBJECT.pull} ${m.id}`,
        body: head([
          ["id", m.id],
          ["from", m.from],
          ["to", m.to],
        ]).join("\n"),
      }
  }
}

function positiveInt(value: string | undefined): number | null {
  return value !== undefined && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null
}

// 틀린 꼴이면 null 이다. 제목의 번호와 본문의 id 가 같아야 한다
export function parseRelay(subject: string, body: string): RelayMessage | null {
  const text = subject.trim()
  const type = (Object.keys(RELAY_SUBJECT) as Array<keyof typeof RELAY_SUBJECT>).find((key) => text.startsWith(`${RELAY_SUBJECT[key]} `))
  if (!type) return null
  const at = body.indexOf("\n---\n")
  const top = at >= 0 ? body.slice(0, at) : body
  const rest = at >= 0 ? body.slice(at + 5) : null
  const lines = top.split("\n")
  if (lines[0] !== RELAY_HEAD) return null
  const f: Record<string, string> = {}
  for (const line of lines.slice(1)) {
    const kv = /^(\w+): (.*)$/.exec(line)
    if (kv) f[kv[1]] = kv[2].trim()
  }
  if (!f.id || text !== `${RELAY_SUBJECT[type]} ${f.id}` || !f.from || !f.to) return null
  if (type === "pull") return HANDOFF_ID.test(f.id) ? { type, id: f.id, from: f.from, to: f.to } : null
  if (!RELAY_ID.test(f.id)) return null
  if (type === "closed") return CLOSED_BY.includes(f.by ?? "") ? { type, id: f.id, from: f.from, to: f.to, by: f.by as ClosedBy } : null
  const rev = positiveInt(f.rev)
  if (rev === null) return null
  if (type === "ack") {
    if (!ACK_OF.includes(f.of ?? "") || !ACK_RESULTS.includes(f.result ?? "")) return null
    return { type, id: f.id, rev, from: f.from, to: f.to, of: f.of as AckOf, result: f.result as AckResult }
  }
  if (rest === null || !/^[0-9a-f]{12}$/.test(f.hash ?? "") || bodyHash(rest) !== f.hash) return null
  if (type === "answer") {
    if (!ANSWER_TYPES.includes(f.type ?? "")) return null
    return { type, id: f.id, rev, from: f.from, to: f.to, answerType: f.type as AnswerType, hash: f.hash, body: rest }
  }
  if (!KINDS.includes(f.kind ?? "") || !HANDOFF_ID.test(f.handoff ?? "") || splitRelayId(f.id)?.handoff !== f.handoff || !f.issue) return null
  return { type, id: f.id, rev, handoff: f.handoff, issue: f.issue, from: f.from, to: f.to, kind: f.kind as RelayKind, hash: f.hash, body: rest }
}

// ---- 받은 메시지의 판정 ----

export type RecordView = { rev: number; hash: string; state: "open" | "answered" | "closed"; answeredBy?: string; answerHash?: string; followupHash?: string }

// 맥이 받은 질문. new 새 기록, revise 같은 번호의 다음 버전, duplicate 같은 메시지(받음만 다시), stale 낮은 버전이나 같은 버전의 다른 본문, closed 닫힌 질문의 새 버전
export type QuestionVerdict = "new" | "newer" | "duplicate" | "stale" | "closed"

export function questionVerdict(record: RecordView | null, m: { rev: number; hash: string }): QuestionVerdict {
  if (!record) return "new"
  if (m.rev < record.rev) return "stale"
  if (m.rev === record.rev) return m.hash === record.hash ? "duplicate" : "stale"
  // 맥이 옛 버전에 답한(answered) 뒤 원격이 더 높은 버전을 보냈다. 원격은 그 답을 버전이 낮아 버렸으므로 다시 연다
  return record.state === "closed" ? "closed" : "newer"
}

// 원격이 받은 답. apply 적용, again 같은 맥 답이 다시 옴(applied 를 다시 보낸다), followup 되물음, followup-again 같은 되물음,
// already-closed 이미 닫혔거나 다른 쪽 답이 먼저 적용됨, stale 지금보다 낮은 버전에 대한 답
export type AnswerVerdict = "apply" | "again" | "followup" | "followup-again" | "already-closed" | "stale"

export function answerVerdict(record: RecordView, m: { rev: number; hash: string; answerType: AnswerType }): AnswerVerdict {
  if (record.state === "answered" && record.answeredBy === "mac" && record.answerHash === m.hash) return "again"
  if (record.state !== "open") return "already-closed"
  if (m.rev < record.rev) return "stale"
  if (m.answerType === "followup") return record.followupHash === m.hash ? "followup-again" : "followup"
  return "apply"
}

// 받음 회신 없이 기다리는 송신의 다음 행동. 보낸 적이 없거나 받음을 받았으면 null
export function resendAction(t: { sentAt: number | null; retriedAt: number | null; ackedAt: number | null; noticedAt: number | null }, now: number): "resend" | "notice" | null {
  if (t.sentAt === null || t.ackedAt !== null) return null
  if (t.retriedAt === null) return now - t.sentAt >= RETRY_MS ? "resend" : null
  if (t.noticedAt === null) return now - t.retriedAt >= RETRY_MS ? "notice" : null
  return null
}

// ---- 보내기 전 질문 검사 ----

// 이 머신의 절대경로와 홈 경로, `file://` 주소. 다른 주소 안의 경로와 `server:/opt/…` 처럼 앞에 영문 머신 이름이 붙은 경로는 보지 않는다
const LOCAL_PATH = /(?:^|[\s(`'"=<「『|]|(?<![\w.-]):)(?:~\/|\/(?:Users|home|tmp|var|private|opt|etc|root|mnt|srv|Volumes)\/)|\bfile:\/\//m

// 질문 본문의 문제. 없으면 빈 목록이다. 비공개 낱말 검사는 부르는 쪽(lib)이 따로 한다
export function askProblems(kind: RelayKind, body: string): string[] {
  const text = body.trim()
  if (!text) return ["질문 본문이 비었다"]
  const problems: string[] = []
  if (hasPreviewLine(text)) problems.push("`시안:` 줄이 있다. 맥은 이 머신의 파일을 읽지 못한다. 시안을 작업 브랜치에 push 하고 GitHub 주소로 바꿔 다시 부른다")
  if (LOCAL_PATH.test(text)) problems.push("본문에 이 머신의 경로가 있다. 맥은 이 머신의 파일을 읽지 못한다. 작업 브랜치에 push 한 문서의 GitHub 주소로 바꾼다")
  if (kind === "decision") problems.push(...decisionProblems(text, { isFile: () => true }).filter((problem) => !problem.includes("시안")))
  if (kind === "confirm" && !/https:\/\/github\.com\/\S+/.test(text)) problems.push("확인 요청 본문에 작업 브랜치에 push 한 문서의 https://github.com/ 주소가 없다")
  return problems
}
