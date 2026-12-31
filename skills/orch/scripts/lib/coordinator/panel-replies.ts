import { readdirSync } from "node:fs"
import type { Reply, ReplyReceipt } from "../../../../../modules/work-board/selection.ts"
import { hash } from "../../core/decisions.ts"
import { payloadOf, recipientOf } from "../../core/message-fields.ts"
import { checked } from "../../dashboard/board-data/plan.ts"
import { savedText, saveText } from "../fs.ts"
import { orcaJson } from "../orca.ts"
import { withOwnerLock } from "../owner-lock.ts"
import { orchDir } from "../paths.ts"
import { stateFile } from "../state-layout.ts"
import { noticeOutcome } from "./notice-transport.ts"
import { parsePanelReply, type PanelReply } from "./panel-replies.schema.ts"

const source = "board-reply"

export function originOf(root: string, run: string) {
  return hash([root, run])
}

function receipt({ id, attempt, card, state, reason }: PanelReply): ReplyReceipt {
  return { id, attempt, card, state, ...(reason ? { reason } : {}) }
}

function payload(root: string, row: PanelReply) {
  return { source, repo: root, question: row.card.id, version: row.card.version, delivery_id: row.id, attempt: row.attempt }
}

function received(root: string, row: PanelReply) {
  const result = orcaJson<{ messages?: unknown }>(["orchestration", "check", "--run", row.run, "--all", "--types", "status"], { timeoutMs: 10000 })
  if (!result.ok || !Array.isArray(result.data?.messages)) return false
  const expected = payload(root, row)
  return result.data.messages.some((m) => {
    if (!m || typeof m !== "object" || (m.run_id && m.run_id !== row.run) || (m.type && m.type !== "status") || recipientOf(m) !== "run:" + row.run) return false
    const data = payloadOf(m)
    return Object.entries(expected).every(([key, value]) => data[key] === value)
  })
}

function folder(root: string, ...names: string[]) {
  if (orchDir(root) !== orchDir(root, "")) throw new Error("다른 저장소의 작업 폴더입니다")
  const file = stateFile(root, "decision-pending", "panel-replies", ...names)
  file.read((name) => checked(root, name, !names.length))
  return file
}

// 질문 번호가 같아도 Run이 다르면 다른 질문이다. 카드 교체로 잠금이 갈라지지 않게 버전은 키에서 뺀다.
function nameOf(origin: string, id: string) {
  return hash([origin, id]) + ".json"
}

function readReply(root: string, name: string) {
  const text = savedText(folder(root, name))
  if (text === null) return null
  const row = parsePanelReply(JSON.parse(text))
  if (row.card.origin !== originOf(root, row.run) || nameOf(row.card.origin, row.card.id) !== name) throw new Error("답변 대상이 다릅니다")
  return row
}

function locked<T>(root: string, name: string, work: (prior: PanelReply | null, save: (row: PanelReply) => ReplyReceipt) => T) {
  const file = folder(root, name)
  return withOwnerLock(file.beside(".lock"), () => {
    const save = (row: PanelReply) => {
      saveText(file, JSON.stringify(row))
      return receipt(row)
    }
    const row = readReply(root, name)
    if (!row) return work(null, save)
    if (row.state === "checking" && received(root, row)) {
      row.state = "delivered"
      save(row)
    }
    return work(row, save)
  })
}

export function replyHistory(root: string, reconcile = true) {
  const names = folder(root).read((dir) => (checked(root, dir, true) ? readdirSync(dir) : []))
  return names
    .filter((n) => /^[a-f0-9]{64}\.json$/.test(n))
    .flatMap((name) => {
      const row = readReply(root, name)
      if (!row) return []
      if (!reconcile || row.state !== "checking") return [receipt(row)]
      return locked(root, name, (prior) => (prior ? [receipt(prior)] : []))
    })
}

export function deliverReply(root: string, run: string, input: Reply, open: () => boolean) {
  const { card, id, body } = input
  const digest = hash(body)
  return locked(root, nameOf(card.origin, card.id), (prior, save) => {
    // 확정 실패 후 같은 번호를 복구한 경우에만 새 카드와 본문을 다시 확인한다.
    if (prior && (prior.state !== "failed" || prior.id !== id)) {
      if (prior.card.version !== card.version || prior.digest !== digest) return { ok: false, kind: "conflict" } as const
      return { ok: true, receipt: receipt(prior) } as const
    }
    if (!open()) return { ok: false, kind: "closed" } as const
    const row: PanelReply = { run, card, attempt: input.attempt, id: prior?.id ?? id, digest, state: "checking" }
    save(row)
    const delivery = orcaJson<Record<string, unknown>>([
      "orchestration",
      "send",
      "--to",
      "run:" + run,
      "--type",
      "status",
      "--subject",
      "작업보드 질문 답변 " + card.id,
      "--body",
      body,
      "--payload",
      JSON.stringify(payload(root, row)),
    ])
    const sent = noticeOutcome(delivery)
    if (sent.ok) row.state = "delivered"
    else if (!sent.unconfirmed || (!delivery.ok && delivery.notRun)) {
      row.state = "failed"
      row.reason = "반장이 답변을 받지 못했습니다. 답변을 확인한 뒤 다시 시도하세요."
    }
    return { ok: true, receipt: save(row) } as const
  })
}
