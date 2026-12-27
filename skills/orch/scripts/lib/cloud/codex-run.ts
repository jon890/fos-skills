// 루프가 끝나도 실행기는 살아 있어야 한다. 작업 입력은 파이프로만 받고 원본 이벤트와 오류는 출력하지 않는다.
import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { isObject } from "../../core/json.ts"
import type { CodexThread } from "./codex-thread.schema.ts"
import { failCloud, updateCloudRecord } from "./records.ts"
import { codexDir, type CodexTarget } from "./gate.ts"

export type CodexJob = CodexTarget & { id: string; branch: string; repo: string; prompt: string; model: string; effort: string | null }

export function launchCodex(job: CodexJob): Promise<boolean> {
  return new Promise((resolve) => {
    const start = () => spawn(process.execPath, [fileURLToPath(import.meta.url)], { cwd: job.repo, detached: true, stdio: ["pipe", "ignore", "ignore"] })
    let child: ReturnType<typeof start>
    try {
      child = start()
    } catch {
      resolve(false)
      return
    }
    child.once("error", () => resolve(false))
    child.stdin.on("error", () => {})
    child.once("spawn", () => {
      child.stdin.end(JSON.stringify(job))
      child.unref()
      resolve(true)
    })
  })
}

function answer(text: unknown, job: CodexJob) {
  try {
    const a: unknown = JSON.parse(String(text))
    if (isObject(a) && a.id === job.id && a.branch === job.branch) {
      if (a.result === "done" && typeof a.head === "string" && /^[0-9a-f]{40}$/.test(a.head)) return { result: "done" as const, head: a.head }
      if (a.result === "decision" || a.result === "stopped") return { result: a.result as "decision" | "stopped" }
    }
  } catch {
    /* 원문은 남기지 않는다 */
  }
  return { result: "invalid" as const }
}

// 한 실행의 한 턴만 인정한다. 연결이 끊긴 것만으로는 원격 종료를 알 수 없다.
export async function consumeCodex(job: CodexJob, lines: AsyncIterable<string>, exit: Promise<number | null>) {
  const { repo, id } = job
  let session = false,
    turn = false,
    completed = false,
    bad = false
  let last: unknown
  for await (const line of lines) {
    let event: unknown
    try {
      event = JSON.parse(line)
    } catch {
      bad = true
      continue
    }
    if (!isObject(event)) {
      bad = true
      continue
    }
    if (completed) bad = true
    if (event.type === "thread.started") {
      if (session || typeof event.thread_id !== "string" || !event.thread_id) {
        bad = true
        continue
      }
      session = true
      const dir = codexDir(repo)
      writeFileSync(join(dir, encodeURIComponent(id) + ".json"), JSON.stringify({ thread: event.thread_id } satisfies CodexThread), { mode: 0o600, flag: "wx" })
      updateCloudRecord(repo, id, (row) => {
        if (row.codex) row.codex.sessionAt = Date.now()
      })
    } else if (event.type === "turn.started") {
      if (!session || turn) bad = true
      turn = true
      updateCloudRecord(repo, id, (row) => {
        if (row.codex) row.codex.turnAt = Date.now()
      })
    } else if (event.type === "item.completed" && isObject(event.item) && event.item.type === "agent_message") {
      if (!turn) bad = true
      last = event.item.text
    } else if (event.type === "turn.completed" || event.type === "turn.failed") {
      if (!turn || event.type === "turn.failed") bad = true
      completed = true
    } else if (event.type === "error") bad = true
  }
  const code = await exit
  if (!completed) return
  const value = bad || code !== 0 ? { result: "invalid" as const } : answer(last, job)
  updateCloudRecord(repo, id, (row) => {
    const progress = row.codex
    if (!progress || progress.finishedAt !== undefined) return
    Object.assign(progress, value, { finishedAt: Date.now() })
    if (progress.handoff) progress.late = true
  })
}

export function codexArgs(job: CodexJob) {
  return [
    "exec",
    "--cloud",
    "--env",
    job.env,
    "--json",
    ...(job.model ? ["--model", job.model] : []),
    ...(job.effort ? ["-c", "model_reasoning_effort=" + JSON.stringify(job.effort)] : []),
    job.prompt,
  ]
}

export async function executeCodex(job: CodexJob) {
  const failed = () =>
    updateCloudRecord(job.repo, job.id, (row) => {
      if (row.state === "running" || row.state === "starting") failCloud(row, "Codex 실행 파일을 시작하지 못했다", Date.now())
    })
  const start = () => spawn("codex", codexArgs(job), { cwd: job.repo, env: { ...process.env, CODEX_HOME: job.home }, stdio: ["ignore", "pipe", "ignore"] })
  let child: ReturnType<typeof start>
  try {
    child = start()
  } catch {
    failed()
    return
  }
  const exit = new Promise<number | null>((resolve) => {
    child.once("error", () => {
      if (!child.pid) failed()
      resolve(null)
    })
    child.once("close", resolve)
  })
  await consumeCodex(job, createInterface({ input: child.stdout }), exit)
}

if (import.meta.main) {
  let input = ""
  process.stdin.setEncoding("utf8")
  for await (const chunk of process.stdin) input += chunk
  await executeCodex(JSON.parse(input))
}
