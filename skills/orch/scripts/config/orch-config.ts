// orch config show/get/set/unset. 값 검사는 이 명령과 doctor 만 검사표를 동적으로 읽어 쓴다.
// 짧은 출력도 JSON 과 CONFIG-SET/UNSET 을 그대로 낸다. 경고·거절·재시작 안내는 stderr 다.
// -- 로 시작하는 값은 -- 뒤에 둔다. 그때 --json 은 -- 앞에 둔다.
import { existsSync, realpathSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { LockTimeout } from "../../../../modules/file-lock.ts"
import { ConfigError, REMOVED_CONFIG_KEYS, SECTIONS } from "../core/config.ts"
import type { Section } from "../core/config.ts"
import { distinctPaths, getAt, parsePath, rejectedProblems, setAt, touched, unsetAt, within } from "../core/config-edit.ts"
import { isObject, jsonEqual } from "../core/json.ts"
import { readConfigFile, updateConfig } from "../lib/config.ts"
import { RETRY_MS } from "../lib/config-reference-stamp.ts"
import { cloudRepo } from "../lib/cloud/gate.ts"
import { loadMachineConfig, machineConfigPath } from "../lib/machine/machine-config.ts"
import { MACHINE_SECTIONS, machineKnown, machineProblems } from "../core/machine-config.ts"
import { orchContext } from "../lib/bundle.ts"
import { renderHelp } from "../lib/help/format.ts"
import { configNext, GET, SET, SHOW, UNSET } from "../lib/help/config.ts"
import { loopStatus } from "../lib/coordinator/loop.ts"
import { repoArgProblem } from "../lib/git.ts"
import { requireMigrated } from "../lib/paths.ts"
import { makeFolder } from "../lib/folder-place.ts"

const USAGE =
  "사용법: orch config show [--all] [<절>|<절.키>] | get <절.키> | set <절.키> <값> [<절.키> <값>...] [--json] | unset <경로>... [--repo <폴더> | --machine]\n--machine 은 저장소 대신 이 맥의 머신 설정(ORCH_MACHINE_CONFIG, 기본 ~/.config/orch/config.json)을 읽고 쓴다.\nshow --all [<절>|<절.키>] 은 저장소의 활성 키를 설정 키, 현재 값, 기본값, 재정의 여부, 설명 열로 보인다.\n-- 로 시작하는 값은 -- 뒤에 둔다. 그때 --json 은 -- 앞에 둔다."
const warn = (text: string) => process.stderr.write(`orch config: ${text}\n`)

class UsageError extends Error {}

const HELPS = { show: SHOW, get: GET, set: SET, unset: UNSET }

function parse(args: string[]) {
  const [verb, ...rest] = args
  if (!["show", "get", "set", "unset"].includes(verb)) throw new UsageError("동작은 show, get, set, unset 중 하나다")
  let repo = process.cwd(),
    json = false,
    literal = false,
    machine = false,
    repoGiven: string | null = null,
    all = false
  const values: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]
    if (literal) values.push(word)
    else if (word === "--") literal = true
    else if (word === "--json" && verb === "set") json = true
    else if (word === "--machine") machine = true
    else if (word === "--all" && verb === "show") all = true
    else if (word === "--repo" || word.startsWith("--repo=")) {
      const value = word === "--repo" ? rest[++i] : word.slice(7)
      if (!value || value.startsWith("--")) throw new UsageError("--repo 에 폴더를 준다")
      repo = resolve(value)
      repoGiven = value
    } else if (word.startsWith("--")) throw new UsageError(`모르는 옵션이다: ${word}`)
    else values.push(word)
  }
  // 진입점이 작업 폴더로 채운 --repo(ORCH_CONTEXT 의 repo=cwd)는 사람이 준 값이 아니라 --machine 이면 무시한다.
  // 진입점은 사람이 --repo 를 주면 채우지 않으므로, 이 신호가 있으면 받은 --repo 는 모두 진입점이 붙인 것이다
  const typed = repoGiven !== null && orchContext().repo !== "cwd" ? repoGiven : null
  if (machine && typed !== null) throw new UsageError("--machine 과 --repo 는 함께 쓰지 않는다")
  if (machine && all) throw new UsageError("--all 은 저장소 설정에만 쓴다")
  if (verb === "show" ? values.length > 1 : verb === "get" ? values.length !== 1 : verb === "set" ? values.length < 2 || values.length % 2 !== 0 : values.length < 1)
    throw new UsageError("동작에 맞는 인자를 준다")
  const texts = verb === "set" ? values.filter((_, i) => i % 2 === 0) : verb === "show" ? [] : values
  let paths: string[][]
  try {
    paths = texts.map((text) => parsePath(text, verb === "unset" ? 1 : 2))
    distinctPaths(paths)
  } catch (error) {
    throw new UsageError((error as Error).message)
  }
  // 없는 폴더를 그대로 쓰면 그 아래에 새 설정을 만들고 대상 저장소는 그대로다. 작업 폴더로 채운 값은 git 밖에서도 돌게 보지 않는다
  const problem = typed === null ? null : repoArgProblem(typed)
  if (problem) throw new UsageError(problem)
  return { verb, repo, json, values, paths, machine, all }
}

// --machine: 이 맥의 머신 설정. 검사는 core/machine-config.ts 가 한다. 상주 루프 재시작 안내는 내지 않는다(읽는 쪽이 부를 때마다 읽는다)
function runMachine(verb: string, values: string[], paths: string[][], json: boolean): number {
  const file = machineConfigPath()
  if (verb === "show" || verb === "get") {
    const raw = loadMachineConfig(file)
    if (verb === "show") {
      const name = values[0]
      if (name !== undefined && !MACHINE_SECTIONS.includes(name)) throw new ConfigError(`모르는 절이다: ${name}. ${MACHINE_SECTIONS.join(", ")} 중 하나다`)
      const value = name === undefined ? raw : getAt(raw, [name])
      console.log(JSON.stringify(value === undefined ? {} : value, null, 2))
    } else {
      const names = paths[0]
      if (!machineKnown(names)) throw new ConfigError(`모르는 키: ${names.join(".")}`)
      const value = getAt(raw, names)
      if (value === undefined) throw new ConfigError(`머신 설정에 없다: ${names.join(".")}`)
      console.log(JSON.stringify(value))
    }
    return 0
  }
  const changes: { names: string[]; old: unknown; value: unknown }[] = []
  let created = false
  let left: string[] = []
  makeFolder(dirname(file))
  updateConfig(
    dirname(file),
    (raw, exists) => {
      if (!isObject(raw)) throw new ConfigError("머신 설정의 최상위는 객체여야 한다")
      const next = structuredClone(raw)
      for (const [i, names] of paths.entries()) {
        // unset 은 저장소 설정과 같이 오타 키와 모르는 절도 지운다
        if (verb === "set" && !machineKnown(names)) throw new ConfigError(`모르는 키: ${names.join(".")}`)
        const old = getAt(raw, names)
        if (verb === "set") {
          const text = values[i * 2 + 1]
          let input: unknown = text
          if (json || /^\d+$/.test(text) || text === "true" || text === "false") {
            try {
              input = JSON.parse(text)
            } catch (error) {
              throw new ConfigError(`값의 JSON 을 읽지 못했다: ${(error as Error).message}`)
            }
          }
          setAt(next, names, input)
        } else unsetAt(next, names)
        changes.push({ names, old, value: getAt(next, names) })
      }
      // unset 은 전부터 있던 다른 문제를 막지 않고 알린다. 문제가 여럿인 파일을 하나씩 고칠 수 있어야 한다
      const before = verb === "unset" ? machineProblems(raw) : []
      const found = machineProblems(next)
      const problems = found.filter((problem) => !before.includes(problem))
      if (problems.length > 0) throw new ConfigError(problems.join("\n"))
      left = found
      if (verb === "unset" && changes.every((change) => jsonEqual(change.old, change.value))) return
      created = !exists
      return next
    },
    { file },
  )
  for (const change of changes) {
    const old = change.old === undefined ? "없음" : JSON.stringify(change.old)
    console.log(verb === "set" ? `CONFIG-SET ${change.names.join(".")} ${JSON.stringify(change.value)} (이전: ${old})` : `CONFIG-UNSET ${change.names.join(".")} (이전: ${old})`)
  }
  for (const problem of left) warn(`설정 문제 ${problem}`)
  if (created) warn(`머신 설정 파일을 새로 만듦: ${file}`)
  return 0
}

// show --all 은 참고 파일도 지금 번들의 기본값에 맞춘다. orch 루트가 없으면 만들지 않는다. 실패해도 표는 이미 냈으므로 경고만 한다.
// 교체 실패는 보류를 남겨 진입점이 RETRY_MS 동안 다시 만들지 않는다. 잠금 시간 초과는 여기서 보류를 남기지 않고, 이 명령은 보류와 상관없이 다시 만든다
function refreshQuietly(reference: typeof import("../lib/setup/config-reference.ts"), repo: string): void {
  try {
    const result = reference.refreshReference(repo, { scriptsDir: resolve(fileURLToPath(new URL("..", import.meta.url))) })
    const kept = reference.keptMessage(result.status, result.file)
    if (kept) warn(kept.replace(/^orch: /, ""))
  } catch (error) {
    const next = error instanceof LockTimeout ? "다음 orch config show --all 이 바로 다시 시도한다" : `${RETRY_MS / 60_000}분 뒤의 orch 실행에서 다시 시도한다`
    warn(`설정 참고 파일을 갱신하지 못했다: ${(error as Error).message}. ${next}`)
  }
}

// 검사표(core/config-schema.ts)는 zod 를 읽는다. 의존 설치가 실패한 머신에서는 설치 안내로 거절한다. load 는 테스트가 읽기 실패를 넣는 자리다
export async function loadSchema(load: () => Promise<typeof import("../core/config-schema.ts")> = () => import("../core/config-schema.ts")): Promise<typeof import("../core/config-schema.ts")> {
  try {
    return await load()
  } catch (error) {
    throw new ConfigError(`의존을 읽지 못했다. 플러그인을 다시 설치하거나 플러그인 폴더에서 npm ci 를 돈다: ${(error as Error).message}`)
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  // `--` 뒤의 `--help` 는 값이다
  const head = argv.includes("--") ? argv.slice(0, argv.indexOf("--")) : argv
  if (Object.hasOwn(HELPS, argv[0]) && (head.includes("--help") || head.includes("-h"))) {
    console.log(renderHelp(HELPS[argv[0] as keyof typeof HELPS]))
    return 0
  }
  try {
    const options = parse(argv)
    const { verb, repo, values, paths, json } = options
    if (options.machine) return runMachine(verb, values, paths, json)
    if (!requireMigrated(repo, "orch-config")) return 2
    const schema = await loadSchema()
    const report = (issues: ReturnType<typeof schema.problems>) => {
      for (const problem of issues) warn(`설정 문제 ${problem.path}: ${problem.reason}`)
    }
    const removed = () => new ConfigError(`옛 설정 칸은 지우거나 바꾸지 않는다. orch doctor migrate-hooks --repo ${JSON.stringify(repo)} --apply 로 핸들러에 옮긴다`)
    if (verb === "show" || verb === "get") {
      const read = readConfigFile(repo)
      if (read.error) throw new ConfigError(`설정 파일을 읽지 못했다: ${read.file}: ${read.error}`)
      const raw = read.exists ? read.value : {}
      report(schema.problems(raw))
      if (verb === "show") {
        const name = values[0]
        const [section, key, ...more] = name?.split(".") ?? []
        if (name !== undefined && !(SECTIONS as readonly string[]).includes(section))
          throw new ConfigError(`모르는 절이다: ${section}. ${SECTIONS.join(", ")} 중 하나다. 다음: \`orch config show --all\` 로 절과 키를 본다`)
        if (key !== undefined && (!options.all || more.length > 0)) throw new ConfigError(`키 하나의 설명은 절.키 꼴로 --all 과 함께 본다: ${name}. 다음: \`orch config show --all ${section}.${key}\``)
        if (options.all) {
          if (key !== undefined && !schema.docOf(section as Section, key)) throw new ConfigError(`모르는 키: ${name}. 다음: ${configNext(name, false)}`)
          const reference = await import("../lib/setup/config-reference.ts")
          process.stdout.write(reference.showAllTable(reference.showAllRows(raw, section as Section | undefined, key)))
          refreshQuietly(reference, repo)
          return 0
        }
        const value = name === undefined ? raw : getAt(raw, [name])
        console.log(JSON.stringify(value === undefined ? {} : value, null, 2))
      } else {
        const names = paths[0]
        if (schema.knownPath(names) === "unknown") throw new ConfigError(`모르는 키: ${names.join(".")}. 다음: ${configNext(names.join("."), false)}`)
        const value = getAt(raw, names)
        if (value === undefined && schema.knownPath(names) === "removed") throw removed()
        if (value === undefined) throw new ConfigError(`설정 파일에 없다: ${names.join(".")}. 다음: ${configNext(names.join("."), true)}(없으면 기본값을 쓴다)`)
        console.log(JSON.stringify(value))
      }
      return 0
    }
    const inputs =
      verb === "set"
        ? paths.map((_, i) => {
            if (!json) return values[i * 2 + 1]
            try {
              return JSON.parse(values[i * 2 + 1]) as unknown
            } catch (error) {
              throw new ConfigError(`값의 JSON 을 읽지 못했다: ${(error as Error).message}`)
            }
          })
        : []
    // 켤 수 없는 저장소의 클라우드 시작은 설정에서부터 거절한다. 확인하지 못해도 거절한다
    if (paths.some((names, i) => names.join(".") === "cloud.enabled" && String(inputs[i]) === "true")) {
      const allowed = cloudRepo(repo)
      if (!allowed.ok) throw new ConfigError(`cloud.enabled 를 켜지 않았다. ${allowed.reason}`)
    }
    const changes: { names: string[]; old: unknown; value: unknown; changed: boolean }[] = []
    let created = false
    let existing: ReturnType<typeof schema.problems> = []
    updateConfig(repo, (raw, exists) => {
      if (!isObject(raw)) throw new ConfigError("설정 파일의 최상위는 객체여야 한다")
      const before = schema.problems(raw)
      existing = before.filter((problem) => !touched(problem, paths, schema.PAIRS))
      const next = structuredClone(raw)
      for (const [i, names] of paths.entries()) {
        const text = names.join(".")
        if (verb === "set") {
          const known = schema.knownPath(names)
          if (known === "removed") throw removed()
          if (known === "unknown") throw new ConfigError(`모르는 키: ${text}. 다음: ${configNext(text, false)}`)
        } else if (
          before.some((problem) => problem.kind === "removed" && within(problem.path, text)) ||
          REMOVED_CONFIG_KEYS.some((entry) => within(text, `${entry.section}.${entry.key}`) && getAt(raw, [entry.section, entry.key]) !== undefined)
        )
          throw removed()
        const old = getAt(raw, names)
        if (verb === "set") setAt(next, names, inputs[i])
        else unsetAt(next, names)
        const value = getAt(next, names)
        changes.push({ names, old, value, changed: !jsonEqual(old, value) })
      }
      if (verb === "unset" && changes.every((change) => !change.changed)) return
      const rejected = rejectedProblems(before, schema.problems(next), paths, schema.PAIRS)
      if (rejected.length > 0) {
        let hint = false
        if (verb === "set" && !json)
          for (const [i, names] of paths.entries()) {
            if (!rejected.some((problem) => problem.kind !== "pair" && within(problem.path, names.slice(0, 2).join(".")))) continue
            try {
              const alternative = structuredClone(next)
              setAt(alternative, names, JSON.parse(values[i * 2 + 1]))
              const key = names[1]
              if (!schema.problems({ [names[0]]: { [key]: getAt(alternative, names.slice(0, 2)) } }).some((problem) => problem.kind !== "pair")) hint = true
            } catch {
              /* JSON 로 읽을 수 없는 글자는 타입 안내를 더하지 않는다. */
            }
          }
        const actions = rejected.map((problem) => configNext(problem.path.replace(/\[.*$/, ""), problem.kind !== "unknown"))
        const lines = [
          ...rejected.map((problem) => `${problem.path}: ${problem.reason}`),
          ...(hint ? ["숫자·참거짓·목록·객체 값은 --json 을 붙인다"] : []),
          `다음: ${[...new Set(actions)].join(", ")}`,
        ]
        throw new ConfigError(lines.join("\n"))
      }
      created = !exists
      return next
    })
    for (const change of changes) {
      const old = change.old === undefined ? "없음" : JSON.stringify(change.old)
      console.log(verb === "set" ? `CONFIG-SET ${change.names.join(".")} ${JSON.stringify(change.value)} (이전: ${old})` : `CONFIG-UNSET ${change.names.join(".")} (이전: ${old})`)
    }
    report(existing)
    if (created) warn("설정 파일을 새로 만듦")
    if (changes.some((change) => within("issues.close_by_conditions", change.names.join(".")))) {
      try {
        const { closeByConditions } = await import("../lib/board/issues.ts")
        if (closeByConditions(repo) === "off") {
          const { boardPath } = await import("../lib/board/board-file.ts")
          const { refreshStore } = await import("../lib/board/refresh-state.ts")
          const { lockBefore } = await import("../lib/github/refresh-budget.ts")
          const { resetConditions } = await import("../lib/board/issue-check.ts")
          const board = boardPath(repo)
          if (existsSync(board)) {
            const store = refreshStore(board, repo)
            store.init()
            await lockBefore(store.lock, Date.now() + 40000, async () => {
              await resetConditions(repo)
              const state = store.read()
              if (state.conditions) {
                delete state.conditions
                store.save(state)
              }
            })
          } else await resetConditions(repo)
        }
      } catch (error) {
        warn(`설정은 저장했다. 첫 답을 지우지 못했다: ${(error as Error).message}`)
      }
    }
    // 이슈 기능을 켜는 순간의 기능 항목은 기존 항목으로 남겨 자동으로 만들지 않는다(docs/features/orch/issue-tracking/design.md 의 baseline)
    const issueChange = changes.find((change) => change.changed && within("issues.enabled", change.names.join(".")))
    if (issueChange) {
      const issues = await import("../lib/board/issues.ts")
      const enabled = issueChange.names.length === 1 ? getAt(issueChange.value, ["enabled"]) : issueChange.value
      const before = issueChange.names.length === 1 ? getAt(issueChange.old, ["enabled"]) : issueChange.old
      // 설정은 이미 저장했다. 목록을 못 남겨도 거절(1)로 끝내지 않는다. 처음 이슈를 다루는 쪽이 목록을 남긴다(lib/board/issues.ts 의 baselineOf)
      try {
        if (enabled === true && before !== true) {
          // 전에 켰을 때의 목록이 남아 있으면 지금 목록을 남기지 못했을 때 그 뒤에 생긴 항목의 이슈를 한꺼번에 만든다
          await issues.dropBaseline(repo)
          const count = await issues.recordBaseline(repo)
          warn(`지금 있는 기능 항목 ${count}개는 기존 항목으로 보고 이슈를 자동으로 만들지 않는다. 필요하면 orch board issue <항목> 로 만든다`)
        } else if (enabled !== true) await issues.dropBaseline(repo)
      } catch (error) {
        warn(`설정은 저장했다. ${(error as Error).message}`)
      }
    }
    const restart = schema.RESTART_KEYS.filter((key) => changes.some((change) => change.changed && within(key, change.names.join("."))))
    if (restart.length > 0) {
      const status = loopStatus(repo, Date.now())
      if (status.alive || status.recheck) {
        // finish.run 과 finish.specs_dir 만 루프를 --run 없이 띄웠을 때 설정에서 읽는다
        const condition = restart.every((key) => key === "finish.run" || key === "finish.specs_dir") ? "루프를 --run 없이 띄웠다면 " : ""
        warn(`${restart.join(", ")}: ${condition}루프를 다시 띄워야 반영된다(orch loop stop 뒤 orch loop start)`)
      }
    }
    return 0
  } catch (error) {
    if (error instanceof UsageError) {
      warn(error.message)
      process.stderr.write(`${USAGE}\n`)
      const help = Object.hasOwn(HELPS, argv[0]) ? `orch config ${argv[0]} --help` : "orch config --help"
      process.stderr.write(`다음: \`${help}\` 로 옵션과 인자를 확인한다\n`)
      return 2
    }
    warn((error as Error).message)
    return 1
  }
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2))
}
