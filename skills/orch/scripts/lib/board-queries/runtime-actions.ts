import { createHash } from "node:crypto"
import type { Action, Command, Outcome } from "../../../../../modules/work-board/panel.ts"
import { validNumber } from "../coordinator/panel-replies.schema.ts"
import type { runtimeRepos, RuntimeTarget } from "./runtime-repos.ts"

type Job = { digest: string; state: Outcome; expires: number }
type Execute = (target: RuntimeTarget, action: Action) => Promise<Outcome>

function valid(action: Action) {
  const { verb, input } = action
  if (!input || typeof input.key !== "string" || typeof input.version !== "string" || typeof input.id !== "string") return false
  if (Object.keys(action).length !== (verb === "open" && action.agent !== undefined ? 3 : 2)) return false
  switch (action.verb) {
    case "sync":
      return Object.keys(input).length === 3 && validNumber(input.id)
    case "retry":
      return Object.keys(input).length === 4 && validNumber(input.id) && typeof action.input.delivery === "string" && action.input.delivery.startsWith("panel-")
    case "reply":
      return (
        validNumber(action.input.attempt) &&
        validNumber(input.id) &&
        Object.keys(input).length === 6 &&
        !!action.input.card &&
        Object.keys(action.input.card).length === 4 &&
        typeof action.input.body === "string" &&
        !!action.input.body.trim() &&
        !action.input.body.includes("\0")
      )
    case "open":
    case "send":
      return (
        (action.verb === "send" || action.agent === undefined || action.agent === "claude" || action.agent === "codex") &&
        Object.keys(input).length === 4 &&
        typeof action.input.body === "string" &&
        !!action.input.body.trim() &&
        input.id.startsWith("panel-" + input.key + "-") &&
        validNumber(input.id.slice(input.key.length + 7))
      )
    default:
      return false
  }
}

// 패널별로 본문 대신 지문과 처리 상태만 둔다. 응답 유실 뒤에도 같은 번호로 조회한다.
export function panelActions(repos: ReturnType<typeof runtimeRepos>, execute: Execute, notify: (panel: string) => void) {
  const jobs = new Map<string, Job>()
  const syncing = new Map<string, Promise<Outcome>>()
  async function run(action: Action): Promise<Outcome> {
    const found = await repos.resolve(action.input)
    if (!found.ok) return found.kind
    const target = found.target
    if (action.verb !== "sync") return execute(target, action)
    const prior = syncing.get(target.root)
    if (prior) return prior
    const next = execute(target, action).finally(() => syncing.delete(target.root))
    syncing.set(target.root, next)
    return next
  }

  return (panel: string, command: Command): Outcome => {
    if (!command || typeof command !== "object" || Buffer.byteLength(JSON.stringify(command)) > 65536) return "invalid"
    for (const [key, job] of jobs) if (job.expires < Date.now()) jobs.delete(key)
    if ("id" in command) {
      if (typeof command.id !== "string" || Object.keys(command).length !== 2) return "invalid"
      const key = JSON.stringify([panel, command.id])
      const job = jobs.get(key)
      if (command.verb === "status") return job?.state ?? "missing"
      if (command.verb !== "cancel") return "invalid"
      if (job && (job.state === "consent" || job.state === "agent")) jobs.delete(key)
      return "missing"
    }
    if (!valid(command)) return "invalid"
    const id = command.verb === "reply" ? command.input.attempt : command.input.id
    const key = JSON.stringify([panel, id])
    const prior = jobs.get(key)
    const digest = createHash("sha256").update(JSON.stringify(command.input)).digest("hex")
    if (prior && prior.digest !== digest) return "conflict"
    if (prior && (command.verb !== "open" || !["consent", "agent"].includes(prior.state))) return prior.state
    if (command.verb === "open" && !prior) return "missing"
    const job: Job = { digest, state: "running", expires: Infinity }
    jobs.set(key, job)
    void run(command)
      .catch(() => "uncertain" as const)
      .then((result) => {
        job.state = result
        job.expires = Date.now() + 30 * 60 * 1000
        notify(panel)
      })
    return "running"
  }
}
