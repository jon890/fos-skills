// 클라우드 세션을 시작한다. 시작용 복사본을 원격의 기본 브랜치에 맞추고, Orca 터미널에서 `claude --cloud` 를 실행해 화면으로 결과를 읽는다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「시작 명령」, 「실패와 일관성」.
//
// 세션이 없다고 보는 것(none)은 세션이 생길 수 없었던 것을 확인한 때뿐이다. 나머지는 모두 모름(unknown)이고 호출자는 도는 것으로 본다.
//   작업 파일      쓰지 못했다. 터미널을 열기 전이다
//   Orca 의 거절   작업 파일을 지울 수 있었을 때만이다. 터미널 안의 스크립트(worker/cloud-run.ts)는 파일 이름을 바꿔 가져간 뒤 claude 를 부르므로,
//                  지울 수 있었으면 그 스크립트가 나중에 돌아도 claude 를 부르지 못한다
//   신뢰 확인      claude 가 폴더 신뢰를 묻고 멈췄다. 대신 누르지 않는다. 터미널이 닫힌 것을 확인한 뒤에 그렇게 본다
//   만들기 실패    claude 가 만들기 실패 문구를 내고 끝났다. 이것도 터미널이 닫힌 뒤다
import { existsSync, mkdirSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { screenLines } from "../../core/screen.ts"
import { terminalFacts } from "../coordinator/main-coordinator.ts"
import { git } from "../git.ts"
import { machineDir } from "../machine/machine.ts"
import { createTerminal, NotSent } from "../launch/start-channel.ts"
import { closeTerminal, orcaJson } from "../orca.ts"
import { shQuote } from "../py.ts"
import type { CloudJob } from "./cloud-job.schema.ts"
import type { CloudAccount, Verdict } from "./gate.ts"

const RUN_SCRIPT = fileURLToPath(new URL("../../worker/cloud-run.ts", import.meta.url))
const FETCH_MS = 120_000
export const START_WAIT_MS = 60_000
const POLL_MS = 1_000

export type { CloudJob } from "./cloud-job.schema.ts"
export const EXIT_MARK = "__ORCH_CLOUD_EXIT__"

// ---- 시작용 복사본 ----

export const cloudClone = (slug: string): string => join(machineDir(), "cloud", "repos", slug.toLowerCase().replaceAll("/", "__"))
const cloudUrl = (slug: string): string => `https://github.com/${slug}.git`
const QUIET = { env: { GIT_TERMINAL_PROMPT: "0" }, timeoutMs: FETCH_MS }
const firstLine = (text: string) => text.trim().split("\n")[0]

// 없을 때만 만든다. 사용자가 부른 `orch worker cloud-setup` 만 부른다
export function makeClone(slug: string): Verdict<{ dir: string }> {
  const dir = cloudClone(slug)
  if (existsSync(join(dir, ".git"))) return { ok: true, dir }
  mkdirSync(dirname(dir), { recursive: true })
  const done = git(dirname(dir), ["clone", "--quiet", cloudUrl(slug), dir], QUIET)
  return done.code === 0 ? { ok: true, dir } : { ok: false, reason: `시작용 복사본을 만들지 못했다: ${firstLine(done.stderr)}` }
}

// 복사본을 원격 기본 브랜치의 지금 커밋에 맞춘다. 앞 시작이 남긴 변경은 버린다. 이 폴더는 세션을 시작하고 글을 보내는 데만 쓴다
export function refreshClone(slug: string, base: string): Verdict<{ dir: string }> {
  const dir = cloudClone(slug)
  if (!existsSync(join(dir, ".git"))) return { ok: false, reason: "시작용 복사본이 없다. `orch worker cloud-setup` 을 먼저 실행한다" }
  for (const args of [
    ["fetch", "--quiet", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`],
    ["checkout", "--quiet", "--force", "-B", base, `origin/${base}`],
    ["clean", "-fdq"],
  ]) {
    const done = git(dir, args, QUIET)
    if (done.code !== 0) return { ok: false, reason: `시작용 복사본을 ${base} 에 맞추지 못했다(git ${args[0]}): ${firstLine(done.stderr)}` }
  }
  return { ok: true, dir }
}

// ---- 화면 읽기 ----

const TRUST = /created or one you trust|I trust this folder/i
const FAILED = /(?:Unable to create cloud session|The cloud session was not started)[^\n]*/i

export type CloudScreen = { url: string | null; exit: number | null; trust: boolean; failed: string | null }

// 긴 주소는 터미널 너비에서 줄이 나뉠 수 있다. 이어 붙인 글에서 `?` 앞까지 읽고, 없으면 한 줄에서 읽는다
export function readCloudScreen(lines: string[]): CloudScreen {
  const text = lines.join("\n")
  const joined = lines.map((line) => line.trimEnd()).join("")
  const url = /https:\/\/claude\.ai\/code\/session_[A-Za-z0-9]+(?=\?)/.exec(joined) ?? /https:\/\/claude\.ai\/code\/session_[A-Za-z0-9]+/.exec(text)
  const exit = new RegExp(`${EXIT_MARK} (\\d+)`).exec(text)
  return { url: url?.[0] ?? null, exit: exit ? Number(exit[1]) : null, trust: TRUST.test(text), failed: FAILED.exec(text)?.[0].trim() ?? null }
}

// ---- 시작 ----

export type CloudStart = { kind: "started"; url: string } | { kind: "none"; reason: string } | { kind: "unknown"; reason: string }
export type StartInput = {
  id: string
  // 터미널을 열 주 checkout
  repo: string
  dir: string
  account: CloudAccount
  model: string
  effort: string | null
  prompt: string
  // 터미널을 열자마자 handle 을 기록한다. 뒤에서 루프가 죽어도 어느 터미널인지 남는다
  onTerminal: (handle: string) => void
}

export const jobFile = (id: string): string => join(machineDir(), "cloud", "jobs", `${id}.json`)

// 스크립트가 아직 가져가지 않은 작업 파일을 지운다. 지웠으면 세션은 생기지 않았고 앞으로도 생기지 않는다
function revoke(id: string): boolean {
  try {
    rmSync(jobFile(id))
    return true
  } catch {
    return false
  }
}

function closed(handle: string): boolean {
  closeTerminal(handle)
  const terminals = terminalFacts(10_000)
  return typeof terminals !== "string" && !terminals.get(handle)?.connected
}

export async function startCloudSession(input: StartInput, wait: { ms?: number; pollMs?: number; now?: () => number; sleep?: (ms: number) => Promise<unknown> } = {}): Promise<CloudStart> {
  const now = wait.now ?? Date.now
  const pause = wait.sleep ?? sleep
  const effort = input.effort && input.effort !== "기본" ? ["--effort", input.effort] : []
  const job: CloudJob = { cwd: input.dir, configDir: input.account.configDir, args: ["--model", input.model, ...effort, "--name", `orch-${input.id}`, "--cloud", input.prompt] }
  try {
    mkdirSync(dirname(jobFile(input.id)), { recursive: true, mode: 0o700 })
    writeFileAtomic(jobFile(input.id), JSON.stringify(job), { mode: 0o600 })
  } catch (error) {
    return { kind: "none", reason: `작업 파일을 쓰지 못했다: ${firstLine((error as Error).message)}` }
  }

  const command = [process.execPath, RUN_SCRIPT, jobFile(input.id)].map(shQuote).join(" ")
  const created = await createTerminal<{ terminal?: { handle?: unknown }; handle?: unknown }>(
    ["terminal", "create", "--worktree", `path:${input.repo}`, "--title", "orch-cloud", "--command", command],
    60_000,
  ).catch((error) => {
    if (error instanceof NotSent) revoke(input.id)
    throw error
  })
  const handle = created.ok ? (created.data?.terminal?.handle ?? created.data?.handle) : null
  if (typeof handle !== "string" || !handle) {
    const reason = created.ok ? "Orca 의 응답에 터미널 handle 이 없다" : firstLine(created.error)
    const rejected = !created.ok && created.rejected === true
    return rejected && revoke(input.id) ? { kind: "none", reason: `Orca 가 터미널을 열지 못했다: ${reason}` } : { kind: "unknown", reason: `터미널이 열렸는지 모른다: ${reason}` }
  }
  input.onTerminal(handle)

  const deadline = now() + (wait.ms ?? START_WAIT_MS)
  for (;;) {
    const read = orcaJson<Record<string, unknown>>(["terminal", "read", "--terminal", handle, "--screen"], { timeoutMs: 10_000 })
    const screen = readCloudScreen(read.ok ? screenLines(read.data ?? {}) : [])
    const late = now() >= deadline
    if (screen.url && (screen.exit !== null || late)) {
      closeTerminal(handle)
      return { kind: "started", url: screen.url }
    }
    if (!screen.url && (screen.trust || (screen.failed && screen.exit !== null))) {
      const why = screen.failed ?? "시작용 복사본의 폴더 신뢰를 확인하지 않았다. `orch worker cloud-setup` 이 내는 명령으로 한 번 연다"
      return closed(handle) ? { kind: "none", reason: why } : { kind: "unknown", reason: `${why}. 터미널이 닫혔는지 확인하지 못했다` }
    }
    if (screen.exit !== null) return { kind: "unknown", reason: `claude 가 세션 주소 없이 종료 코드 ${screen.exit} 로 끝났다` }
    if (late) return { kind: "unknown", reason: "시작 결과를 읽지 못했다" }
    await pause(wait.pollMs ?? POLL_MS)
  }
}
