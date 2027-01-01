import { randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { jsonEqual } from "../../core/json.ts"
import { authorize, requestKey, type TempOwner, type TempRequest } from "../../core/temp-lifecycle.ts"
import { inside, realPath } from "../fs.ts"
import { mainCheckout } from "../git.ts"
import { parseLaunch } from "../launch/launched-workers.schema.ts"
import { withOwnerLock } from "../owner-lock.ts"
import { writeState, type StateSection } from "../state-layout.ts"
import { checkCopy, checkedUse, createIssue, gitTrees, parentIdentity, privateEntry } from "./temp-identity.ts"
import { parseRegistry, type Registry, type TempIssue } from "./temp-lifecycle.schema.ts"
import { parseTempRecord } from "./temp-worktrees.schema.ts"
import { parseVerifyRecord } from "./verify-worktrees.schema.ts"

// 실행 관리자가 배정과 검증 실행에서 읽는다. 요청자가 경로나 소유 증명을 지정할 수 없다.
export type TempManager = {
  repo: string
  parent: string
  instance: string
  active: (dispatch: string, purpose: TempRequest["purpose"], request: string) => TempOwner | null
}

function records(dir: string, read: (value: unknown, name: string) => string | undefined): string[] {
  const stat = lstatSync(dir, { throwIfNoEntry: false })
  if (!stat) return []
  if (!stat.isDirectory()) throw new Error("워크트리 기록 폴더를 확인하지 못했다")
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => {
      const file = join(dir, name)
      if (!lstatSync(file).isFile()) throw new Error("워크트리 기록 파일을 확인하지 못했다")
      const path = read(JSON.parse(readFileSync(file, "utf8")), name.slice(0, -5))
      if (!path || !isAbsolute(path)) throw new Error("워크트리 기록을 확인하지 못했다")
      return path
    })
}

function confirm(state: StateSection, manager: TempManager, request: TempRequest): TempOwner {
  const owner = authorize(request, manager.active(request.dispatch, request.purpose, request.request))
  if (owner.instance !== manager.instance) throw new Error("실행 인스턴스가 다르다")
  let assigned = false
  const paths = records(state.at("launched-workers"), (value, name) => {
    const launch = parseLaunch(value, name)
    if (launch && !launch.invalid_main_guard && name === owner.dispatch && launch.task === owner.task) assigned = true
    return launch?.worktree
  })
  if (!assigned) throw new Error("작업 배정을 확인하지 못했다")
  paths.push(...records(state.at("temp-worktrees"), (v) => parseTempRecord(v)?.path), ...records(state.at("verify-worktrees"), (v) => parseVerifyRecord(v)?.path))
  const trees = gitTrees(manager.repo)
  if (trees[0] !== mainCheckout(manager.repo)) throw new Error("주 저장소를 확인하지 못했다")
  for (const path of [...trees, ...paths]) {
    const actual = realPath(path)
    if (inside(manager.parent, actual) || inside(actual, manager.parent)) throw new Error("전용 상위 폴더와 워크트리가 겹친다")
  }
  return owner
}

function load(dir: string, started: string, initialize = false): Registry {
  if (initialize && !lstatSync(dir, { throwIfNoEntry: false }) && !lstatSync(started, { throwIfNoEntry: false })) {
    writeFileSync(started, "", { flag: "wx", mode: 0o600, flush: true })
    mkdirSync(dir, { mode: 0o700 })
    return { version: 1, issues: [] }
  }
  privateEntry(started, "marker")
  if (lstatSync(started).size !== 0) throw new Error("발급 시작 표식이 손상됐다")
  privateEntry(dir)
  const file = join(dir, "registry.json")
  privateEntry(file, "marker")
  return parseRegistry(JSON.parse(readFileSync(file, "utf8")))
}

function save(dir: string, registry: Registry): void {
  const temp = join(dir, randomUUID() + ".tmp")
  writeFileSync(temp, JSON.stringify(parseRegistry(registry)) + "\n", { mode: 0o600, flag: "wx", flush: true })
  renameSync(temp, join(dir, "registry.json"))
}

export function issueTemp(manager: TempManager, request: TempRequest): string {
  return writeState(manager.repo, (state) => {
    const dir = state.at("temp-lifecycle")
    const started = state.at("temp-lifecycle-started")
    return withOwnerLock(dir + ".lock", () => {
      const parent = parentIdentity(manager.parent)
      const owner = confirm(state, manager, request)
      const registry = load(dir, started, true)
      const key = requestKey(owner)
      const old = registry.issues.find((i) => requestKey(i.owner) === key)
      const recheck = () => {
        if (!jsonEqual(owner, confirm(state, manager, request))) throw new Error("발급 중 실행이 바뀌었다")
        if (!jsonEqual(registry, load(dir, started))) throw new Error("발급 중 등록부가 바뀌었다")
      }
      if (old) {
        if (old.parent !== manager.parent || !jsonEqual(owner, old.owner)) throw new Error("등록된 소유 정보가 다르다")
        checkCopy(old)
        recheck()
        // 실행 기록과 Git 목록을 다시 읽는 동안 .git 연결이 생길 수 있다.
        checkCopy(old)
        return checkedUse(old)
      }
      const pending: TempIssue = { id: randomUUID(), status: "pending", owner, marker: randomUUID(), parent: manager.parent }
      registry.issues.push(pending)
      save(dir, registry)
      const active = createIssue(pending, parent)
      recheck()
      checkedUse(active, true)
      registry.issues[registry.issues.length - 1] = active
      save(dir, registry)
      return checkedUse(active, true)
    })
  })
}
