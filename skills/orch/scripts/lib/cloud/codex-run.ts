// 루프가 끝나도 실행기는 살아 있어야 한다. 작업 입력은 파이프로만 받고 원본 이벤트와 오류는 출력하지 않는다.
import { spawn } from "node:child_process"
import type { EventEmitter } from "node:events"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { basename, join } from "node:path"
import { createInterface } from "node:readline"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { isObject } from "../../core/json.ts"
import { machineDir } from "../machine/machine.ts"
import { answerText, hasSecret, redactIdentifiers, redactValues } from "./codex-text.ts"
import type { CodexThread } from "./codex-thread.schema.ts"
import { editCloudRecords, failCloud, updateCloudRecord, type CloudRecord } from "./records.ts"
import { codexDir, type CodexTarget } from "./gate.ts"

export type CodexJob = CodexTarget & { id: string; branch: string; repo: string; prompt: string; model: string; effort: string | null }

export function launchCodex(job: CodexJob, env = process.env): Promise<boolean> {
  return new Promise((resolve) => {
    const start = () => spawn(process.execPath, [fileURLToPath(import.meta.url)], { cwd: job.repo, env, detached: true, stdio: ["pipe", "ignore", "ignore"] })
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

const isCommit = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{40}$/.test(value)

function answer(text: unknown, job: Pick<CodexJob, "id" | "branch">) {
  try {
    const a: unknown = JSON.parse(String(text))
    if (isObject(a) && a.id === job.id && a.branch === job.branch) {
      if (a.result === "done" && isCommit(a.head)) return { result: "done" as const, head: a.head, given: a }
      // head 는 선택이다. 끝내지 못했어도 push 한 커밋이 있으면 적는다. 없거나 형식이 틀리면 없는 것으로 읽는다
      if (a.result === "decision" || a.result === "stopped") return { result: a.result, reason: a.reason, ...(isCommit(a.head) ? { head: a.head } : {}) } as const
    }
  } catch {
    /* 원문은 남기지 않는다 */
  }
  return { result: "invalid" as const }
}

// 한 실행의 한 턴만 인정한다. 연결이 끊긴 것만으로는 원격 종료를 알 수 없다.
export async function consumeCodex(job: Pick<CodexJob, "repo" | "id" | "branch"> & Partial<Pick<CodexJob, "env" | "home">>, lines: AsyncIterable<string>, exit: Promise<number | null>) {
  const { repo, id } = job
  let session = false,
    turn = false,
    completed = false,
    bad = false,
    sawOutput = false
  let thread: string | undefined
  let last: unknown
  for await (const line of lines) {
    sawOutput = true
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
      thread = event.thread_id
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
  if (!session) return { code, sawOutput }
  if (!completed) return
  const value = bad || code !== 0 ? { result: "invalid" as const } : answer(last, job)
  editCloudRecords(repo, (rows) => {
    const progress = rows.find((row) => row.id === id)?.codex
    if (!progress || progress.finishedAt !== undefined) return
    progress.result = value.result
    if ("head" in value) progress.head = value.head
    if (value.result === "done") {
      // 원문은 남기지 않고 가린 글만 PR 에 쓰려고 남긴다
      const text = answerText(value.given, [job.env, job.home, thread])
      if (text) progress.text = text
    }
    progress.finishedAt = Date.now()
    if ("reason" in value && saveResultReason(repo, id, value.reason, [job.env, job.home, thread])) {
      progress.hasDiagnostic = true
      pruneResultReasons(repo, id, rows)
    }
    if (progress.handoff) progress.late = true
  })
}

export function codexArgs(job: CodexJob) {
  const effort = job.effort && job.effort !== "기본" ? ["--effort", job.effort] : []
  return ["exec", "--cloud", "--env", job.env, "--json", ...(job.model ? ["--model", job.model] : []), ...effort, job.prompt]
}

const STDERR_LIMIT = 4096
const PRE_REQUEST_ERRORS = new Map([
  ["Error: --cloud cannot enforce the local config override model_reasoning_effort", "Codex CLI가 로컬 추론 강도 설정을 거절했다"],
  ["Error: Unsupported --effort level for --cloud. Try low, medium, or high.", "클라우드에서 지원하지 않는 추론 강도다"],
  ["Error: Not inside a trusted directory and --skip-git-repo-check was not specified.", "Codex CLI가 실행 폴더를 신뢰하지 않았다"],
])

// CLI 가 모르는 인자를 거절하면 요청을 보내기 전에 종료 코드 2 로 끝난다
const UNKNOWN_ARGUMENT = /^error: unexpected argument /

function preRequestRejection(code: number | null, output: string): string | undefined {
  if (code === 2 && UNKNOWN_ARGUMENT.test(output)) return "Codex CLI가 실행 인자를 거절했다"
  return code === 1 ? PRE_REQUEST_ERRORS.get(output.trim()) : undefined
}

const RESULT_REASON_LIMIT = 512
const RESULT_REASON_FILES = 5

const resultReasonDir = (repo: string) => join(machineDir(), "cloud", "codex-result-reasons", basename(codexDir(repo)))
const resultReasonFile = (dir: string, id: string) => join(dir, encodeURIComponent(id) + ".log")

const REASON_LINE_LIMIT = 120

// 알림과 목록에 보일 이유 한 줄. 이미 가려 저장한 글을 자른다. 사유가 없거나 파일이 지워졌거나 토큰, 비밀번호, 인증 헤더의 꼴이 있으면 null 이다.
// 맥에서만 보이는 글에 쓴다. GitHub 에 쓰는 글에는 넣지 않는다
export function codexReason(repo: string, row: CloudRecord): string | null {
  if (!row.codex?.hasDiagnostic) return null
  try {
    // 알림 줄의 `다음:` 으로 읽히지 않게 바꾼다
    const line = readFileSync(resultReasonFile(resultReasonDir(repo), row.id), "utf8")
      .trim()
      .replaceAll("다음:", "다음 -")
    return line && !hasSecret(line) ? Array.from(line).slice(0, REASON_LINE_LIMIT).join("") : null
  } catch {
    return null
  }
}

function pruneResultReasons(repo: string, current: string, rows: CloudRecord[]): void {
  const dir = resultReasonDir(repo)
  try {
    const currentFile = resultReasonFile(dir, current)
    const older = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".log"))
      .map((entry) => join(dir, entry.name))
      .filter((file) => file !== currentFile)
      .map((file) => ({ file, at: statSync(file).mtimeMs }))
      .sort((a, b) => b.at - a.at)
    for (const { file } of older.slice(RESULT_REASON_FILES - 1)) {
      rmSync(file, { force: true })
    }
  } catch {
    // 다음 사유를 저장할 때 다시 정리한다.
  }
  for (const row of rows) {
    if (row.codex?.hasDiagnostic && !existsSync(resultReasonFile(dir, row.id))) delete row.codex.hasDiagnostic
  }
}

function saveResultReason(repo: string, id: string, reason: unknown, privateValues: (string | undefined)[]): boolean {
  if (typeof reason !== "string") return false
  // 줄바꿈을 공백으로 바꾸기 전에 가린다. 바꾼 뒤에는 나뉜 식별자를 찾지 못한다
  const line = redactIdentifiers(redactValues(reason, privateValues))
    .trim()
    .replace(/[\r\n\u2028\u2029]+/g, " ")
  if (!line || /[\p{Cc}\p{Cf}]/u.test(line)) return false
  const dir = resultReasonDir(repo)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileAtomic(resultReasonFile(dir, id), line.slice(0, RESULT_REASON_LIMIT) + "\n", { mode: 0o600 })
    return true
  } catch {
    return false
  }
}

function saveStartError(job: CodexJob, stderr: string) {
  const sessionDir = codexDir(job.repo)
  const dir = join(machineDir(), "cloud", "codex-start-errors")
  const text = redactIdentifiers(redactValues(redactValues(stderr, [job.env], "[환경 값]"), [job.home]))
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileAtomic(join(dir, basename(sessionDir) + ".log"), text, { mode: 0o600 })
  } catch {
    // 진단 파일을 쓰지 못해도 상태는 기록한다
  }
}

function startCodex(job: CodexJob) {
  return spawn("codex", codexArgs(job), { cwd: job.repo, env: { ...process.env, CODEX_HOME: job.home }, stdio: ["ignore", "pipe", "pipe"] })
}

type CodexProcess = Pick<ReturnType<typeof startCodex>, "pid" | "stdout" | "stderr"> & EventEmitter

export async function executeCodex(job: CodexJob, start: (job: CodexJob) => CodexProcess = startCodex) {
  const failed = () => {
    const reason = "Codex 실행 파일을 시작하지 못했다"
    saveStartError(job, reason + "\n")
    updateCloudRecord(job.repo, job.id, (row) => {
      if (row.state === "running" || row.state === "starting") failCloud(row, reason, Date.now())
    })
  }
  let child: CodexProcess
  try {
    child = start(job)
  } catch {
    failed()
    return
  }
  const exit = new Promise<number | null>((resolve) => {
    child.once("error", () => {})
    child.once("close", resolve)
  })
  let stderr = ""
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk.slice(0, STDERR_LIMIT + 1 - stderr.length)
  })
  const stopped = await consumeCodex(job, createInterface({ input: child.stdout }), exit)
  if (!child.pid) return failed()
  if (!stopped) return

  const truncated = stderr.length > STDERR_LIMIT
  // 잘린 줄에는 환경 값이나 식별자의 일부가 남을 수 있다
  const output = truncated ? stderr.slice(0, stderr.lastIndexOf("\n") + 1) : stderr
  saveStartError(job, output || "오류 출력을 확인하지 못했다\n")
  // CLI가 요청 전에 거절했다고 확인한 문구만 재실행 근거로 쓴다
  const rejected = !stopped.sawOutput && !truncated ? preRequestRejection(stopped.code, output) : undefined
  updateCloudRecord(job.repo, job.id, (row) => {
    const c = row.codex
    if (row.state !== "running" || !c || c.sessionAt !== undefined || c.handoff) return
    if (rejected) failCloud(row, rejected, Date.now())
    else {
      c.handoff = output.startsWith("Error: thread/start failed: gRPC failed; request outcome may be unknown:") ? "서버가 시작 요청을 받았는지 확인하지 못했다" : "시작 여부를 확인하지 못했다"
      row.note = c.handoff
    }
  })
}

if (import.meta.main) {
  let input = ""
  process.stdin.setEncoding("utf8")
  for await (const chunk of process.stdin) input += chunk
  await executeCodex(JSON.parse(input))
}
