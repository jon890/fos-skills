import type { SelectionError, Submission, Reply, ReplyReceipt, Question } from "./selection.ts"

export type Line = {
  inquiry?: string
  label: string
  tone: "accent" | "warning" | "success" | "danger" | "neutral"
  title: string
  detail?: string
  card?: Question
  approval?: ApprovalView
  url?: string
  decisionId?: string
  blocked?: boolean
  pendingDelivery?: boolean
  retry?: string
  item?: string
}
export type Results = {
  requests?: string[]
  replies?: ReplyReceipt[]
  sync?: { startedAt?: number; line: Line; running: boolean; failed: boolean }
  history: Line[]
  sources: Record<string, string | null>
}
export type OpenPull = Line & { number: number; failedCheck?: boolean; author: string; pending: number; status: import("./view/sections.ts").Status }
export type BoardView = Results & {
  inquiries?: import("./view/inquiry.ts").Inquiries
  gaps?: import("./view/index.ts").LookupGap[]
  loose?: { name: string; working: boolean; answering: boolean }[]
  cloud?: { counts: string[]; rows: Line[] }
  pulls?: OpenPull[]
  schedules?: (import("../../types/index.d.ts").BoardSchedule & { source?: "orca"; timezone?: string })[]
  attention: Line[]
  cards?: import("./view/index.ts").CardData[]
  fingerprint?: string
  causes?: string[]
}
export type Ref = { key: string; version: string }
export type Query = ({ part: "list" } | { part: "results" | "board" | "saved"; repo: Ref }) & { cursor: string | null; version: string | null }
export type Action =
  | { verb: "send"; input: Submission }
  | { verb: "open"; input: Submission; agent?: "claude" | "codex" }
  | { verb: "reply"; input: Reply }
  | { verb: "sync"; input: Ref & { id: string } }
  | { verb: "retry"; input: Ref & { id: string; delivery: string } }
export type Command = Action | { verb: "status" | "cancel"; id: string }
export type Outcome = "openFailed" | "failed" | "running" | "saved" | "consent" | "agent" | "invalid" | "conflict" | "closed" | "uncertain" | SelectionError

export type Answer = { ok: true; version: string; next: string | null; text: string } | { ok: false; kind: SelectionError }

export type ApprovalView = {
  id: string
  version: number
  post: boolean
  real?: { target: string; change: string; rollback: string }
  preview: import("./preview/compare.ts").Comparison
  refusal?: string
}
export type Decision = { repo: Ref; id: string; version: number; action: "approve" | "decline" | "revise"; note: string | null; click: string; first: string | null }
export type Proof = { click: string; token: string }
export type PressResult = { ok: boolean; reason?: string; confirm?: boolean }
