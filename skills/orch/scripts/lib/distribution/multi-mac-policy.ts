// 두 맥 협업의 경계를 정하는 공용 판정이다. Claude 의 PreToolUse 훅(hooks/block-cross-mac.ts)과
// PATH 앞의 orca 래퍼(scripts/lib/multi-mac/orca-wrapper.ts)가 같은 판정을 쓴다. 설계: docs/features/orch/multi-mac/design.md 「훅과 설정」.
//
// 설정 두 개:
//   머신 정책   ~/.config/orch/peer-boundary.json. 사용자가 관리한다. 홈은 os.userInfo() 로 정해 HOME 이나 작업 디렉터리로 바꾸지 못한다.
//              ORCH_MULTI_MAC_POLICY 는 테스트만 쓴다. 훅은 명령 안에서 이 변수와 ORCH_PRIVATE_WORDS 를 바꾸는 호출을 막는다
//   저장소 설정 <orch 루트>/peer-boundary.json. 코디네이터가 이 저장소의 상대를 머신 정책의 허용 값에서 골라 `peers` 목록에 적는다.
//              상대 하나만 적던 옛 꼴(`peer`)은 한 개짜리 목록으로 읽는다. 머신 정책의 repos 는 같은 저장소의 규칙을 상대마다 한 줄씩 둔다
//   두 파일 모두 옛 이름 multi-mac.json 을 이전 기간 동안 함께 읽는다. 새 이름이 있으면 새 이름만 읽고, 없을 때만 옛 이름을 읽는다(pickConfigFile).
//   옛 이름을 읽었거나 두 이름이 함께 있으면 설치 점검(multi-mac/multi-mac-check.ts)이 FAIL 로 옮기거나 지우라고 알린다.
//   형식과 키의 뜻은 machine-policy.schema.ts 와 repo-peers.schema.ts 가 정한다.
//
// 교차 맥 호출: orca 인자에 local 이 아닌 --on, --environment, --host environment:<값>, --pairing-code 가 있거나
// 환경 변수 ORCA_ENVIRONMENT 가 local 이 아닌 값이다. 그 밖의 orca 호출은 판정하지 않고 통과한다.
//
// 교차 맥 호출은 아래를 모두 지킬 때만 통과한다. 처음 걸린 이유로 거부한다.
//   1. 에이전트가 검증한 에이전트(VERIFIED_AGENTS)다. 판별하지 못한 실행 환경도 막는다
//   2. 머신 정책을 읽었다. 없거나 깨졌으면 막는다
//   3. 명령이 `orchestration send` 이고 원격 지정은 --on 하나다. 조회, 실행, reply 는 막는다
//   4. 옵션이 SEND_OPTIONS 안에 있고 값이 글자 그대로다(변수, 명령 치환이 없다)
//   5. 세션 작업 디렉터리의 origin 이 머신 정책의 허용 저장소이고, 소유자가 정책의 owner 이거나 공개 저장소다
//   6. --on 이 가리키는 저장소 설정의 상대가 머신 정책의 그 저장소 항목과 맞고, --on 이 그 상대의 이름 가운데 하나나 id, --to 가 그 상대의 등록 코디네이터다
//      저장소 규칙이 `match: "environment"` 면 코디네이터를 머신 정책의 주소 목록과 대조하지 않는다. --to 가 저장소 설정에 지금 적힌 주소인지만 본다.
//      상대 코디네이터 세션이 다시 떠 터미널이 바뀌어도 사람이 정책을 고치지 않게 하려는 것이다(docs/features/orch/instance-distribution/design.md DECISION16).
//      그 규칙의 상대는 받은 메시지를 Orca 가 적는 보낸 쪽 장치 이름(peers[].devices)으로 알아본다. 주소는 `[orch 주소 변경]` 메시지로 저장소 설정만 바뀐다
//   7. 제목과 본문에 비공개 낱말(lib/private-words.ts)이 없다
//
// 원격 지정이 없는 `orchestration reply`: Orca 는 다른 서버에서 온 메일에 하는 reply 를 옵션 없이도 그 서버로 보낸다.
// 머신 정책 파일이 있는 맥에서는 --id 의 메일을 로컬 받은편지함(orca orchestration inbox)에서 찾아 보낸 쪽을 본다.
// 보낸 쪽이 다른 맥 꼴(`<handle> on <장치 이름>`)이거나, 찾지 못했거나, 조회가 실패했거나, --id 가 글자 그대로가 아니면 막고
// 같은 내용을 send --on 으로 보내는 명령을 보인다. 같은 맥 메일에 하는 reply 는 통과한다. 머신 정책 파일이 없는 맥은 판정하지 않는다

import { AsyncLocalStorage } from "node:async_hooks"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { isIPv6 } from "node:net"
import { userInfo } from "node:os"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { mask as maskText, pieces, stripHeredocs } from "../../../hooks/shell-text.ts"
import { isObject } from "../../core/json.ts"
import { trackedFile, orchDir } from "../paths.ts"
import { matchedEntry, parseVisibility, readPrivateWords, repoVisibility, type Visibility } from "../private-words.ts"
import { machinePolicyProblems, type MachinePolicy } from "./machine-policy.schema.ts"
import { normalizeRepoConfig, repoConfigProblems, type RepoConfig, type RepoPeer, type StoredRepoConfig } from "./repo-peers.schema.ts"

export const VERIFIED_AGENTS: readonly string[] = ["claude"]
export const SEND_OPTIONS: ReadonlySet<string> = new Set(["--on", "--to", "--from", "--subject", "--body", "--type", "--priority", "--json", "--full"])
const FLAG_ONLY: ReadonlySet<string> = new Set(["--json", "--full"])
const REMOTE_OPTIONS: ReadonlySet<string> = new Set(["--on", "--environment", "--pairing-code"])

export type Loaded<T> = { ok: true; value: T } | { ok: false; missing: boolean; error: string }

export const CONFIG_FILE = "peer-boundary.json"
export const LEGACY_CONFIG_FILE = "multi-mac.json"

// legacy: none 은 새 이름을 읽거나 어느 쪽도 없다, only-old 는 옛 이름만 있어 옛 이름을 읽는다, both 는 둘 다 있어 새 이름만 읽는다
export type ConfigFile = { file: string; legacy: "none" | "only-old" | "both"; old: string }

export function pickConfigFile(dir: string, at = (name: string) => join(dir, name)): ConfigFile {
  const file = at(CONFIG_FILE)
  const old = at(LEGACY_CONFIG_FILE)
  const hasNew = existsSync(file)
  const hasOld = existsSync(old)
  if (hasNew) return { file, legacy: hasOld ? "both" : "none", old }
  return hasOld ? { file: old, legacy: "only-old", old } : { file, legacy: "none", old }
}

// home 인자는 테스트만 준다. 실제 호출은 os.userInfo() 의 홈을 써 HOME 으로 바꾸지 못한다
export function machinePolicyFile(home = userInfo().homedir): ConfigFile {
  const override = process.env.ORCH_MULTI_MAC_POLICY
  if (override) return { file: override, legacy: "none", old: override }
  return pickConfigFile(join(home, ".config", "orch"))
}

export function machinePolicyPath(): string {
  return machinePolicyFile().file
}

export function repoConfigFile(cwd: string): ConfigFile {
  return pickConfigFile(orchDir(cwd), (name) => trackedFile(cwd, name))
}

export function repoConfigPath(cwd: string): string {
  return repoConfigFile(cwd).file
}

function loadJson<T>(file: string, problems: (data: unknown) => string[], label: string): Loaded<T> {
  if (!existsSync(file)) return { ok: false, missing: true, error: `${label}(${file})이 없다` }
  let data: unknown
  try {
    data = JSON.parse(readFileSync(file, "utf8"))
  } catch (e) {
    return { ok: false, missing: false, error: `${label}(${file})을 읽지 못했다: ${(e as Error).message}` }
  }
  const found = problems(data)
  if (found.length > 0) return { ok: false, missing: false, error: `${label}(${file})이 틀렸다: ${found.join("; ")}` }
  return { ok: true, value: data as T }
}

export function loadMachinePolicy(file = machinePolicyPath()): Loaded<MachinePolicy> {
  return loadJson(file, machinePolicyProblems, "머신 정책")
}

export function loadRepoConfig(file: string): Loaded<RepoConfig> {
  const loaded = loadJson<StoredRepoConfig>(file, repoConfigProblems, "저장소 설정")
  return loaded.ok ? { ok: true, value: normalizeRepoConfig(loaded.value) } : loaded
}

// 머신 정책이 이 저장소에 허용한 상대 id. 저장소 규칙이 없으면 빈 목록이다
export function allowedPeers(policy: MachinePolicy, repo: string): string[] {
  return policy.repos.filter((r) => r.repo.toLowerCase() === repo.toLowerCase()).map((r) => r.peer)
}

// 이 저장소에서 환경과 장치로 알아보는 상대(`match: "environment"`)와 그 장치 이름. 정책을 읽지 못했거나 그런 규칙이 없으면 빈 Map 이다
export function environmentPeers(policy: Loaded<MachinePolicy>, repo: string | null): Map<string, string[]> {
  const out = new Map<string, string[]>()
  if (!policy.ok || !repo) return out
  for (const rule of policy.value.repos) {
    if (rule.match !== "environment" || rule.repo.toLowerCase() !== repo.toLowerCase()) continue
    out.set(rule.peer, policy.value.peers.find((p) => p.id === rule.peer)?.devices ?? [])
  }
  return out
}

// 저장소 설정의 그 상대 코디네이터 주소를 바꾼다. 새 꼴(peers)로 쓰고, 옛 이름 파일을 읽었으면 그 파일에 쓴다. 바뀐 것이 없으면 false 다.
// 머신 정책은 건드리지 않는다. `[orch 주소 변경]` 메시지를 받은 --sync 만 부른다
export function setRepoCoordinator(cwd: string, peerId: string, coordinator: string): boolean {
  const file = repoConfigPath(cwd)
  const config = loadRepoConfig(file)
  if (!config.ok) return false
  const peer = config.value.peers.find((p) => p.id === peerId)
  if (!peer || peer.coordinator === coordinator) return false
  peer.coordinator = coordinator
  writeFileAtomic(file, JSON.stringify({ version: 1, peers: config.value.peers } satisfies RepoConfig, null, 2) + "\n")
  return true
}

// 판정이 묻는 외부 명령(git remote, ssh -G, gh repo view, orca inbox)의 실행 자리다.
// 테스트는 withProbe 로 가짜를 넣어 프로세스를 띄우지 않는다. 넣지 않으면 spawnSync 로 실제 명령을 부른다.
// 훅이 이 모듈을 쓰므로 proc.ts(설치본 경고를 내는 bundle.ts 를 함께 불러온다)를 거치지 않는다
export type ProbeOptions = { cwd?: string; timeout: number; maxBuffer?: number }
export type Probe = (command: string, args: string[], opts: ProbeOptions) => { status: number | null; stdout: string }
const probes = new AsyncLocalStorage<Probe>()

export function withProbe<T>(fake: Probe, action: () => T): T {
  return probes.run(fake, action)
}

function probe(command: string, args: string[], opts: ProbeOptions): { status: number | null; stdout: string } {
  const fake = probes.getStore()
  if (fake) return fake(command, args, opts)
  const done = spawnSync(command, args, { ...opts, encoding: "utf8" })
  return { status: done.status, stdout: done.stdout ?? "" }
}

// 원격 주소를 호스트와 소문자 owner/name 으로 나눈다. git@host:o/r.git, https://host/o/r(.git), ssh://git@host/o/r 꼴만 읽는다
export function parseRemote(url: string): { host: string; repo: string } | null {
  const m = /^(?:(?:[^@/:\s]+@)?([\w.-]+):(?!\/)|(?:https?|ssh|git):\/\/(?:[^@/]+@)?([\w.-]+)(?::\d+)?\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url.trim())
  return m ? { host: (m[1] ?? m[2]).toLowerCase(), repo: `${m[3]}/${m[4]}`.toLowerCase() } : null
}

export function parseGithubRemote(url: string): string | null {
  const parsed = parseRemote(url)
  return parsed && parsed.host === "github.com" ? parsed.repo : null
}

// ssh 설정의 Host 별칭(예: github-personal)이면 `ssh -G` 가 낸 실제 hostname 으로 GitHub 인지 본다
function sshHostname(alias: string): string | null {
  if (!/^[\w.-]+$/.test(alias)) return null
  const done = probe("ssh", ["-G", alias], { timeout: 3_000 })
  if (done.status !== 0) return null
  const line = done.stdout.split("\n").find((l) => l.startsWith("hostname "))
  return line ? line.slice("hostname ".length).trim().toLowerCase() : null
}

export function repoIdentity(cwd: string, resolveHost: (alias: string) => string | null = sshHostname): string | null {
  const done = probe("git", ["remote", "get-url", "origin"], { cwd, timeout: 3_000 })
  if (done.status !== 0) return null
  const parsed = parseRemote(done.stdout)
  if (!parsed) return null
  const ssh = !/^(?:https?|git):\/\//.test(done.stdout.trim())
  if (parsed.host === "github.com" || (ssh && resolveHost(parsed.host) === "github.com")) return parsed.repo
  return null
}

// origin 의 호스트와 이름이다. github.com 이 아닌 호스트(GitHub Enterprise)도 답하므로, 저장소를 밖으로 보내도 되는지 정할 때는 쓰지 않고 repoIdentity 를 쓴다.
// ssh 형식은 ssh 설정의 별칭을 푼다. *.github.com 은 gh 처럼 github.com 으로 본다
export function originRepository(cwd: string, resolveHost: (alias: string) => string | null = sshHostname): { host: string; repo: string } | null {
  const done = probe("git", ["remote", "get-url", "origin"], { cwd, timeout: 3_000 })
  if (done.status !== 0) return null
  return repositoryOfRemote(done.stdout, resolveHost)
}

export function repositoryOfRemote(remote: string, resolveHost: (alias: string) => string | null = sshHostname): { host: string; repo: string } | null {
  const parsed = parseRemote(remote)
  if (!parsed) return null
  const ssh = !/^(?:https?|git):\/\//.test(remote.trim())
  const host = ssh && parsed.host !== "github.com" ? (resolveHost(parsed.host) ?? parsed.host) : parsed.host
  return { host: host.endsWith(".github.com") ? "github.com" : host, repo: parsed.repo }
}

// orca 인자 한 벌. word.dynamic 은 셸이 펼칠 변수나 명령 치환이 있었다는 뜻이다(훅만 안다. 래퍼에서는 늘 false)
// plain 은 따옴표가 처음 나오기 전까지의 글자 수다(따옴표가 있는 낱말만). NAME="값" 이 대입인지 가리는 데 쓴다
export type Word = { text: string; dynamic: boolean; quoted?: boolean; plain?: number }
export type OrcaCall = {
  positionals: string[]
  options: Map<string, Word[]>
  remote: { via: string; value: Word } | null
  remotes: number
  // 변수, 명령 치환, xargs 가 넣는 인자가 위치 인자나 옵션 이름 자리에 있다. 펼친 뒤 원격 지정이 될 수 있다
  uncertain: boolean
}

const isLocal = (w: Word) => !w.dynamic && w.text.trim().toLowerCase() === "local"

export function orcaCall(argv: Word[], env: Record<string, Word | undefined> = {}): OrcaCall {
  const positionals: string[] = []
  const options = new Map<string, Word[]>()
  let uncertain = false
  for (let i = 0; i < argv.length; i++) {
    const w = argv[i]
    if (!w.text.startsWith("-") || w.text === "-") {
      if (w.dynamic) uncertain = true
      positionals.push(w.text)
      continue
    }
    if (w.dynamic && !w.text.includes("=")) uncertain = true
    const eq = w.text.indexOf("=")
    let name = w.text
    let value: Word | null = null
    if (eq > 0) {
      name = w.text.slice(0, eq)
      value = { text: w.text.slice(eq + 1), dynamic: w.dynamic }
    } else if (!FLAG_ONLY.has(name) && i + 1 < argv.length && !argv[i + 1].text.startsWith("-")) {
      value = argv[++i]
    }
    const values = options.get(name)
    if (values) values.push(value ?? { text: "", dynamic: false })
    else options.set(name, [value ?? { text: "", dynamic: false }])
  }
  const found: Array<{ via: string; value: Word }> = []
  for (const name of REMOTE_OPTIONS) for (const value of options.get(name) ?? []) if (!isLocal(value)) found.push({ via: name, value })
  for (const value of options.get("--host") ?? []) {
    if (value.dynamic || /^['"]?environment:/i.test(value.text)) found.push({ via: "--host", value: { text: value.text.replace(/^environment:/i, ""), dynamic: value.dynamic } })
  }
  const envValue = env.ORCA_ENVIRONMENT
  if (envValue && envValue.text !== "" && !isLocal(envValue)) found.push({ via: "ORCA_ENVIRONMENT", value: envValue })
  return { positionals, options, remote: found[0] ?? null, remotes: found.length, uncertain }
}

export type Context = {
  cwd: string
  agent: string | null
  policy?: Loaded<MachinePolicy>
  repo?: string | null
  repoConfig?: Loaded<RepoConfig>
  visibility?: (cwd: string) => Visibility
  privateWords?: Array<{ word: string; line: number }>
  // reply 할 메일의 보낸 쪽. 찾지 못하거나 조회가 실패하면 null 이다. 테스트가 바꿔 끼운다
  sender?: (id: string) => string | null
}

export type Verdict = { allow: true } | { allow: false; reason: string }

const GUIDE = "두 맥 사이에는 등록한 상대 코디네이터에게 `orca orchestration send --on <상대 환경> --to <코디네이터>` 만 보낸다. 설정과 점검은 orch distribute --help 를 따른다"
const deny = (why: string): Verdict => ({ allow: false, reason: `orch 두 맥 경계: ${why}. ${GUIDE}` })

function single(call: OrcaCall, name: string): Word | null {
  const values = call.options.get(name)
  return values && values.length === 1 ? values[0] : null
}

// 훅의 10초 한도 안에 끝나도록 gh 조회를 5초로 끊는다. 결과는 lib/private-words.ts 의 기억을 함께 쓴다
function quickVisibility(cwd: string): Visibility {
  return repoVisibility(cwd, (dir) => {
    const done = probe(process.env.GH || "gh", ["repo", "view", "--json", "visibility", "--jq", ".visibility"], { cwd: dir, timeout: 5_000 })
    return done.status === 0 ? parseVisibility(done.stdout.trim()) : "unknown"
  })
}

// 받은편지함은 최신 메일부터 돌려준다. 이보다 오래된 메일은 찾지 못한 것으로 보고 막는다
export const INBOX_LOOKUP_LIMIT = 2000

// 훅은 orca 를 PATH 로 부른다. 래퍼가 앞에 있어도 inbox 는 교차 맥 호출이 아니라 그대로 진짜 orca 로 넘어간다.
// 래퍼의 판정(multi-mac/orca-wrapper.ts 의 route)은 진짜 orca 와 자식의 작업 폴더를 준다
export function inboxSender(id: string, orca = process.env.ORCA || "orca", cwd?: string): string | null {
  return senderIn(inboxMessages(orca, cwd), id)
}

function inboxMessages(orca = process.env.ORCA || "orca", cwd?: string): unknown[] {
  const done = probe(orca, ["orchestration", "inbox", "--json", "--limit", String(INBOX_LOOKUP_LIMIT)], { cwd, timeout: 5_000, maxBuffer: 64 * 1024 * 1024 })
  if (done.status !== 0) return []
  try {
    const messages = (JSON.parse(done.stdout) as { result?: { messages?: unknown } }).result?.messages
    return Array.isArray(messages) ? (messages as unknown[]) : []
  } catch {
    return []
  }
}

function senderIn(messages: unknown[], id: string): string | null {
  const found = messages.find((m) => isObject(m) && m.id === id) as Record<string, unknown> | undefined
  const from = found?.from ?? found?.from_handle
  return typeof from === "string" && from !== "" ? from : null
}

// 다른 맥에서 온 메일의 보낸 쪽 꼴. lib/distribution/handoff-records.ts 의 remoteSender 와 같다
const remoteDevice = (from: string): string | null => /^\S+ on (\S.*)$/.exec(from)?.[1].trim() ?? null

function replyGuide(why: string, ctx: Context, policy: MachinePolicy, device: string | null): Verdict {
  let target = { environment: "<상대 환경>", coordinator: "<상대 코디네이터>" }
  try {
    const config = ctx.repoConfig ?? loadRepoConfig(repoConfigPath(ctx.cwd))
    if (config.ok) {
      const byDevice = device === null ? undefined : config.value.peers.find((p) => policy.peers.find((q) => q.id === p.id)?.devices?.includes(device))
      const pick = byDevice ?? (config.value.peers.length === 1 ? config.value.peers[0] : undefined)
      if (pick) target = pick
    }
  } catch {
    // 저장소 설정을 읽지 못하면 자리 표시만 보인다
  }
  const send = `orca orchestration send --on ${target.environment} --to ${target.coordinator} --subject "<제목>" --body "<reply 로 보내려던 본문>"`
  return {
    allow: false,
    reason: `orch 두 맥 경계: ${why}. 다른 맥 메일에는 reply 대신 같은 내용을 send 로 보낸다: ${send}. 질문에 답했으면 orch question close <질문 id> --reason <이유> 로 닫는다. 설정과 점검은 orch distribute --help 를 따른다`,
  }
}

function judgeLocalReply(call: OrcaCall, ctx: Context): Verdict {
  const policy = ctx.policy ?? loadMachinePolicy()
  if (!policy.ok && policy.missing) return { allow: true }
  // 도움말만 보는 호출은 아무것도 보내지 않는다
  if (call.positionals.length === 2 && call.options.size === 1 && call.options.get("--help")?.every((w) => w.text === "" && !w.dynamic)) return { allow: true }
  const value = policy.ok ? policy.value : { version: 1 as const, role: "personal" as const, owner: "", peers: [], repos: [] }
  const ids = call.options.get("--id") ?? []
  if (ids.length !== 1 || ids[0].dynamic || ids[0].text === "") return replyGuide("reply 의 `--id` 가 글자 그대로 적은 값 하나가 아니라 같은 맥 메일인지 확인할 수 없다", ctx, value, null)
  const id = ids[0].text
  const from = (ctx.sender ?? inboxSender)(id)
  if (from === null) return replyGuide(`reply 할 메일(${id})을 로컬 받은편지함에서 찾지 못해 같은 맥 메일인지 확인할 수 없다`, ctx, value, null)
  const device = remoteDevice(from)
  if (device !== null) return replyGuide(`메일 ${id} 는 다른 맥(${device})에서 왔다. Orca 는 그 reply 를 상대 맥으로 보내 send 의 검사를 거치지 않는다`, ctx, value, device)
  return { allow: true }
}

export function judgeOrca(call: OrcaCall, ctx: Context): Verdict {
  if (!call.remote && call.uncertain)
    return deny(
      "orca 의 위치 인자나 옵션 이름 자리에 변수나 명령 치환, `xargs` 가 넣는 인자가 있어 원격 지정인지 확인할 수 없다. 글자 그대로 적고, `xargs` 는 `-I{} … --terminal {}` 처럼 옵션 값 자리에만 넣는다",
    )
  if (!call.remote && call.positionals[0] === "orchestration" && call.positionals[1] === "reply") return judgeLocalReply(call, ctx)
  if (!call.remote) return { allow: true }
  if (!ctx.agent || !VERIFIED_AGENTS.includes(ctx.agent)) return deny(`정식 경계를 확인한 에이전트(${VERIFIED_AGENTS.join(", ")})가 아닌 실행 환경(${ctx.agent ?? "판별 못 함"})의 교차 맥 호출이다`)
  const policy = ctx.policy ?? loadMachinePolicy()
  if (!policy.ok) return deny(`${policy.error}. 머신 정책이 없거나 틀리면 교차 맥 호출은 모두 닫힌다`)
  const [group, action] = call.positionals
  if (group !== "orchestration" || action !== "send")
    return deny(`상대 맥에는 \`orchestration send\` 만 보낸다. \`${call.positionals.slice(0, 2).join(" ")}\` 처럼 상대 맥의 터미널, 화면, 검색, 파일을 읽거나 실행하는 호출은 막는다`)
  if (call.remotes !== 1 || call.remote.via !== "--on") return deny("교차 맥 send 의 대상은 `--on` 하나로만 지정한다")
  if (call.positionals.length > 2) return deny(`교차 맥 send 에 위치 인자(${call.positionals.slice(2).join(" ")})를 더 적지 않는다`)
  for (const [name, values] of call.options) {
    if (!SEND_OPTIONS.has(name)) return deny(`교차 맥 send 에 \`${name}\` 은 쓰지 않는다. 쓸 수 있는 옵션: ${[...SEND_OPTIONS].join(", ")}`)
    if (values.length > 1) return deny(`\`${name}\` 을 두 번 적었다`)
    if (values[0].dynamic) return deny(`\`${name}\` 값에 변수나 명령 치환이 있어 보낼 내용을 확인할 수 없다. 값을 글자 그대로 적는다`)
  }
  const repo = ctx.repo === undefined ? repoIdentity(ctx.cwd) : ctx.repo
  if (!repo && !existsSync(ctx.cwd)) return deny(`세션 작업 디렉터리(${ctx.cwd})가 없다. 어느 저장소의 세션인지 확인할 수 없으니 허용 저장소의 폴더에서 세션을 재개한다`)
  if (!repo) return deny("세션 작업 디렉터리의 origin 이 GitHub 저장소가 아니거나 읽지 못했다")
  const rules = policy.value.repos.filter((r) => r.repo.toLowerCase() === repo)
  if (rules.length === 0) return deny(`이 세션의 저장소(${repo})는 머신 정책의 허용 저장소가 아니다`)
  if (repo.split("/")[0] !== policy.value.owner.toLowerCase()) {
    const visibility = (ctx.visibility ?? quickVisibility)(ctx.cwd)
    if (visibility !== "public") return deny(`${repo} 는 ${policy.value.owner} 소유가 아니고 공개 저장소로 확인되지 않았다(${visibility})`)
  }
  const config = ctx.repoConfig ?? loadRepoConfig(repoConfigPath(ctx.cwd))
  if (!config.ok) return deny(config.error)
  const on = call.remote.value.text
  const named = (candidate: RepoPeer) => on === candidate.id || on === candidate.environment || policy.value.peers.find((p) => p.id === candidate.id)?.names.includes(on) === true
  // 상대가 하나면 그 상대로 판정해 틀린 자리를 알린다. 여럿이면 --on 이 가리키는 상대를 고른다
  const want = config.value.peers.length === 1 ? config.value.peers[0] : config.value.peers.find(named)
  if (!want) return deny(`\`--on ${on}\` 은 이 저장소에 등록한 상대 환경(${config.value.peers.map((p) => p.environment).join(", ")})이 아니다`)
  const peer = policy.value.peers.find((p) => p.id === want.id)
  const rule = rules.find((r) => r.peer === want.id)
  if (!peer || !rule) return deny(`저장소 설정의 상대(${want.id})가 머신 정책의 ${repo} 상대가 아니다`)
  if (!peer.names.includes(want.environment)) return deny(`저장소 설정의 환경 이름(${want.environment})이 머신 정책의 상대 이름 목록에 없다`)
  if (rule.match !== "environment" && !rule.coordinators?.includes(want.coordinator)) return deny("저장소 설정의 코디네이터가 머신 정책의 허용 코디네이터가 아니다")
  if (on !== peer.id && !peer.names.includes(on)) return deny(`\`--on ${on}\` 은 이 저장소에 등록한 상대 환경(${want.environment})이 아니다`)
  const to = single(call, "--to")
  if (!to || to.text !== want.coordinator) return deny("`--to` 가 이 저장소에 등록한 상대 코디네이터가 아니다")
  const words = ctx.privateWords ?? readPrivateWords()
  for (const name of ["--subject", "--body"]) {
    const text = single(call, name)?.text
    if (text && matchedEntry(text, words) !== null) return deny(`\`${name}\` 에 비공개 낱말이 있다. 회사 자료는 보내지 않는다`)
  }
  return { allow: true }
}

// ---- Bash 명령에서 실제 호출 찾기(훅용) ----
//
// 명령 치환($(...), `...`)은 먼저 떼어 그 안을 같은 규칙으로 다시 판정하고, 바깥 글에서는 같은 길이의 변수 글자로 바꾼다.
// 조각마다 따옴표로 감싸지 않은 낱말 가운데 basename 이 orca 인 첫 낱말을 orca 호출로 본다. 그 앞이 if, then, timeout,
// env -u X 같은 무엇이어도 찾는다. 변수로 된 실행 경로(`"$DIR/orca"`)도 basename 이 orca 면 같다.
// 실행 파일 자리가 변수라 무엇인지 모르는데 원격 지정 글자가 있으면 막는다. env, timeout 같은 실행기 뒤의 자리도 같다(unwrap).
// xargs 가 부르는 orca 는 입력에서 온 인자가 붙으므로 변수 인자가 있는 호출로 읽는다(fedArgs).
// 리다이렉트(`>`, `>>`, `2>`, `&>`, `<`)와 그 대상은 실행 파일도 orca 인자도 아니다. 대상의 변수는 원격 지정으로 보지 않는다.
// `--environment $X` 처럼 옵션 값의 변수는 펼친 뒤 원격 지정이 될 수 있어 막는다.

const SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "eval", "xargs", "source", "."])
// 실행기 뒤에서도 셸로 보는 것. eval, source 와 . 은 실행기가 실행하지 못하고 . 은 경로 인자로 흔하다
const RUN_SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "zsh"])
const REMOTE_SHELLS: ReadonlySet<string> = new Set(["ssh", "scp", "sftp", "rsync", "mosh", "curl", "wget", "nc", "telnet"])
const PREFIXES: ReadonlySet<string> = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "time", "command", "exec", "nohup", "sudo"])
// 뒤의 낱말을 명령으로 실행하는 실행기. 옵션과 값을 건너뛴 뒤의 낱말이 실제 실행 파일이다.
//   short     값을 받는 한 글자 옵션. 붙여 쓰지 않았으면 다음 낱말이 값이다
//   attached  값을 붙여서만 받는 한 글자 옵션(xargs 의 -i)
//   long      값을 받는 긴 옵션. `=` 로 잇지 않았으면 다음 낱말이 값이다
//   operands  실행 파일 앞에 오는 위치 인자의 수(timeout 의 시간)
//   assigns   실행 파일 앞의 `이름=값` 인자를 환경 변수로 읽는다. 셸의 대입과 달리 따옴표로 감싸도 같다
type Runner = { short?: string; attached?: string; long?: readonly string[]; operands?: number; assigns?: true }
const TIMEOUT: Runner = { short: "ks", long: ["--kill-after", "--signal"], operands: 1 }
const RUNNERS: ReadonlyMap<string, Runner> = new Map<string, Runner>([
  ["env", { short: "uCPS", long: ["--unset", "--chdir", "--split-string"], assigns: true }],
  ["timeout", TIMEOUT],
  ["gtimeout", TIMEOUT],
  ["nice", { short: "n", long: ["--adjustment"] }],
  ["nohup", {}],
  ["caffeinate", { short: "tw" }],
  ["xargs", { short: "nPILsdEaJRS", attached: "ile", long: ["--max-args", "--max-procs", "--max-chars", "--delimiter", "--arg-file", "--process-slot-var"] }],
  ["stdbuf", { short: "ioe", long: ["--input", "--output", "--error"] }],
  ["command", {}],
  ["exec", { short: "a" }],
  ["sudo", { short: "ughpCDRTUrt", long: ["--user", "--group", "--host", "--prompt", "--close-from", "--chdir", "--chroot", "--command-timeout", "--other-user", "--role", "--type"], assigns: true }],
  ["time", { short: "fo", long: ["--format", "--output"] }],
  ["setsid", {}],
  ["ionice", { short: "cn", long: ["--class", "--classdata"] }],
  ["coproc", {}],
])
// 명령 안에서 바꾸면 두 맥 경계가 읽는 대상이나 파일이 바뀌는 변수
const GUARDED_VARS: ReadonlySet<string> = new Set([
  "ORCA_ENVIRONMENT",
  "ORCH_MULTI_MAC_POLICY",
  "ORCH_PRIVATE_WORDS",
  "ORCH_SESSION_CWD",
  "ORCH_SESSION_CWD_REPO",
  "ORCH_SESSION_ROOT",
  "ORCH_SESSION_ROOT_ID",
  "CLAUDE_CODE_SESSION_ID",
])
const REMOTE_MARK = /--(?:on|environment|host|pairing-code)\b|ORCA_ENVIRONMENT/
// 함수 정의(`f() {`)와 case 갈래(`case x in a)`, `(a)`, `a)`)의 머리. 따옴표 안을 가린 글에서 찾는다. 따옴표 밖에 = 가 있으면 대입일 수 있어 갈래로 보지 않는다
const BLOCK_HEAD = /^(?:\s*(?:function\s+[^\s(){}]+\s*(?:\(\s*\)\s*)?[{(]|[^\s(){}=]+\s*\(\s*\)\s*[{(]|(?:case\s+\S+\s+in\s+)?\(?[^\s()=]+\s*\)))+/
const ASSIGN = /^([A-Za-z_]\w*)=(.*)$/s
// NAME=값 의 이름과 = 가 따옴표 밖에 있으면 대입이다. 값의 따옴표(NAME="값")는 상관없고, 'NAME=값' 은 글자 인자다
const isAssign = (w: Word) => !w.quoted || w.text.indexOf("=") < (w.plain ?? 0)
const MAX_DEPTH = 5
const DYNAMIC_EXEC = "실행 파일 자리가 변수나 명령 치환이라 orca 원격 호출인지 확인할 수 없다. 실행 파일 이름을 글자 그대로 적는다"

// 작은따옴표의 끝. $'...' 는 역슬래시 뒤의 따옴표를 인용의 끝으로 보지 않는다. 일반 작은따옴표는 역슬래시를 글자로 둔다.
function closeQuote(text: string, i: number, ansiC: boolean): { end: number; closed: boolean } {
  while (i < text.length) {
    if (ansiC && text[i] === "\\" && i + 1 < text.length) {
      i += 2
      continue
    }
    if (text[i] === "'") return { end: i + 1, closed: true }
    i++
  }
  return { end: text.length, closed: false }
}

// 조각 하나를 셸 낱말로 나눈다. 작은따옴표와 $'...' 는 글자 그대로, 큰따옴표와 따옴표 밖의 $ 와 ` 는 dynamic 이다.
// quoted 는 낱말 어디든 따옴표나 역슬래시가 있었다는 뜻이다
export function shellWords(text: string): Word[] {
  const out: Word[] = []
  let cur = ""
  let dynamic = false
  let quoted = false
  let plain = 0
  let started = false
  let i = 0
  const quote = () => {
    if (!quoted) plain = cur.length
    started = quoted = true
  }
  const push = () => {
    if (started) out.push(quoted ? { text: cur, dynamic, quoted, plain } : { text: cur, dynamic, quoted })
    cur = ""
    dynamic = false
    quoted = false
    started = false
  }
  while (i < text.length) {
    const c = text[i]
    if (/\s/.test(c)) {
      push()
      i++
    } else if (c === "$" && text[i + 1] === "'") {
      const found = closeQuote(text, i + 2, true)
      quote()
      cur += text.slice(i + 2, found.closed ? found.end - 1 : found.end)
      i = found.end
    } else if (c === "'") {
      const found = closeQuote(text, i + 1, false)
      quote()
      cur += text.slice(i + 1, found.closed ? found.end - 1 : found.end)
      i = found.end
    } else if (c === '"') {
      i++
      quote()
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\" && i + 1 < text.length) {
          cur += text[i + 1]
          i += 2
          continue
        }
        if (text[i] === "$" || text[i] === "`") dynamic = true
        cur += text[i++]
      }
      i++
    } else if (c === "\\" && i + 1 < text.length) {
      quote()
      cur += text[i + 1]
      i += 2
    } else {
      if (c === "$" || c === "`") dynamic = true
      cur += c
      started = true
      i++
    }
  }
  push()
  return out
}

// i 바로 앞의 `$` 가 뒤 글자와 한 묶음인가. `$$` 는 그 자체로 변수라 뒤의 따옴표나 중괄호와 묶이지 않고, 이스케이프한 `$` 는 글자다
function afterDollar(text: string, i: number, escaped: number): boolean {
  let k = i - 1
  while (k > escaped && text[k] === "$") k--
  return (i - 1 - k) % 2 === 1
}

// 뒤가 패턴인 `${값%%패턴}`, `${값/패턴/글}` 꼴. 큰따옴표 안에서도 패턴의 작은따옴표는 따옴표다. `${값:-글}` 은 아니다
const PATTERN_EXPANSION = /^\{!?\w+(?:\[[^\]]*\])?[%#/^,]/

const isPattern = (text: string, brace: number) => PATTERN_EXPANSION.test(text.slice(brace, brace + 80))

// open 의 `(` 를 닫는 `)` 의 자리. 따옴표, 이스케이프, 주석, `${…}` 에 든 괄호는 세지 않는다. 큰따옴표 안의 `$(` 는 다시 명령이다. 없으면 -1 이다
function closingParen(text: string, open: number): number {
  // end 는 이 묶음을 닫는 글자, literal 은 작은따옴표가 글자인 자리(큰따옴표 안)다
  const stack: Array<{ end: string; literal: boolean }> = []
  let escaped = -1
  for (let i = open; i < text.length; i++) {
    const c = text[i]
    const top = stack.at(-1)
    const dollar = /["'{(]/.test(c) && afterDollar(text, i, escaped)
    if (c === "\\") escaped = ++i
    else if (c === '"') {
      if (top?.end === '"') stack.pop()
      else stack.push({ end: '"', literal: true })
    } else if (c === "{" && dollar) stack.push({ end: "}", literal: !isPattern(text, i) && top?.literal === true })
    else if (c === "(" && (i === open || top?.end === ")" || dollar)) stack.push({ end: ")", literal: false })
    else if (c === "}" && top?.end === "}") stack.pop()
    else if (c === "'" && !top?.literal) i = closeQuote(text, i + 1, dollar).end - 1
    else if (top?.end !== ")") continue
    else if (c === "#" && escaped !== i - 1 && /[\s;&|()]/.test(text[i - 1])) {
      const nl = text.indexOf("\n", i)
      if (nl < 0) return -1
      i = nl
    } else if (c === ")") {
      stack.pop()
      if (stack.length === 0) return i
    }
  }
  return -1
}

// 괄호만 세어 찾은 `)` 의 자리. 짝이 어긋난 글에서 뒤에 이어진 명령이 치환 안에 묻히지 않게 쓴다. 없으면 -1 이다
function countedParen(text: string, open: number): number {
  for (let i = open, depth = 0; i < text.length; i++) {
    if (text[i] === "(") depth++
    else if (text[i] === ")" && --depth === 0) return i
  }
  return -1
}

// 명령 치환을 떼어 낸다. 작은따옴표 안은 건너뛴다. 닫는 자리를 찾지 못한 치환의 안은 글의 끝까지다. text 는 치환 자리를 같은 길이의 `$SSS..` 로 바꾼 글이다.
// heredoc 본문은 셸이 큰따옴표 안처럼 읽는다. 치환 밖의 따옴표와 # 는 글자이고, 치환 안에서는 다시 따옴표와 주석이다
export function substitutions(text: string, heredoc = false): { text: string; inner: string[] } {
  const inner: string[] = []
  let out = ""
  let i = 0
  let inDouble = heredoc
  // 열린 `${`. outer 는 들어오기 전의 inDouble, inside 는 들어온 뒤의 inDouble 이다. wrapped 는 바깥 어딘가에 큰따옴표가 열려 있다는 뜻이다
  const braces: Array<{ outer: boolean; inside: boolean; pattern: boolean; wrapped: boolean }> = []
  // closingParen 이 한 번 글 끝까지 읽고 못 찾았으면 뒤 치환은 괄호만 센다. 치환마다 끝까지 읽으면 긴 명령에서 훅의 시간 한도를 넘긴다
  let paired = true
  // 역슬래시로 이스케이프한 마지막 글자의 자리. 아직 없으면 어느 글자의 앞도 아닌 -2 다
  let escaped = -2
  while (i < text.length) {
    const c = text[i]
    if (c === "'" && !inDouble) {
      const stop = closeQuote(text, i + 1, afterDollar(text, i, escaped)).end
      const literal = text.slice(i, stop)
      // `"${값//'"'/}"` 의 안쪽 큰따옴표는 글자다. 뒤에서 text 를 읽는 mask 가 바깥 따옴표의 끝으로 읽지 않게 다른 글자로 바꾼다
      out += braces.at(-1)?.wrapped ? literal.replaceAll('"', "_") : literal
      i = stop
      continue
    }
    if (c === "\\") {
      out += text.slice(i, i + 2)
      escaped = i + 1
      i += 2
      continue
    }
    // `${값%% #*}` 와 `a\ #b` 의 # 는 주석이 아니다. 뒤에서 text 를 읽는 mask 가 주석으로 지우지 않게 다른 글자로 바꾼다
    if (c === "#" && !inDouble && (braces.length > 0 || escaped === i - 1) && /[\s;&|()]/.test(text[i - 1])) {
      out += "_"
      i++
      continue
    }
    // 낱말 머리의 # 부터 줄 끝까지는 주석이라 실행되지 않는다. 글자는 그대로 두고 치환을 꺼내지 않는다
    if (c === "#" && !inDouble && braces.length === 0 && (i === 0 || /\s/.test(text[i - 1]))) {
      const nl = text.indexOf("\n", i)
      const stop = nl < 0 ? text.length : nl
      out += text.slice(i, stop)
      i = stop
      continue
    }
    const brace = braces.at(-1)
    if (c === '"' && (!heredoc || brace?.pattern)) {
      inDouble = !inDouble
      if (brace?.pattern && brace.wrapped) {
        out += "_"
        i++
        continue
      }
    } else if (c === "$" && text[i + 1] === "{") {
      const pattern = isPattern(text, i + 1)
      braces.push({ outer: inDouble, inside: !pattern && inDouble, pattern, wrapped: inDouble || brace?.wrapped === true })
      inDouble = !pattern && inDouble
    } else if (c === "}" && brace?.inside === inDouble) {
      inDouble = brace.outer
      braces.pop()
    }
    let end = -1
    let body = ""
    // $(...) 와 프로세스 치환 <(...), >(...) 는 안의 명령을 실행한다
    if ((c === "$" || (!inDouble && (c === "<" || c === ">"))) && text[i + 1] === "(") {
      let close = paired ? closingParen(text, i + 1) : -1
      if (close < 0) {
        paired = false
        close = countedParen(text, i + 1)
      }
      end = close < 0 ? text.length - 1 : close
      body = text.slice(i + 2, close < 0 ? text.length : close)
    } else if (c === "`") {
      const close = text.indexOf("`", i + 1)
      end = close < 0 ? text.length - 1 : close
      body = text.slice(i + 1, close < 0 ? text.length : close)
    }
    if (end >= 0) {
      inner.push(body)
      out += "$" + "S".repeat(end - i)
      i = end + 1
      continue
    }
    out += c
    i++
  }
  return { text: out, inner }
}

// 구분자를 인용하지 않은 heredoc(<<EOF, <<-EOF)의 본문들. 인용한 구분자(<<'EOF', <<"EOF")의 본문은 글자 그대로라 내지 않는다
const HEREDOC_OPEN = /(?<![<\w])<<(?!<)-?\s*(['"]?)([A-Za-z_]\w*)\1/

export function unquotedHeredocBodies(command: string): string[] {
  const bodies: string[] = []
  let end: string | null = null
  let live = false
  let lines: string[] = []
  for (const line of command.replaceAll("\\\n", " ").split("\n")) {
    if (end !== null) {
      if (line.trim() === end) {
        if (live) bodies.push(lines.join("\n"))
        end = null
        lines = []
      } else lines.push(line)
      continue
    }
    const m = HEREDOC_OPEN.exec(line)
    if (m) {
      end = m[2]
      live = m[1] === ""
    }
  }
  if (end !== null && live) bodies.push(lines.join("\n"))
  return bodies
}

// 긴 연산자를 먼저 둔다. `>>` 가 `>|`, `>>&` 보다 먼저 맞으면 대상 낱말이 orca 인자로 남는다.
const REDIRECT_WORD = /^(\d*(?:<<<|<<-|<<|<>|&>>|>>&|&>|[<>]&|>\||>>?|<))(.*)$/
// shell-text.ts mask 가 `&` 를 연산자로 나누지 않으려고 지우는 리다이렉트와 같다. fd 복제(2>&1)는 여기서 파일 이름이 없다.
const MASKED_REDIRECT = /(?:\d*>&\d*-?|&>>?|<&\d*-?)/y

// 연산자가 따옴표 밖에 있으면(`>"$파일"`, `>$폴더"/파일"`) 리다이렉트이고 대상은 낱말의 끝까지다. 낱말 전체가 따옴표면(`'>'`) 글자 인자다.
function redirectOf(w: Word): { rest: string } | null {
  if (w.quoted) {
    return REDIRECT_WORD.test(w.text.slice(0, w.plain ?? 0)) ? { rest: "attached" } : null
  }
  const matched = REDIRECT_WORD.exec(w.text)
  return matched ? { rest: matched[2] } : null
}

function withoutRedirects(words: Word[]): Word[] {
  const kept: Word[] = []
  for (let i = 0; i < words.length; i++) {
    const found = redirectOf(words[i])
    if (!found) {
      kept.push(words[i])
      continue
    }
    // 연산자만 있는 낱말(`>`, `2>`)의 다음 낱말이 대상이다. 대상이 붙어 있으면(`>file`) 이 낱말만 뺀다.
    if (found.rest === "") i++
  }
  return kept
}

function isFdDup(op: string): boolean {
  return /[<>]&\d+$/.test(op) || /[<>]&-$/.test(op)
}

// 리다이렉트 대상은 셸 낱말 하나다. 따옴표와 역슬래시는 낱말 중간에도 온다.
// 첫 글자만 보면 `/tmp/"my log"` 의 공백에서 끊기고, 남은 `log" --on peer-mac` 가 따옴표 하나로 붙어 원격 옵션이 가려진다.
function endOfRedirectTarget(text: string, start: number): number {
  if (text[start] === "#") return start
  let i = start
  while (i < text.length) {
    const c = text[i]
    if (/\s/.test(c)) return i
    if (c === "$" && text[i + 1] === "'") {
      i = closeQuote(text, i + 2, true).end
      continue
    }
    if (c === "'") {
      i = closeQuote(text, i + 1, false).end
      continue
    }
    if (c === '"') {
      i++
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\" && i + 1 < text.length) i += 2
        else i++
      }
      if (i < text.length) i++
      continue
    }
    if (c === "\\" && i + 1 < text.length) {
      i += 2
      continue
    }
    i++
  }
  return i
}

// mask 가 `&>파일` 의 `&>` 만 지우고 파일 이름을 남긴다. 그 이름은 orca 인자가 아니다.
function blankMaskedRedirectTargets(original: string, piece: string): string {
  const out = piece.split("")
  let i = 0
  let quote: "'" | '"' | null = null
  while (i < original.length) {
    const c = original[i]
    if (quote) {
      if (c === "\\" && quote === '"' && i + 1 < original.length) {
        i += 2
        continue
      }
      if (c === quote) quote = null
      i++
      continue
    }
    if (c === "\\") {
      i += i + 1 < original.length ? 2 : 1
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      i++
      continue
    }
    if (c === "$" && original[i + 1] === "'") {
      i = closeQuote(original, i + 2, true).end
      continue
    }
    if (c === "#" && (i === 0 || /\s/.test(original[i - 1] ?? ""))) {
      const nl = original.indexOf("\n", i)
      i = nl < 0 ? original.length : nl
      continue
    }
    MASKED_REDIRECT.lastIndex = i
    const matched = MASKED_REDIRECT.exec(original)
    if (!matched) {
      i++
      // 이어진 숫자는 어디서 시작해도 같은 답이다. 숫자마다 끝까지 다시 읽지 않는다
      if (/\d/.test(c)) while (i < original.length && /\d/.test(original[i])) i++
      continue
    }
    const op = matched[0]
    const after = i + op.length
    const maskedAway = [...op].every((_, k) => piece[i + k] === " ")
    if (maskedAway && !isFdDup(op)) {
      let j = after
      while (j < original.length && /\s/.test(original[j])) j++
      if (j < original.length) {
        const end = endOfRedirectTarget(original, j)
        for (let k = j; k < end && k < out.length; k++) out[k] = " "
        i = end
        continue
      }
    }
    i = after
  }
  return out.join("")
}

export type ShellFinding = { kind: "orca"; argv: Word[]; env: Record<string, Word> } | { kind: "deny"; reason: string } | { kind: "remote-shell"; program: string; argv: Word[] }

const basename = (s: string) => s.slice(s.lastIndexOf("/") + 1)

// xargs 가 입력에서 넣는 인자. replace 는 입력으로 바꿔 넣는 글자(-I)이고, 없으면 입력을 인자 끝에 붙인다. single 은 하나만 붙인다는 뜻이다(-n 1)
type Fed = { replace: string | null; single: boolean }

function fedBy(given: Map<string, string>): Fed {
  const replace = given.get("-I") ?? given.get("-i") ?? given.get("--replace")
  return { replace: replace === undefined ? null : replace || "{}", single: (given.get("-n") ?? given.get("--max-args")) === "1" }
}

// xargs 가 부르는 명령의 인자. 입력이 들어가는 자리는 펼친 값을 모르는 변수와 같다. 붙이는 수를 모르면 둘을 붙여 앞 옵션의 값 뒤에도 인자가 남게 한다
function fedArgs(argv: Word[], { replace, single }: Fed): Word[] {
  if (replace !== null) return argv.map((w) => (w.text.includes(replace) ? { ...w, dynamic: true } : w))
  const input: Word = { text: "$입력", dynamic: true }
  return [...argv, input, ...(single ? [] : [input])]
}

// 마지막 `/` 뒤가 글자 그대로인 실행 파일(`"$DIR/vite"`). 앞의 폴더가 변수여도 무엇을 부르는지 안다
const KNOWN_NAME = /\/[\w.+-]+$/
// orca 의 첫 위치 인자
const ORCA_GROUPS: ReadonlySet<string> = new Set(
  "account accounts agent agent-context automations computer environment orchestration plugin repo screenshot search status tab terminal wait worktree".split(" "),
)

// 다른 프로그램이 드물게 쓰는 원격 지정. `--host`, `--environment` 는 개발 서버와 배포 명령도 흔히 써서 값이 `environment:` 로 시작할 때만 넣는다
const orcaOnlyMark = (words: Word[]) =>
  words.some(
    ({ text }, i) => /^--(?:(?:on|pairing-code)(?:=|$)|(?:host|environment)=environment:)/.test(text) || (text.startsWith("environment:") && /^--(?:host|environment)$/.test(words[i - 1]?.text ?? "")),
  )

// 낱말 여럿으로 펼쳐질 수 있는 변수(`$VARS`, `$(cat .env)`, `"${ARGS[@]}"`). 실행기 뒤에서는 실행 파일일 수도, 그 앞의 대입이나 옵션일 수도 있다
const spreads = (w: Word) => w.dynamic && !KNOWN_NAME.test(w.text) && (!w.quoted || /^\$(?:@|\{\w+\[@\]\})$/.test(w.text))

// 펼쳐질 수 있는 변수(at)가 실행 파일이 아니라 그 뒤의 낱말(next)이 실행 파일인가(`env $VARS node …`).
// 바로 뒤(direct)가 orca 의 하위 명령이거나, orca 가 주로 쓰는 원격 지정이 있으면 변수가 orca 일 수 있어 아니라고 본다
function runsNext(words: Word[], at: number, next: number, direct: boolean): boolean {
  const { text } = words[next]
  const name = basename(text)
  if (name === "orca" || REMOTE_SHELLS.has(name)) return true
  if (text.startsWith("-") || (direct && ORCA_GROUPS.has(text))) return false
  return !orcaOnlyMark(words) && !words.slice(0, at).some((w) => w.text.startsWith("ORCA_ENVIRONMENT="))
}

// from 의 실행기를 겹친 만큼 벗긴다. exec 는 실제 실행 파일의 자리(없으면 -1), assigned 는 실행기가 환경 변수로 읽는 `이름=값` 인자의 자리다.
// guessed 면 실행 파일일 수도 있는 변수를 지나왔다
function unwrap(words: Word[], from: number): { exec: number; assigned: Set<number>; fed: Fed | null; guessed: boolean } {
  const assigned = new Set<number>()
  let fed: Fed | null = null
  let i = from
  // 지나온 변수 가운데 실행 파일일 수 있는 첫 자리
  let maybe = -1
  // 바로 앞이 그런 변수다. 사이에 대입이나 다른 실행기가 있으면 변수는 실행 파일이 아니다
  let direct = false
  const skipRedirects = () => {
    for (let found = i < words.length ? redirectOf(words[i]) : null; found; found = i < words.length ? redirectOf(words[i]) : null) i += found.rest === "" ? 2 : 1
  }
  for (;;) {
    skipRedirects()
    if (i >= words.length) return { exec: maybe, assigned, fed, guessed: maybe >= 0 }
    const name = basename(words[i].text)
    const rule = RUNNERS.get(name)
    if (!rule) return { exec: maybe < 0 || runsNext(words, maybe, i, direct) ? i : maybe, assigned, fed, guessed: maybe >= 0 }
    direct = false
    const given = new Map<string, string>()
    for (i++, skipRedirects(); i < words.length && words[i].text.startsWith("-"); i++, skipRedirects()) {
      const t = words[i].text
      if (t === "--") {
        i++
        break
      }
      if (t.startsWith("--")) {
        const eq = t.indexOf("=")
        if (eq > 0) given.set(t.slice(0, eq), t.slice(eq + 1))
        else given.set(t, rule.long?.includes(t) ? (words[++i]?.text ?? "") : "")
        continue
      }
      for (let k = 1; k < t.length; k++) {
        const takes = rule.short?.includes(t[k])
        if (!takes && !rule.attached?.includes(t[k])) {
          given.set(`-${t[k]}`, "")
          continue
        }
        const rest = t.slice(k + 1)
        given.set(`-${t[k]}`, takes && rest === "" ? (words[++i]?.text ?? "") : rest)
        break
      }
    }
    // command -v 와 -V 는 실행하지 않고 찾기만 한다
    if (name === "command" && (given.has("-v") || given.has("-V"))) return { exec: -1, assigned, fed, guessed: maybe >= 0 }
    if (name === "xargs") fed = fedBy(given)
    for (let left = rule.operands ?? 0; ; i++) {
      skipRedirects()
      if (i >= words.length) break
      const operand = left > 0
      if (rule.assigns && words[i].text.includes("=")) assigned.add(i)
      else if (operand) left--
      else if (!spreads(words[i])) break
      else if (maybe < 0) maybe = i
      direct = !operand && !assigned.has(i)
    }
  }
}

// 조각 꼬리의 괄호와 공백을 떼어 낸다. `{}` 는 묶음이 아니라 xargs 가 입력으로 바꿔 넣는 낱말이라 남긴다
function trimTail(text: string): string {
  let end = text.length
  while (end > 0 && /[)}\s]/.test(text[end - 1]) && !text.startsWith("{}", end - 2)) end--
  return text.slice(0, end)
}

function guardedEnv(env: Record<string, Word>): string | null {
  for (const name of GUARDED_VARS) {
    const w = env[name]
    if (!w) continue
    // ORCA_ENVIRONMENT 는 orcaCall 이 대상으로 판정한다
    if (name === "ORCA_ENVIRONMENT") continue
    return name
  }
  return null
}

// 이미 다 읽은 글마다 찾은 것과, 그 안에서 명령 치환을 따라 들어간 겹의 수
type Findings = Map<string, { found: ShellFinding[]; height: number }>

export const shellFindings = (command: string): ShellFinding[] => [...eachFinding(command, new Map())]

// 찾는 대로 하나씩 낸다. 막을 것을 찾으면 남은 글을 읽지 않는다.
// 치환 안의 heredoc 은 치환으로도 본문으로도 읽혀 겹마다 두 배로 늘므로, 같은 글은 한 번만 읽는다
function* eachFinding(command: string, known: Findings, depth = 0): Generator<ShellFinding, number> {
  if (depth > MAX_DEPTH) {
    yield { kind: "deny", reason: "명령 치환이 너무 깊어 확인할 수 없다" }
    return Infinity
  }
  const before = known.get(command)
  if (before && depth + before.height <= MAX_DEPTH) {
    yield* before.found
    return before.height
  }
  const found: ShellFinding[] = []
  const height = yield* collected(findingsOf(command, known, depth), found)
  known.set(command, { found, height })
  return height
}

function* collected(findings: Generator<ShellFinding, number>, into: ShellFinding[]): Generator<ShellFinding, number> {
  for (;;) {
    const { done, value } = findings.next()
    if (done) return value
    into.push(value)
    yield value
  }
}

function* findingsOf(command: string, known: Findings, depth: number): Generator<ShellFinding, number> {
  const subs = substitutions(stripHeredocs(command))
  let height = 0
  for (const inner of subs.inner) height = Math.max(height, 1 + (yield* eachFinding(inner, known, depth + 1)))
  // 구분자를 인용하지 않은 heredoc 본문은 셸이 명령 치환을 실행한다. 본문의 따옴표는 글자일 뿐이다
  for (const body of unquotedHeredocBodies(command)) {
    for (const inner of substitutions(body, true).inner) height = Math.max(height, 1 + (yield* eachFinding(inner, known, depth + 1)))
  }
  const text = subs.text
  const masked = maskText(text)
  for (const { start, end } of pieces(masked)) {
    // 괄호와 중괄호 묶음은 조각 머리와 꼬리에서 떼어 낸다
    // 가린 글에서 공백이 된 자리(주석, 리다이렉션)는 원문에서도 지운다. `&>` 뒤에 남은 파일 이름도 지운다.
    const slice = text.slice(start, end)
    const piece = slice
      .split("")
      .map((c, k) => (masked[start + k] === " " ? " " : c))
      .join("")
    const visible = blankMaskedRedirectTargets(slice, piece)
    // 첫 낱말에 변수가 있고 원격 지정 글자가 있으면 머리를 떼지 않는다. 실행 파일 자리가 변수인 원격 호출로 보아 아래에서 막는다
    const dynamicHead = /^[\s({]*(?![\s({])\S*\$/.test(visible) && REMOTE_MARK.test(visible)
    const raw = trimTail(visible.slice(dynamicHead ? 0 : (BLOCK_HEAD.exec(masked.slice(start, end))?.[0].length ?? 0)).replace(/^[\s({]+/, ""))
    const words = shellWords(raw)
    const env: Record<string, Word> = {}
    let head = 0
    // 앞에서 뗀 실행기(sudo, time)의 자리. 그 옵션과 `이름=값` 인자는 조각 머리에 남아 있어 여기서부터 벗긴다
    let wrapper = -1
    while (head < words.length) {
      const w = words[head]
      const m = ASSIGN.exec(w.text)
      // 명령 앞의 리다이렉션(>/dev/null, 2> err, <in)은 실행 파일이 아니다. 연산자만 있으면 다음 낱말도 대상이라 건너뛴다
      const redirect = redirectOf(w)
      if (redirect) {
        if (redirect.rest === "") head++
      } else if (m && isAssign(w)) {
        env[m[1]] = { text: m[2], dynamic: w.dynamic }
        if (wrapper >= 0 && !RUNNERS.get(words[wrapper].text)?.assigns) wrapper = -1
      } else if (PREFIXES.has(w.text)) wrapper = RUNNERS.has(w.text) ? head : -1
      else break
      head++
    }
    const first = words[head]
    if (first && ["export", "declare", "typeset", "readonly", "read"].includes(first.text)) {
      for (const w of words.slice(head + 1)) {
        const m = ASSIGN.exec(w.text)
        const name = m ? m[1] : w.text
        if (!GUARDED_VARS.has(name)) continue
        if (m && name === "ORCA_ENVIRONMENT" && isLocal({ text: m[2], dynamic: w.dynamic })) continue
        yield { kind: "deny", reason: `\`${name}\` 를 셸 변수로 바꾸면 뒤 호출의 대상과 정책을 확인할 수 없다` }
      }
      continue
    }
    if (!first) {
      const name = Object.keys(env).find((n) => GUARDED_VARS.has(n) && !(n === "ORCA_ENVIRONMENT" && isLocal(env[n])))
      if (name) yield { kind: "deny", reason: `\`${name}\` 를 셸 변수로 두면 뒤 호출의 대상과 정책을 확인할 수 없다` }
      continue
    }
    // 실행 위치의 낱말(조각 머리, 또는 env, timeout 같은 실행기 뒤)은 따옴표로 감싸도 실행 파일이다.
    // 그 밖 자리의 따옴표 낱말(커밋 메시지의 'orca' 같은)은 인자라서 보지 않는다
    // time -p, exec -a 처럼 PREFIXES 로 먼저 뗀 실행기는 옵션이 조각 머리에 남는다. command -v 와 -V 는 실행하지 않고 찾기만 한다
    const before = first.text.startsWith("-") && head > 0 ? words[head - 1].text : ""
    const runner = RUNNERS.has(basename(first.text)) || (RUNNERS.has(before) && !(before === "command" && /^-\w*[vV]/.test(first.text)))
    const shell = words.find((w, i) => (i === head && SHELLS.has(basename(w.text))) || (i > head && runner && RUN_SHELLS.has(basename(w.text))))
    const { exec, assigned, fed, guessed } = unwrap(words, wrapper < 0 ? head : wrapper)
    // printf, echo 같은 일반 명령의 인자로 든 orca 는 실행되지 않으므로 보지 않는다
    const at = exec >= 0 && basename(words[exec].text) === "orca" ? exec : words.findIndex((w, i) => i >= head && basename(w.text) === "orca" && (i === head || runner))
    // 원격 셸도 조각 머리이거나 실행기(timeout 10 ssh ...) 뒤에 있으면 실제로 실행된다
    // 변수를 지나온 자리는 그 변수가 실행 파일일 수 있어(`command $CMD ssh --on …`) 쓰지 않는다
    const remoteAt =
      exec >= 0 && !guessed && REMOTE_SHELLS.has(basename(words[exec].text)) ? exec : words.findIndex((w, i) => i >= head && REMOTE_SHELLS.has(basename(w.text)) && (i === head || runner))
    let found: ShellFinding | null = null
    // 실행기를 벗긴 자리가 변수면 인자에 든 orca 나 ssh 가 아니라 그 변수가 실행된다
    if (exec > head && exec !== at && exec !== remoteAt && words[exec].dynamic && !KNOWN_NAME.test(words[exec].text) && REMOTE_MARK.test(raw)) {
      yield { kind: "deny", reason: DYNAMIC_EXEC }
      continue
    }
    // ssh <목적지> orca ... 는 목적지에서 orca 를 실행한다. 원격 셸이 orca 보다 앞이면 목적지를 먼저 검사하고,
    // 뒤의 orca 인자도 같은 규칙으로 판정한다(상대가 아닌 서버로 가는 원격 호출도 닫힌 쪽으로 둔다)
    if (remoteAt >= 0 && (at < 0 || remoteAt < at)) yield { kind: "remote-shell", program: basename(words[remoteAt].text), argv: withoutRedirects(words.slice(remoteAt + 1)) }
    if (at >= 0) {
      // env X=Y orca 처럼 앞에 둔 대입도 orca 의 환경이다
      for (let i = head; i < at; i++) {
        const w = words[i]
        const m = ASSIGN.exec(w.text)
        if (m && (isAssign(w) || assigned.has(i))) env[m[1]] = { text: m[2], dynamic: w.dynamic }
      }
      // 인자 사이의 리다이렉트와 그 대상(> $파일, 2> err)은 orca 인자가 아니다
      const argv = withoutRedirects(words.slice(at + 1))
      found = { kind: "orca", argv: fed && at === exec ? fedArgs(argv, fed) : argv, env }
    } else if (remoteAt >= 0) continue
    else if (first.dynamic && REMOTE_MARK.test(raw)) yield { kind: "deny", reason: DYNAMIC_EXEC }
    else if (shell && /\borca\b/.test(raw) && REMOTE_MARK.test(raw)) {
      yield { kind: "deny", reason: `\`${basename(shell.text)}\` 를 거친 orca 원격 호출은 인자를 확인할 수 없다. orca 를 직접 부른다` }
    }
    if (!found) continue
    const guarded = guardedEnv(env)
    if (guarded) yield { kind: "deny", reason: `\`${guarded}\` 로 두 맥 경계가 읽는 대상이나 파일을 바꾸지 않는다` }
    yield found
  }
  return height
}

// 원격 셸 인자의 목적지(URL 의 호스트, user@host:경로 의 host)가 보호한 상대의 이름, id, 주소와 같은가. 정책이 없으면 볼 목록이 없다
// 목적지가 변수나 명령 치환이면 펼친 값을 확인할 수 없어 DYNAMIC_TARGET 을 낸다. ssh 류는 첫 피연산자(목적지)와 scp, rsync 의
// host:경로 꼴, curl 류는 URL 의 호스트 자리만 본다. 본문이나 헤더 값의 변수는 목적지가 아니라 보지 않는다
export const DYNAMIC_TARGET = "<변수>"
// ssh 류의 목적지를 주소(URL)로 적은 꼴(ssh://[user@]host[:port][/경로])의 앞부분. 호스트는 그 뒤부터 첫 `/` 앞까지에 있다
const SSH_URL = /^(?:ssh|scp|sftp|rsync):\/\//i

// 원격 셸마다 값을 받는 옵션. 여기 없는 옵션은 값이 없다고 읽는다.
//   short  값을 받는 한 글자 옵션. 묶어 쓴 옵션(-vp 22)은 값을 받는 글자가 나올 때까지 읽고, 남은 글자가 없으면 다음 낱말이 값이다
//   number 뒤의 글이 숫자나 변수일 때만 값으로 읽는 한 글자 옵션
//   long   값을 받는 긴 옵션. `=` 로 잇지 않았으면 다음 낱말이 값이다. all 은 모든 긴 옵션이 값을 받는다고 읽는다
// 한 프로그램에 줄이 여럿이면 줄마다 따로 읽어 하나라도 상대에 닿으면 막는다. 운영체제마다 값을 받는 글자가 달라도 접속할 곳을 놓치지 않게 하려는 것이다
type RemoteOptions = { short: string; number?: string; long?: ReadonlySet<string> | "all" }
const optionNames = (list: string): ReadonlySet<string> => new Set(list.trim().split(/\s+/))
const NC_LINUX = "IiMmOPpqsTVWwXx"
const NC_MACOS = "bGHIiJKLpswXx"
const REMOTE_OPTIONS_TAKING_VALUE: Readonly<Record<string, readonly RemoteOptions[]>> = {
  // 출처: OpenSSH 9.6p1 의 ssh(1), scp(1), sftp(1) SYNOPSIS. macOS 도 OpenSSH 를 쓴다
  ssh: [{ short: "BbcDEeFIiJLlmOoPpQRSWw" }],
  scp: [{ short: "cDFiJloPSX" }],
  sftp: [{ short: "BbcDFiJloPRSsX" }],
  // 출처: rsync 3.2 의 rsync(1) OPTION SUMMARY. macOS 의 openrsync(1) 에서 확인한 -e, -B, -f 도 값을 받는다
  rsync: [
    {
      short: "BefMT@",
      long: optionNames(`--info --debug --stderr --backup-dir --suffix --confine-root --chmod --checksum-choice --cc --block-size --rsh --rsync-path --max-delete --max-size --min-size
        --max-alloc --partial-dir --usermap --groupmap --chown --timeout --contimeout --modify-window --temp-dir --compare-dest --copy-dest --link-dest --compress-choice --zc
        --compress-level --zl --skip-compress --filter --exclude --exclude-from --include --include-from --files-from --copy-as --address --port --sockopts --outbuf --remote-option
        --out-format --log-file --log-file-format --password-file --early-input --bwlimit --stop-after --stop-at --write-batch --only-write-batch --read-batch --protocol --iconv
        --checksum-seed --config --dparam`),
    },
  ],
  // 출처: 리눅스는 netcat-openbsd 1.226 의 nc(1), macOS 는 Apple 의 nc(1) 과 `nc -h`. 한쪽에만 있는 글자는 다른 쪽에서도 값을 받는다고 읽고,
  // 양쪽의 뜻이 다른 글자(-b, -M, -m, -O, -c, -o)는 갈라 읽는다. -c, -e, -g, -o 는 netcat-traditional 의 옵션이다.
  // macOS 의 -N 은 횟수를 받고 리눅스의 -N 은 값이 없다. `nc -N 호스트 $PORT` 의 포트를 목적지로 읽지 않게 숫자일 때만 값으로 읽는다
  nc: [{ short: `${NC_LINUX}cegoGHJKL` }, { short: `${NC_MACOS}PqTVWeg`, number: "N" }, { short: `${NC_MACOS}PqTVWeg`, number: "N", long: "all" }],
  // 출처: mosh 1.4.0 의 mosh(1)
  mosh: [{ short: "p", long: optionNames("--client --server --ssh --predict --port --family --bind-server --experimental-remote-ip") }],
  // 출처: GNU inetutils 2.5 의 `telnet --help` 와 BSD 의 telnet(1)
  telnet: [{ short: "beklnPSsX", long: optionNames("--bind --escape --user --trace --disable-auth --realm") }],
  // 출처: `curl --help all`(8.5.0)
  curl: [
    {
      short: "AbCcDdEeFHKmoPQrTtUuwXxYyz",
      long: optionNames(`--abstract-unix-socket --alt-svc --aws-sigv4 --cacert --capath --cert --cert-type --ciphers --config --connect-timeout --connect-to --continue-at --cookie --cookie-jar
        --create-file-mode --crlfile --curves --data --data-ascii --data-binary --data-raw --data-urlencode --delegation --dns-interface --dns-ipv4-addr --dns-ipv6-addr --dns-servers
        --doh-url --dump-header --egd-file --engine --etag-compare --etag-save --expect100-timeout --form --form-string --ftp-account --ftp-alternative-to-user --ftp-method --ftp-port
        --ftp-ssl-ccc-mode --happy-eyeballs-timeout-ms --header --hostpubmd5 --hostpubsha256 --hsts --interface --ipfs-gateway --json --keepalive-time --key --key-type --krb --libcurl
        --limit-rate --local-port --login-options --mail-auth --mail-from --mail-rcpt --max-filesize --max-redirs --max-time --netrc-file --noproxy --oauth2-bearer --output --output-dir
        --parallel-max --pass --pinnedpubkey --preproxy --proto --proto-default --proto-redir --proxy --proxy-cacert --proxy-capath --proxy-cert --proxy-cert-type --proxy-ciphers
        --proxy-crlfile --proxy-header --proxy-key --proxy-key-type --proxy-pass --proxy-pinnedpubkey --proxy-service-name --proxy-tls13-ciphers --proxy-tlsauthtype --proxy-tlspassword
        --proxy-tlsuser --proxy-user --proxy1.0 --pubkey --quote --random-file --range --rate --referer --request --request-target --resolve --retry --retry-delay --retry-max-time
        --sasl-authzid --service-name --socks4 --socks4a --socks5 --socks5-gssapi-service --socks5-hostname --speed-limit --speed-time --stderr --telnet-option --tftp-blksize --time-cond
        --tls-max --tls13-ciphers --tlsauthtype --tlspassword --tlsuser --trace --trace-ascii --trace-config --unix-socket --upload-file --url --url-query --user --user-agent --variable
        --write-out`),
    },
  ],
  // 출처: `wget --help`(1.21.4). --backups, --report-speed, --restrict-file-names 는 `=` 로 붙인 값만 받아 넣지 않는다
  wget: [
    {
      short: "AaBDeIilOoPQRTtUwX",
      long: optionNames(`--execute --output-file --append-output --input-file --base --config --rejected-log --tries --retry-on-http-error --output-document --start-pos --progress
        --timeout --dns-timeout --connect-timeout --read-timeout --wait --waitretry --quota --bind-address --limit-rate --prefer-family --user --password --use-askpass
        --local-encoding --remote-encoding --directory-prefix --cut-dirs --http-user --http-password --default-page --header --compression --max-redirect --proxy-user --proxy-password
        --referer --user-agent --load-cookies --save-cookies --post-data --post-file --method --body-data --body-file --secure-protocol --certificate --certificate-type --private-key
        --private-key-type --ca-certificate --ca-directory --crl-file --pinnedpubkey --random-file --ciphers --hsts-file --ftp-user --ftp-password --warc-file --warc-header
        --warc-max-size --warc-dedup --warc-tempdir --level --accept --reject --accept-regex --reject-regex --regex-type --domains --exclude-domains --follow-tags --ignore-tags
        --include-directories --exclude-directories`),
    },
  ],
}
// 접속할 주소를 값으로 받는 옵션. nc 의 -x 는 프록시, -g 는 거쳐 가는 주소다
const ADDRESS_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  curl: optionNames("--url -x --proxy --preproxy --proxy1.0 --socks4 --socks4a --socks5 --socks5-hostname --doh-url --dns-servers --ipfs-gateway"),
  wget: optionNames("-i --input-file -B --base"),
  nc: optionNames("-x -g"),
}
// 값의 일부가 접속할 곳을 정하는 옵션. 값이 변수 하나뿐이면 무엇이 들었는지 몰라 막는다. rsync -e 는 값이 변수여도 전부터 막지 않아 넣지 않는다
const TARGET_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  curl: optionNames("--connect-to --resolve"),
  wget: optionNames("-i --input-file -e --execute"),
  mosh: optionNames("--ssh"),
  rsync: optionNames("--rsh"),
}
const SOLE_VARIABLE = /^\$\{?\w+\}?$/

// given 은 명령에 적은 꼴이다. 묶어 썼으면 그 옵션만 떼어 낸 꼴이다
type RemoteOption = { name: string; value: Word; given: string[] }
type RemoteArgs = { options: RemoteOption[]; operands: Word[] }

// 원격 셸의 인자를 값을 받은 옵션과 피연산자로 나눈다. ssh 는 목적지 뒤의 옵션까지 읽고, 그다음 피연산자부터는 원격 명령이라 읽지 않는다
const ATTACHED_NUMBER = /\d*(?:$|\$)/y

function readArgs(program: string, argv: Word[], { short, number, long }: RemoteOptions): RemoteArgs {
  const options: RemoteOption[] = []
  const operands: Word[] = []
  for (let i = 0; i < argv.length; i++) {
    const { text, dynamic } = argv[i]
    if (text === "--" && program !== "ssh") {
      operands.push(...argv.slice(i + 1))
      break
    }
    if (!text.startsWith("-") || text === "-") {
      if (program === "ssh" && operands.length > 0) break
      operands.push(argv[i])
    } else if (text.startsWith("--")) {
      const eq = text.indexOf("=")
      if (eq > 0) options.push({ name: text.slice(0, eq), value: { text: text.slice(eq + 1), dynamic }, given: [text] })
      else if ((long === "all" || long?.has(text)) && i + 1 < argv.length) options.push({ name: text, value: argv[++i], given: [text, argv[i].text] })
    } else {
      // 변수가 섞인 묶음(-$X)은 변수 뒤의 글자를 옵션으로 읽지 않는다
      // 붙여 쓴 값은 옵션 글자 바로 뒤에서만 맞춘다. 글자마다 남은 글을 다시 읽으면 긴 묶음에서 훅의 시간 한도를 넘긴다
      const numberAt = (at: number) => {
        if (at === text.length) return /^\d+$|\$/.test(argv[i + 1]?.text ?? "")
        ATTACHED_NUMBER.lastIndex = at
        return ATTACHED_NUMBER.test(text)
      }
      const takesValue = (at: number) => short.includes(text[at]) || (number?.includes(text[at]) && numberAt(at + 1))
      let k = 1
      while (k < text.length && !takesValue(k) && text[k] !== "$") k++
      // nc -l 은 접속하지 않고 이 컴퓨터에서 연결을 기다린다. 뒤의 낱말은 기다릴 주소와 포트다
      if (program === "nc" && text.slice(1, k).includes("l")) return { options, operands: [] }
      if (k === text.length || text[k] === "$") continue
      const name = `-${text[k]}`
      const rest = text.slice(k + 1)
      if (rest !== "") options.push({ name, value: { text: rest, dynamic }, given: [name + rest] })
      else if (i + 1 < argv.length) options.push({ name, value: argv[++i], given: [name, argv[i].text] })
    }
  }
  return { options, operands }
}

const readings = (program: string, argv: Word[]): RemoteArgs[] => (REMOTE_OPTIONS_TAKING_VALUE[program] ?? [{ short: "" }]).map((rule) => readArgs(program, argv, rule))

// [user@]host[:port] 의 host. 대괄호 없이 적은 IPv6 주소는 콜론에서 자르지 않는다
function hostOf(address: string): string {
  const host = address.replace(/^.*@/s, "")
  const bracketed = /^\[([^\]]*)\]/.exec(host)
  if (bracketed) return bracketed[1]
  return isIPv6(host) ? host : host.split(":")[0]
}

// 같은 IPv6 주소를 줄여 적은 꼴과 풀어 적은 꼴이 같아지게 한다
function sameHost(host: string): string {
  const lower = host.toLowerCase().replace(/^\[(.*)\]$/, "$1")
  const address = lower.replace(/%.*$/s, "")
  return isIPv6(address) ? new URL(`http://[${address}]/`).hostname.slice(1, -1) : lower
}

const isWeb = (program: string) => program === "curl" || program === "wget"

// 주소의 호스트 자리에 적힌 글. 변수 펼침(`${값:-글}`)은 안의 글자를 가르지 않게 변수 이름 하나로 줄인다
const webHost = (text: string) =>
  hostOf(
    text
      .replace(/\$\{[^}]*\}?/g, "$V")
      .replace(/^[a-z][a-z\d+.-]*:\/\//i, "")
      .split(/[/?#\\]/)[0],
  )

// 옵션과 주소 여럿으로 펼쳐지는 낱말(`"${ARGS[@]}"`, `"$@"`, `${값:+-v}`). 주소를 변수로 적은 것이 아니라 막지 않는다
const EXPANDED_ARGS = /^\$(?:[@*]$|\{\w+(?:\[[@*]\]|:?\+))/

// 옵션의 값으로 적은 주소. wget -i 의 값은 파일 이름일 수도 있어, 변수가 들었으면 `://` 가 있을 때만 주소로 본다
const optionAddresses = (program: string, { options }: RemoteArgs): Word[] =>
  options.filter(({ name, value }) => ADDRESS_OPTIONS[program]?.has(name) && !(/^(?:-i|--input-file)$/.test(name) && value.dynamic && !value.text.includes("://"))).map((o) => o.value)

// curl --connect-to 이름:포트:주소:포트 와 --resolve 이름:포트:주소[,주소] 의 주소. 앞의 두 칸은 바꾸기 전의 이름과 포트다
const mappedHosts = (program: string, { options }: RemoteArgs): string[] =>
  options.flatMap(({ name, value }) => {
    if (program !== "curl" || !(name === "--connect-to" || name === "--resolve")) return []
    const mapped = /^[+-]?(?:\[[^\]]*\]|[^:]*):[^:]*:(.*)$/s.exec(value.text.replace(/\$\{[^}]*\}?/g, "$V"))
    return mapped ? mapped[1].split(",").map(hostOf) : []
  })

// 호스트 자리가 변수인 주소
const dynamicAddress = (w: Word) => w.dynamic && webHost(w.text).includes("$") && (w.text.includes("://") || !EXPANDED_ARGS.test(w.text))

function dynamicDestination(program: string, args: RemoteArgs): boolean {
  if (args.options.some(({ name, value }) => TARGET_OPTIONS[program]?.has(name) && value.dynamic && SOLE_VARIABLE.test(value.text))) return true
  if (optionAddresses(program, args).some(dynamicAddress)) return true
  if (isWeb(program)) return args.operands.some(dynamicAddress)
  const { operands } = args
  if (program === "scp" || program === "rsync" || program === "sftp") {
    // 변수 뒤에 `:` 가 있으면 호스트 자리의 변수일 수 있다
    const beforeColon = (s: string) => s.includes("$") && s.indexOf("$") < s.lastIndexOf(":")
    return operands.some((w) => w.dynamic && (w.text.startsWith("$") || beforeColon(w.text) || (SSH_URL.test(w.text) && w.text.replace(SSH_URL, "").split("/")[0].includes("$"))))
  }
  return operands.length > 0 && operands[0].dynamic
}

// ssh 옵션이 실제 접속 호스트를 바꾸는 자리(-o HostName=, -o ProxyJump=, -o ProxyCommand=, -J)의 값들. 값이 변수면 DYNAMIC_TARGET
const HOST_OPTIONS = /^(hostname|proxyjump|proxycommand|hostkeyalias)\s*[= ]\s*(.*)$/is

function optionHosts(options: RemoteOption[]): string[] {
  const out: string[] = []
  for (const { name, value } of options) {
    const m = name === "-J" ? ["", "proxyjump", value.text] : name === "-o" ? HOST_OPTIONS.exec(value.text) : null
    if (!m) continue
    if (value.dynamic) out.push(DYNAMIC_TARGET)
    // ProxyCommand 는 명령 글이라 낱말마다 본다. 그 밖은 쉼표로 이은 [user@]host[:port] 목록이다
    const parts = m[1].toLowerCase() === "proxycommand" ? m[2].split(/\s+/) : m[2].split(",")
    for (const part of parts) out.push(hostOf(part.replace(SSH_URL, "")))
  }
  return out
}

// 원격 셸 인자를 옵션(-F, -o, -J 처럼 ssh 설정을 바꾸는 것)과 접속 목적지 호스트로 나눈다.
//   ssh, sftp, mosh, nc, telnet  옵션 값을 건너뛴 첫 피연산자가 목적지다. 그 뒤는 원격 명령과 인자라 보지 않는다. nc 는 프록시도 본다
//                                ssh://host/경로 꼴이면 그 호스트다
//   scp, rsync                   host:경로 꼴과 scp://host/경로 꼴의 피연산자마다 host 가 목적지다
//   curl, wget                   피연산자와 주소를 받는 옵션(ADDRESS_OPTIONS)의 값에서 호스트가 목적지다
const SSH_CONFIG_OPTS = new Set(["-F", "-o", "-J"])
const SSH_CLIENTS = new Set(["ssh", "scp", "sftp"])

export function destinations(program: string, argv: Word[]): { hosts: string[]; sshArgs: string[] } {
  const read = readings(program, argv)
  return {
    hosts: [...new Set(read.flatMap((args) => hostsOf(program, args)))],
    sshArgs: SSH_CLIENTS.has(program) ? read.flatMap(({ options }) => options.filter((o) => SSH_CONFIG_OPTS.has(o.name)).flatMap((o) => o.given)) : [],
  }
}

function hostsOf(program: string, args: RemoteArgs): string[] {
  if (isWeb(program)) {
    const hosts = [...args.operands, ...optionAddresses(program, args)].map(({ text }) => {
      try {
        // 숫자로 적은 IPv4 주소도 점으로 나눈 꼴이 된다
        return new URL(text.includes("://") ? text : `http://${text}`).hostname
      } catch {
        // 포트가 변수면 URL 로 읽지 못한다
        return webHost(text)
      }
    })
    return [...hosts, ...mappedHosts(program, args)]
  }
  // `호스트:경로` 의 호스트. 경로에도 `@` 와 `:` 가 올 수 있어 먼저 떼어 낸다. 경로만 적었으면 null 이다
  const remoteHost = (s: string) => {
    const m = /^((?:[^/:[\]]*@)?\[[^\]/]*\]|[^/:]+):/.exec(s)
    return m ? hostOf(m[1]) : null
  }
  const urlHost = (s: string) => (SSH_URL.test(s) ? hostOf(s.replace(SSH_URL, "").split("/")[0]) : null)
  const operands = args.operands.map((w) => w.text)
  if (program === "scp" || program === "rsync") {
    return operands.flatMap((op) => urlHost(op) ?? remoteHost(op) ?? [])
  }
  const target = operands.slice(0, 1).map((op) => {
    // 대괄호 없이 적은 IPv6 주소의 콜론은 경로의 앞이 아니다
    const path = program === "sftp" && !isIPv6(op.replace(/^[^/:]*@/, ""))
    return urlHost(op) ?? (path ? remoteHost(op) : null) ?? hostOf(op)
  })
  return [...target, ...optionAddresses(program, args).map((w) => webHost(w.text))]
}

// ssh 설정(Host 별칭, HostName, ProxyJump)과 명령의 -F, -o, -J 를 거친 실제 접속 호스트를 `ssh -G` 로 읽는다. 접속은 하지 않는다.
// 읽지 못하면 빈 목록이다
export function sshResolved(sshArgs: string[], host: string, timeout = 3_000): string[] {
  if (!host || host.startsWith("-")) return []
  const done = probe("ssh", ["-G", ...sshArgs, host], { timeout })
  if (done.status !== 0) return []
  return done.stdout.split("\n").flatMap((line) => {
    const [key, ...rest] = line.trim().split(/\s+/)
    if (key !== "hostname" && key !== "proxyjump") return []
    return rest
      .join(" ")
      .split(",")
      .map((h) => hostOf(h.replace(SSH_URL, "")))
  })
}

const SSH_FAMILY = new Set(["ssh", "scp", "sftp", "mosh", "rsync"])

export function remoteShellTarget(argv: Word[], policy: Loaded<MachinePolicy>, program = "ssh", resolve: (sshArgs: string[], host: string) => string[] = sshResolved): string | null {
  if (!policy.ok) return null
  const read = readings(program, argv)
  if (read.some((args) => dynamicDestination(program, args))) return DYNAMIC_TARGET
  const marks = new Set(policy.value.peers.flatMap((p) => [p.id, ...p.names, ...p.addresses]).map(sameHost))
  const viaOptions = SSH_CLIENTS.has(program) ? read.flatMap(({ options }) => optionHosts(options)) : []
  if (viaOptions.includes(DYNAMIC_TARGET)) return DYNAMIC_TARGET
  const { hosts, sshArgs } = destinations(program, argv)
  const resolved = SSH_FAMILY.has(program) ? hosts.flatMap((host) => resolve(sshArgs, host)) : []
  return [...viaOptions, ...hosts, ...resolved].map(sameHost).find((host) => marks.has(host)) ?? null
}

// ssh -G 를 한 명령에서 부를 수 있는 시간의 합. 넘기면 조회에 실패했을 때처럼 풀지 못한 이름으로 둔다
const SSH_BUDGET_MS = 5_000

// 명령 하나를 판정하는 동안 같은 것을 다시 조회하지 않게 한다. 되풀이한 호출마다 git, ssh, orca 를 띄우면 훅의 제한 시간을 넘긴다
function lookups(ctx: Context): { ctx: Context; resolve: (sshArgs: string[], host: string) => string[]; known: Findings } {
  const once = <T>(make: () => T) => {
    let made: { value: T } | null = null
    return () => (made ??= { value: make() }).value
  }
  const policy = once(() => ctx.policy ?? loadMachinePolicy())
  const repo = once(() => (ctx.repo === undefined ? repoIdentity(ctx.cwd) : ctx.repo))
  const repoConfig = once(() => ctx.repoConfig ?? loadRepoConfig(repoConfigPath(ctx.cwd)))
  const visibility = once(() => (ctx.visibility ?? quickVisibility)(ctx.cwd))
  const privateWords = once(() => ctx.privateWords ?? readPrivateWords())
  const inbox = once(() => inboxMessages())
  const hosts = new Map<string, string[]>()
  let left = SSH_BUDGET_MS
  return {
    known: new Map(),
    ctx: {
      cwd: ctx.cwd,
      agent: ctx.agent,
      visibility,
      sender: ctx.sender ?? ((id) => senderIn(inbox(), id)),
      get policy() {
        return policy()
      },
      get repo() {
        return repo()
      },
      get repoConfig() {
        return repoConfig()
      },
      get privateWords() {
        return privateWords()
      },
    },
    resolve: (sshArgs, host) => {
      const key = JSON.stringify([sshArgs, host])
      let found = hosts.get(key)
      if (found === undefined) {
        const started = performance.now()
        found = left > 0 ? sshResolved(sshArgs, host, Math.ceil(Math.min(3_000, left))) : []
        left -= performance.now() - started
        hosts.set(key, found)
      }
      return found
    },
  }
}

export const judgeShell = (command: string, ctx: Context): Verdict => shellJudge(ctx)(command)

// 여러 글을 차례로 판정할 때 조회한 것을 함께 쓴다
export function shellJudge(given: Context): (command: string) => Verdict {
  const found = lookups(given)
  return (command) => judgeWith(command, found)
}

function judgeWith(command: string, { ctx, resolve, known }: ReturnType<typeof lookups>): Verdict {
  for (const found of eachFinding(command, known)) {
    if (found.kind === "deny") return deny(found.reason)
    if (found.kind === "remote-shell") {
      const policy = ctx.policy ?? loadMachinePolicy()
      const hit = remoteShellTarget(found.argv, policy, found.program, resolve)
      if (hit === DYNAMIC_TARGET) return deny(`\`${found.program}\` 의 목적지가 변수나 명령 치환이라 보호한 상대 맥인지 확인할 수 없다. 목적지를 글자 그대로 적는다`)
      if (hit) return deny(`\`${found.program}\` 로 보호한 상대 맥(${hit})에 접속하지 않는다`)
      continue
    }
    const verdict = judgeOrca(orcaCall(found.argv, found.env), ctx)
    if (!verdict.allow) return verdict
  }
  return { allow: true }
}
