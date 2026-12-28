// Codex 계정 홈의 hook 신뢰 상태를 읽고, 믿을 수 있는 출처의 hook 은 신뢰로 기록한다. launch 가 codex 를 고르기 전에, doctor 가 늘 부른다.
//     Codex 는 신뢰하지 않은 hook(untrusted)이나 해시가 바뀐 hook(modified)이 있으면 시작 때 「Hooks need review」 화면에서 멈춘다.
//     신뢰는 CODEX_HOME 마다 따로 저장되고, 플러그인을 갱신해 hook 명령이나 실행 파일 내용이 바뀌면 다시 묻는다. 어느 플러그인의 hook 이든 같다.
//     읽는 방법: `codex app-server` 에 initialize 뒤 `hooks/list` 를 보낸다. Codex 0.177.3 에서 설치 캐시의 훅이
//     `source: plugin` 과 matcher 를 달고 나오는 것을 확인했다.
// app-server 는 stdin 이 닫히면 답하기 전에 끝나므로, 이 파일을 자식 프로세스로 띄워 응답 한 줄을 받는다(동기 호출 쪽 readHookTrust, writeHookTrust).
//
// 신뢰 유지(keepHookTrust). 사용자 결정(2026-12-03): 사람 손 없이 hook 신뢰를 유지한다.
//     자동으로 신뢰하는 hook: 신뢰를 기다리는(untrusted, modified) hook 가운데
//       - source 가 plugin 이고 pluginId 가 그 홈 config.toml 의 설치 기록(`[plugins."<id>"]` 표)에 있는 것
//       - sourcePath 가 그 홈의 hooks.json 인 것
//     그 밖(저장소 안 .codex/hooks.json, 설치 기록에 없는 플러그인, key 나 currentHash 가 없는 응답)은 신뢰하지 않고 HOOK-KEPT 로 알린다.
//     currentHash 는 `<명령 해시>/<내용 해시>` 다. 명령 해시는 trusted_hash, 내용 해시는 trusted_content_hash 에 따로 쓴다.
//     합친 값을 trusted_hash 에 쓰면 계속 modified 로 남는다(실측 2026-12-03).
//     쓰기는 app-server 의 config/batchWrite 로 `hooks.state` 표에 upsert 한다. Codex 가 주석과 다른 표를 그대로 두고 새 파일로 통째 교체한다(실측).
//     쓰기 전에 config.toml 을 config.toml.bak-hook-trust-<시각> 으로 복사하고, 홈마다 잠금(config.toml.orch-hook-trust.lock)을 잡아
//     여러 launch 가 같은 홈에 동시에 써서 한쪽 기록을 잃지 않게 한다. 잠금을 30초 안에 못 잡으면 쓰지 않는다.
//     출력 줄(홈은 config.toml 이 있는 폴더):
//       HOOK-TRUSTED <홈> <key> <해시 앞 12자>       신뢰로 기록했다. 해시는 currentHash 끝 조각에서 sha256: 을 뺀 앞 12자다
//       HOOK-WOULD-TRUST <홈> <key> <해시 앞 12자>   --dry-run 이라 기록하지 않았다
//       HOOK-KEPT <홈> <key> <이유>                  자동 신뢰하지 않았다. 사람이 CODEX_HOME=<홈> codex 를 열어 검토한다
//       HOOK-TRUST-FAIL <홈> <이유>                   읽기나 쓰기에 실패했다
//     홈 목록(codexHomes): Orca 의 codex-accounts/<계정>/home(ORCA_CODEX_ACCOUNTS, 없으면 Orca 데이터 폴더 아래),
//     codex-runtime-home/home(Orca 데이터 폴더 아래), 기본 홈(ORCH_SYSTEM_CODEX_HOME, 없으면 ~/.codex). config.toml 이 있는 홈만 본다.
//     Orca 데이터 폴더는 ORCA_USER_DATA_PATH, 없으면 ~/Library/Application Support/orca 다.
import { spawn } from "node:child_process"
import { copyFileSync, existsSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { real } from "../fs.ts"
import { codexBin, type WorkerHome } from "./model-generation.ts"
import { OwnerLockBusy, withOwnerLock } from "../owner-lock.ts"
import { run, scriptCommand } from "../proc.ts"

// key, hash(currentHash), sourcePath 는 응답에 없으면 null 이다. 그런 hook 은 자동 신뢰하지 않는다
export type PendingHook = {
  status: string
  source: string
  plugin: string | null
  command: string
  key: string | null
  hash: string | null
  sourcePath: string | null
}
// failure 면 상태를 모른다. 그때 launch 는 codex 를 그대로 띄운다
export type HookTrust = { pending: PendingHook[]; failure: string | null }

const TIMEOUT_MS = 20_000
const PENDING = new Set(["untrusted", "modified"])
const cache = new Map<string, HookTrust>()

// hooks/list 응답(JSON-RPC 한 줄)에서 신뢰를 기다리는 hook 을 고른다. 꺼진 hook 은 묻지 않으므로 뺀다
export function parseHookTrust(line: string): HookTrust {
  let message: { result?: { data?: unknown }; error?: { message?: string } }
  try {
    message = JSON.parse(line)
  } catch {
    return { pending: [], failure: "hooks/list 응답이 JSON 이 아니다" }
  }
  if (message.error) return { pending: [], failure: `hooks/list 오류: ${message.error.message ?? "이유 없음"}` }
  const data = message.result?.data
  if (!Array.isArray(data)) return { pending: [], failure: "hooks/list 응답에 data 목록이 없다" }
  const pending: PendingHook[] = []
  for (const entry of data as { hooks?: unknown }[]) {
    for (const hook of Array.isArray(entry?.hooks) ? (entry.hooks as Record<string, unknown>[]) : []) {
      if (hook?.enabled === false || !PENDING.has(String(hook?.trustStatus))) continue
      pending.push({
        status: String(hook.trustStatus),
        source: typeof hook.source === "string" ? hook.source : "unknown",
        plugin: typeof hook.pluginId === "string" ? hook.pluginId : null,
        command: typeof hook.command === "string" ? hook.command : "",
        key: typeof hook.key === "string" && hook.key ? hook.key : null,
        hash: typeof hook.currentHash === "string" && hook.currentHash ? hook.currentHash : null,
        sourcePath: typeof hook.sourcePath === "string" && hook.sourcePath ? hook.sourcePath : null,
      })
    }
  }
  return { pending, failure: null }
}

// 신뢰를 기다리는 hook 을 사람이 읽을 한 줄로 줄인다. 예: `my-plugin@my-marketplace 2개(modified)`
export function pendingSummary(pending: PendingHook[]): string {
  const groups = new Map<string, { count: number; statuses: Set<string> }>()
  for (const hook of pending) {
    const name = hook.plugin ?? `${hook.source} hook`
    const group = groups.get(name) ?? { count: 0, statuses: new Set() }
    group.count += 1
    group.statuses.add(hook.status)
    groups.set(name, group)
  }
  return [...groups].map(([name, group]) => `${name} ${group.count}개(${[...group.statuses].join(", ")})`).join(", ")
}

// 계정 홈과 작업 폴더에서 hook 신뢰 상태를 읽는다. 같은 실행 파일, 홈, 폴더는 한 번만 읽는다
export function readHookTrust(worker: WorkerHome, cwd: string): HookTrust {
  if (worker.failure) return { pending: [], failure: worker.failure }
  const bin = codexBin()
  // 경로로 준 실행 파일이 없으면 자식 프로세스를 띄우지 않는다(테스트의 없는 codex)
  if (bin.includes("/") && !existsSync(bin)) return { pending: [], failure: `${bin} 이 없다` }
  const key = `${bin}\0${worker.home ?? ""}\0${cwd}`
  const hit = cache.get(key)
  if (hit) return hit
  const done = callServer(worker.home, ["--list", cwd])
  const trust = done.line !== null ? parseHookTrust(done.line) : { pending: [], failure: done.failure }
  cache.set(key, trust)
  return trust
}

export function forgetHookTrust(): void {
  cache.clear()
}

type ServerReply = { line: string | null; failure: string }

// 자식 프로세스로 app-server 에 요청 하나를 보내고 응답 한 줄을 받는다. home 이 null 이면 부른 셸의 CODEX_HOME 을 그대로 쓴다
function callServer(home: string | null, args: string[]): ServerReply {
  const done = run(scriptCommand(fileURLToPath(import.meta.url), args), {
    timeoutMs: TIMEOUT_MS + 5_000,
    ...(home ? { env: { CODEX_HOME: home } } : {}),
  })
  const line = done.stdout.trim().split("\n").at(-1) ?? ""
  if (done.code === 0 && line) return { line, failure: "" }
  return { line: null, failure: done.stderr.trim().split("\n").at(-1) || `종료 코드 ${done.code}` }
}

// 신뢰할 hook 의 기록 값. hooks.state 표 아래 key 마다 넣는다
export function trustEntry(hash: string): { trusted_hash: string; trusted_content_hash?: string } {
  const at = hash.indexOf("/")
  return at < 0 ? { trusted_hash: hash } : { trusted_hash: hash.slice(0, at), trusted_content_hash: hash.slice(at + 1) }
}

// 출력 줄에 쓰는 해시 앞 12자. 플러그인 갱신 때 바뀌는 끝 조각(내용 해시)을 보인다
export function shortHash(hash: string): string {
  return (hash.split("/").at(-1) ?? hash).replace(/^sha256:/, "").slice(0, 12)
}

// config.toml 의 플러그인 설치 기록. `[plugins."<id>"]` 표 머리만 본다(하위 표 `[plugins."<id>".mcp_servers...]` 는 같은 id 다)
export function installedPlugins(configText: string): Set<string> {
  const ids = new Set<string>()
  for (const m of configText.matchAll(/^\s*\[plugins\.(?:"([^"]+)"|([A-Za-z0-9_@.-]+))[\].]/gm)) ids.add(m[1] ?? m[2])
  return ids
}

export type TrustDecision = { trust: true } | { trust: false; reason: string }

// 자동으로 신뢰할 hook 인지 정한다. 머리 주석의 「자동으로 신뢰하는 hook」 이다
export function trustDecision(hook: PendingHook, home: string, installed: Set<string>): TrustDecision {
  if (!hook.key || !hook.hash) return { trust: false, reason: "hooks/list 가 key 나 currentHash 를 주지 않았다" }
  if (hook.source === "plugin") {
    if (hook.plugin && installed.has(hook.plugin)) return { trust: true }
    return { trust: false, reason: `설치 기록에 없는 플러그인이다(${hook.plugin ?? "pluginId 없음"})` }
  }
  if (hook.sourcePath && real(hook.sourcePath) === real(join(home, "hooks.json"))) return { trust: true }
  return { trust: false, reason: `자동 신뢰하지 않는 출처다(${hook.sourcePath ?? hook.source}). 사람이 CODEX_HOME="${home}" codex 를 열어 검토한다` }
}

// Codex 가 쓰는 홈 목록. 머리 주석의 「홈 목록」 이다
export function codexHomes(env: NodeJS.ProcessEnv = process.env): string[] {
  const orca = env.ORCA_USER_DATA_PATH || join(homedir(), "Library", "Application Support", "orca")
  const accounts = env.ORCA_CODEX_ACCOUNTS || join(orca, "codex-accounts")
  const homes: string[] = []
  try {
    for (const id of readdirSync(accounts).sort()) homes.push(join(accounts, id, "home"))
  } catch {
    /* 계정 폴더가 없다 */
  }
  homes.push(join(orca, "codex-runtime-home", "home"), env.ORCH_SYSTEM_CODEX_HOME || join(homedir(), ".codex"))
  const seen = new Set<string>()
  return homes.filter((home) => {
    if (!existsSync(join(home, "config.toml"))) return false
    const key = real(home)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const LOCK_WAIT_MS = 30_000

function stamp(now: Date): string {
  const two = (n: number) => String(n).padStart(2, "0")
  return `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`
}

// app-server 의 config/batchWrite 로 hooks.state 에 기록한다. 실패면 이유, 성공이면 null
function writeHookTrust(home: string, hooks: PendingHook[]): string | null {
  const state = Object.fromEntries(hooks.map((hook) => [hook.key as string, trustEntry(hook.hash as string)]))
  const done = callServer(home, ["--write", JSON.stringify(state)])
  if (done.line === null) return done.failure
  let message: { result?: { status?: unknown }; error?: { message?: string } }
  try {
    message = JSON.parse(done.line)
  } catch {
    return "config/batchWrite 응답이 JSON 이 아니다"
  }
  if (message.error) return `config/batchWrite 오류: ${message.error.message ?? "이유 없음"}`
  if (message.result?.status !== "ok") return `config/batchWrite 상태가 ok 가 아니다(${String(message.result?.status)})`
  return null
}

export type KeepResult = { lines: string[]; after: HookTrust }

// 홈 하나의 hook 신뢰를 맞춘다. 머리 주석의 「신뢰 유지」 다. after 는 맞춘 뒤 다시 읽은 상태다(쓰지 않았으면 처음 읽은 상태)
//     home 이 null 이면 부른 셸의 CODEX_HOME, 없으면 ~/.codex 다(launch 의 ORCH_WORKER_CODEX_HOME 이 빈 값일 때)
export function keepHookTrust(worker: WorkerHome, cwd: string, opts: { dryRun?: boolean; now?: Date } = {}): KeepResult {
  const before = readHookTrust(worker, cwd)
  const home = worker.home ?? (process.env.CODEX_HOME || join(homedir(), ".codex"))
  if (before.failure) return { lines: [`HOOK-TRUST-FAIL ${home} ${before.failure}`], after: before }
  if (before.pending.length === 0) return { lines: [], after: before }
  const config = join(home, "config.toml")
  let text = ""
  try {
    text = readFileSync(config, "utf8")
  } catch {
    /* 설치 기록이 없어 플러그인 hook 은 신뢰하지 않는다 */
  }
  const installed = installedPlugins(text)
  const lines: string[] = []
  const chosen: PendingHook[] = []
  for (const hook of before.pending) {
    const decision = trustDecision(hook, home, installed)
    if (decision.trust) chosen.push(hook)
    else lines.push(`HOOK-KEPT ${home} ${hook.key ?? hook.command} ${decision.reason}`)
  }
  if (chosen.length === 0) return { lines, after: before }
  const trusted = chosen.map((hook) => `${home} ${hook.key} ${shortHash(hook.hash as string)}`)
  if (opts.dryRun) return { lines: [...trusted.map((line) => `HOOK-WOULD-TRUST ${line}`), ...lines], after: before }
  if (!existsSync(config)) return { lines: [`HOOK-TRUST-FAIL ${home} config.toml 이 없다`, ...lines], after: before }
  let failure: string | null
  try {
    failure = withOwnerLock(
      `${config}.orch-hook-trust.lock`,
      () => {
        copyFileSync(config, `${config}.bak-hook-trust-${stamp(opts.now ?? new Date())}`)
        return writeHookTrust(home, chosen)
      },
      { waitMs: LOCK_WAIT_MS },
    )
  } catch (e) {
    if (!(e instanceof OwnerLockBusy) && !(e as NodeJS.ErrnoException).code) throw e
    failure = (e as Error).message
  }
  if (failure) return { lines: [`HOOK-TRUST-FAIL ${home} ${failure}`, ...lines], after: before }
  forgetHookTrust()
  return { lines: [...trusted.map((line) => `HOOK-TRUSTED ${line}`), ...lines], after: readHookTrust(worker, cwd) }
}

// 자식 프로세스 쪽. app-server 를 띄워 initialize 뒤 요청(id 2) 하나를 보내고 응답 한 줄을 stdout 에 낸다. CODEX_HOME 은 부른 쪽이 준다. start 는 테스트만 준다
//     --list <cwd>       hooks/list
//     --write <JSON>     config/batchWrite 로 hooks.state 표에 upsert 한다. JSON 은 key 별 기록 값이다
export function probe(request: { method: string; params: unknown }, start: typeof spawn = spawn): Promise<number> {
  return new Promise((resolve) => {
    const child = start(codexBin(), ["app-server"], { stdio: ["pipe", "pipe", "ignore"] })
    let buffer = ""
    let settled = false
    const finish = (code: number, text: string, stream: NodeJS.WriteStream) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      stream.write(`${text}\n`)
      child.kill("SIGKILL")
      resolve(code)
    }
    const timer = setTimeout(() => finish(1, `codex app-server 가 ${TIMEOUT_MS / 1000}초 안에 ${request.method} 에 답하지 않았다`, process.stderr), TIMEOUT_MS)
    child.on("error", (e) => finish(1, `codex app-server 를 띄우지 못했다: ${e.message}`, process.stderr))
    child.on("exit", (code) => finish(1, `codex app-server 가 답하기 전에 종료 코드 ${code} 로 끝났다`, process.stderr))
    // 파일을 더 열 수 없으면(EMFILE) spawn 은 던지지 않고 pid 와 파이프가 없는 자식을 돌려준 뒤 error 를 낸다. 위의 finish 만 기다린다
    if (child.pid === undefined) return
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk
      let at: number
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 1)
        let id: unknown
        try {
          id = JSON.parse(line)?.id
        } catch {
          continue
        }
        if (id === 2) finish(0, line, process.stdout)
      }
    })
    child.stdin.on("error", () => {})
    for (const message of serverMessages(request)) child.stdin.write(`${JSON.stringify(message)}\n`)
  })
}

function isEntry(): boolean {
  if (import.meta.main) return true
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

// app-server 에 보내는 차례. 응답은 id 2 의 한 줄이다. 테스트가 같은 차례를 가짜 codex 에 넘기려고 내보낸다
export function serverMessages(request: { method: string; params: unknown }): Record<string, unknown>[] {
  return [{ id: 1, method: "initialize", params: { clientInfo: { name: "orch-launch", version: "0" } } }, { method: "initialized" }, { id: 2, ...request }]
}

// 자식 쪽 인자(--list <cwd>, --write <JSON>)의 요청
export function hookRequest(argv: string[]): { method: string; params: unknown } {
  if (argv[0] === "--write") {
    return { method: "config/batchWrite", params: { edits: [{ keyPath: "hooks.state", mergeStrategy: "upsert", value: JSON.parse(argv[1]) }] } }
  }
  return { method: "hooks/list", params: { cwds: [argv[1] || process.cwd()] } }
}

if (isEntry()) process.exitCode = await probe(hookRequest(process.argv.slice(2)))
