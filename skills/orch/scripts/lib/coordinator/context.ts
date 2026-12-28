// 새 꼴 명령의 문맥 기본값. 명령 표(commands.ts)의 context 칸에 든 인자를 사용자가 주지 않았으면 「명시 > 문맥 > 설정」 순서로 채운다.
// 진입점(bin/orch.ts)만 부른다. 옛 꼴은 문맥을 읽지 않는다(스펙 DECISION18). 계약은 docs/features/orch/orch-cli/design.md 의 「문맥 풀기」 다.
//
// 출처:
//     repo       작업 폴더가 git 저장소 안이면 그 주 checkout(mainCheckout). 밖이면 채우지 않는다
//     run        `orca orchestration run-current` 의 run.id(5초 제한), 못 읽으면 기준 저장소 설정의 finish.run.
//                required 인 run 을 끝내 못 채우면 오류에 lib/coordinator/run-guidance.ts 의 다음 명령(Run 을 만들고 루프에 묶기)을 붙인다.
//                runFrom 이 run-current 인 명령(worker send)은 설정으로 대신하지 않는다.
//     specs-dir  기준 저장소 설정의 finish.specs_dir(주 checkout 기준 상대경로), 없으면 pathOf('specs', 기준 저장소)
//     loop-repo  기준 저장소의 루프 기록에 위 Run 이 등록돼 있으면(isRegistered) 그 저장소. 루프가 살았는지와 상관없다
// 기준 저장소는 명시한 --repo 가 하나면 그 저장소, 아니면 위에서 채운 저장소다. --repo 가 둘 이상이면 specs-dir 를 채우지 않는다.
// 설정을 읽다 ConfigError 가 나면 설정 출처를 건너뛴다. 오류는 스크립트가 지금처럼 알린다.
// 채운 인자는 prepend 바로 뒤, 첫 `--` 앞에 넣는다. 그 뒤는 다른 명령에 넘어가는 인자라 읽지도 넣지도 않는다.
// 문맥 칸 인자를 줄여 쓴 옵션(`--re`, `--ru`)은 사용법 오류다. 진입점이 모르면 같은 인자가 둘 들어간다.

import { resolve } from "node:path"
import { beforeDashes, hasFlag, orchWord, type Command, type ContextName } from "../commands.ts"
import { loadConfig } from "../config.ts"
import { rawSection } from "../../core/config-zone.ts"
import { folderState, StateUnavailable } from "../folder-place.ts"
import { mainCheckout } from "../git.ts"
import { isRegistered } from "./loop.ts"
import { orcaJson } from "../orca.ts"
import { pathOf } from "../paths.ts"
import { run } from "../proc.ts"
import { missingRun } from "./run-guidance.ts"
import { liveArgs } from "../folder-paths.ts"

// sources 는 채운 인자마다 출처(cwd, run-current, config, default, registered)다
export type Filled = { args: string[]; note: string | null; sources: Partial<Record<ContextName, string>> }

const LABEL: Record<string, string> = { cwd: "작업 폴더", "run-current": "run-current", config: "설정", default: "기본 위치", registered: "루프 등록" }

function insideGit(cwd: string): boolean {
  const done = run(["git", "-C", cwd, "rev-parse", "--is-inside-work-tree"], { timeoutMs: 10_000 })
  return done.code === 0 && done.stdout.trim() === "true"
}

function runCurrent(timeoutMs: number): string | null {
  const got = orcaJson<{ run?: { id?: unknown } | null }>(["orchestration", "run-current"], { timeoutMs })
  if (!got.ok) return null
  const id = got.data?.run?.id
  return typeof id === "string" && id ? id : null
}

function finishOf(repo: string): { run?: unknown; specs_dir?: unknown } {
  try {
    return rawSection(loadConfig(repo), "finish")
  } catch (error) {
    // 한도까지 기다려도 폴더의 이름을 바꾸는 중이면 멈춘다. 기본값으로 채워 띄우면 그 사이 이동이 끝났을 때 틀린 인자로 돌고, 명령이 또 기다린다
    if (error instanceof StateUnavailable && folderState(mainCheckout(repo)).kind === "moving") throw error
    return {}
  }
}

// `orch paths folder` 는 폴더를 옮기는 중인지 답한다. 채울 값도 저장소뿐이라 설정을 읽지 않는다. 읽으면 옮기는 동안 기다리다 답하지 못하고 끝난다
const asksFolder = (command: Command, args: string[]): boolean => command.group === "paths" && beforeDashes(args).includes("folder")

function valuesOf(args: string[], name: string): string[] {
  const head = beforeDashes(args)
  const out: string[] = []
  for (let i = 0; i < head.length; i++) {
    if (head[i] === `--${name}` && i + 1 < head.length) out.push(head[++i])
    else if (head[i].startsWith(`--${name}=`)) out.push(head[i].slice(name.length + 3))
  }
  return out
}

function explicit(command: Command, args: string[], name: ContextName): boolean {
  if (hasFlag(args, name)) return true
  const head = beforeDashes(args)
  // `--finish-arg=--run` 꼴과, 값을 따로 준 `--finish-arg --run` 꼴을 같은 명시로 본다
  const joined = head.map((a, i) => (/^--[a-z-]+-arg$/.test(a) && i + 1 < head.length ? `${a}=${head[i + 1]}` : a))
  return (command.explicit[name] ?? []).some((re) => joined.some((a) => re.test(a)))
}

// 세션이 폴더를 옮기기 전에 받은 경로를 인자로 넘길 수 있다. 진입점의 새 꼴은 모두 이 함수를 지나므로 여기서 지금 자리로 바꾼다
export function fillContext(command: Command, given: string[], cwd: string, opts: { orcaTimeoutMs?: number } = {}): Filled | { error: string } {
  const args = liveArgs(given, cwd)
  const wanted = command.context.filter((c) => !command.skip(args).includes(c))
  if (command.passthrough || wanted.length === 0) return { args, note: null, sources: {} }
  for (const token of beforeDashes(args)) {
    if (!token.startsWith("--") || token.length < 3) continue
    const name = token.includes("=") ? token.slice(2, token.indexOf("=")) : token.slice(2)
    const short = command.context.find((c) => c !== name && c.startsWith(name))
    if (short) return { error: `${token} 는 --${short} 를 줄여 쓴 것이다. 새 꼴에서는 문맥 인자를 줄여 쓰지 않는다` }
  }
  const filled: Partial<Record<ContextName, string>> = {}
  const source: Partial<Record<ContextName, string>> = {}
  const repos = valuesOf(args, "repo")
  let repo: string | null = repos.length === 1 ? resolve(cwd, repos[0]) : null
  // 작업 폴더가 git 안인지는 한 호출에서 한 번만 묻는다. 밖이면 아래 두 조건이 같은 질문을 되풀이했다
  let inside: boolean | undefined
  const cwdInGit = () => (inside ??= insideGit(cwd))
  if (wanted.includes("repo") && !explicit(command, args, "repo") && cwdInGit()) {
    repo = mainCheckout(cwd)
    filled.repo = repo
    source.repo = "cwd"
  }
  if (repo === null && repos.length === 0 && cwdInGit()) repo = mainCheckout(cwd)
  const finish = repo && !asksFolder(command, args) ? finishOf(repo) : {}

  let runId: string | null = valuesOf(args, "run")[0] ?? null
  const needRun = (wanted.includes("run") && !explicit(command, args, "run")) || (wanted.includes("loop-repo") && runId === null)
  if (needRun && runId === null) {
    const current = runCurrent(opts.orcaTimeoutMs ?? 5_000)
    if (current !== null) {
      runId = current
      source.run = "run-current"
    } else if (command.runFrom === "any" && typeof finish.run === "string" && finish.run) {
      runId = finish.run
      source.run = "config"
    }
    if (runId !== null && wanted.includes("run") && !explicit(command, args, "run")) filled.run = runId
  }

  if (wanted.includes("specs-dir") && !explicit(command, args, "specs-dir") && repo && repos.length <= 1) {
    if (typeof finish.specs_dir === "string" && finish.specs_dir) {
      // 설정은 주 checkout 의 것이라 상대경로도 주 checkout 기준이다. 명시한 --repo 가 워크트리나 하위 폴더여도 같다
      filled["specs-dir"] = resolve(mainCheckout(repo), finish.specs_dir)
      source["specs-dir"] = "config"
    } else {
      filled["specs-dir"] = pathOf("specs", repo)
      source["specs-dir"] = "default"
    }
  }

  if (wanted.includes("loop-repo") && !explicit(command, args, "loop-repo") && repo && runId && isRegistered(repo, runId)) {
    filled["loop-repo"] = repo
    source["loop-repo"] = "registered"
  }

  for (const need of command.required) {
    if (filled[need] === undefined && !explicit(command, args, need)) {
      const head = `--${need} <${need === "run" ? "Run" : "값"}> 이 필요하다. 코디네이터 터미널에서 부르거나 --${need} 를 준다`
      // Run 이 없는 세션은 다음 명령을 모른다. 만들고 루프에 묶는 명령을 지금 저장소 값으로 알린다(lib/coordinator/run-guidance.ts)
      if (need !== "run") return { error: head }
      return { error: [head, ...missingRun(repo, `${[orchWord(), command.group, ...(command.verb ? [command.verb] : [])].join(" ")} <같은 인자>`).map((line) => `  ${line}`)].join("\n") }
    }
  }

  const order: ContextName[] = ["repo", "run", "specs-dir", "loop-repo"]
  const extra = order.flatMap((c) => (filled[c] !== undefined ? [`--${c}`, filled[c] as string] : []))
  const at = command.prepend.length
  const out = [...args.slice(0, at), ...extra, ...args.slice(at)]
  const shown = order.filter((c) => filled[c] !== undefined).map((c) => `${c}=${filled[c]}(${LABEL[source[c] as string]})`)
  const sources = Object.fromEntries(order.filter((c) => filled[c] !== undefined).map((c) => [c, source[c] as string]))
  return { args: out, note: shown.length ? `orch: 문맥 ${shown.join(" ")}` : null, sources }
}

// 짧은 출력에서 숨길 출처. 작업 폴더와 run-current 는 매 호출이 같고, 설정, 기본 위치, 루프 등록은 짐작한 값이라 줄을 남긴다
const QUIET_SOURCE = new Set(["cwd", "run-current"])

// 진입점이 stderr 에 낼 문맥 줄. short 가 거짓(--full)이면 채운 값이 있을 때 그대로 낸다.
// short 이면 출처가 모두 작업 폴더와 run-current 일 때만 숨긴다. 짐작한 값이 하나라도 있으면 줄 전체를 낸다
export function contextNote(filled: Filled, short: boolean): string | null {
  if (!filled.note) return null
  if (!short) return filled.note
  const sources = Object.values(filled.sources)
  if (sources.every((source) => QUIET_SOURCE.has(source))) return null
  return filled.note
}

// 진입점이 자식 환경 ORCH_CONTEXT 에 넣는 값. `run=run-current loop-repo=registered` 꼴이다
export function contextEnv(sources: Partial<Record<ContextName, string>>): string {
  return Object.entries(sources)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ")
}
