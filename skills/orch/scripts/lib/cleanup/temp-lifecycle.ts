import { randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { jsonEqual } from "../../core/json.ts"
import { inspect, type ActiveIssue, type Observations } from "./temp-content.ts"
import { changeUsage, usageHold, hold, type Action, type TempDecision, authorize, requestKey, type TempOwner, type TempRequest } from "../../core/temp-lifecycle.ts"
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
  checkTrees(state, manager, owner)
  return owner
}

function checkTrees(state: StateSection, manager: Pick<TempManager, "repo" | "parent">, owner?: TempOwner) {
  let assigned = false
  const paths = records(state.at("launched-workers"), (value, name) => {
    const launch = parseLaunch(value, name)
    if (owner && launch && !launch.invalid_main_guard && name === owner.dispatch && launch.task === owner.task) assigned = true
    return launch?.worktree
  })
  if (owner && !assigned) throw new Error("작업 배정을 확인하지 못했다")
  paths.push(...records(state.at("temp-worktrees"), (v) => parseTempRecord(v)?.path), ...records(state.at("verify-worktrees"), (v) => parseVerifyRecord(v)?.path))
  const trees = gitTrees(manager.repo)
  if (trees[0] !== mainCheckout(manager.repo)) throw new Error("주 저장소를 확인하지 못했다")
  for (const path of [...trees, ...paths]) {
    const actual = realPath(path)
    if (inside(manager.parent, actual) || inside(actual, manager.parent)) throw new Error("전용 상위 폴더와 워크트리가 겹친다")
  }
}

function load(dir: string, started: string, initialize = false): Registry {
  if (initialize && !lstatSync(dir, { throwIfNoEntry: false }) && !lstatSync(started, { throwIfNoEntry: false })) {
    writeFileSync(started, "", { flag: "wx", mode: 0o600, flush: true })
    mkdirSync(dir, { mode: 0o700 })
    return { version: 4, issues: [], bindings: [] }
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

export function visitRegistry<T>(repo: string, work: (registry: Registry, saveChange: () => void) => T): T {
  return writeState(repo, (state) => {
    const dir = state.at("temp-lifecycle")
    const started = state.at("temp-lifecycle-started")
    return withOwnerLock(dir + ".lock", () => {
      const registry = load(dir, started)
      const before = structuredClone(registry)
      return work(registry, () => {
        if (!jsonEqual(before, load(dir, started))) throw new Error("점검 도중 등록부 변경")
        save(dir, registry)
      })
    })
  })
}

export function issueTemp(
  manager: TempManager,
  request: TempRequest,
  assignment?: { account: string; lease: string; validate: (registry: Registry, owner: TempOwner) => void; register: (id: string, owner: TempOwner) => boolean },
): string {
  return writeState(manager.repo, (state) => {
    const dir = state.at("temp-lifecycle")
    const started = state.at("temp-lifecycle-started")
    return withOwnerLock(dir + ".lock", () => {
      const parent = parentIdentity(manager.parent)
      const owner = confirm(state, manager, request)
      const registry = load(dir, started, true)
      assignment?.validate(registry, owner)
      const key = requestKey(owner)
      const old = registry.issues.find((i) => requestKey(i.owner) === key)
      const recheck = () => {
        if (!jsonEqual(owner, confirm(state, manager, request))) throw new Error("발급 중 실행이 바뀌었다")
        if (!jsonEqual(registry, load(dir, started))) throw new Error("발급 중 등록부가 바뀌었다")
      }
      if (old) {
        const binding = registry.bindings.find((b) => b.id === old.id)
        if (binding?.lease !== assignment?.lease || binding?.account !== assignment?.account) throw new Error("다른 배정의 요청이다")
        if (old.status !== "active" || old.usage.uses[0].ended) throw new Error("첫 사용이 끝났다")
        if (old.parent !== manager.parent || !jsonEqual(owner, old.owner)) throw new Error("등록된 소유 정보가 다르다")
        checkCopy(old)
        recheck()
        // 실행 기록과 Git 목록을 다시 읽는 동안 .git 연결이 생길 수 있다.
        checkCopy(old)
        return checkedUse(old)
      }
      const pending: TempIssue = { id: randomUUID(), status: "pending", owner, marker: randomUUID(), parent: manager.parent }
      if (assignment) {
        const { account, lease } = assignment
        if (assignment.register(pending.id, { ...owner }) !== true) throw new Error("발급 번호 배정 실패")
        registry.bindings.push({ account, lease, id: pending.id, notices: [] })
      }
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

// 실행 관리자는 호출 세션과 실행 종료 증거를 발급 건, 사용 번호별로 대조한다.
// 중단한 실행의 반납도 관리자가 같은 사용 번호로 요청한다.
export type RetentionManager = Pick<TempManager, "repo" | "parent" | "instance"> &
  Observations & {
    authorized: (id: string, owner: TempOwner, action: Action) => boolean
    stopped: (id: string, owner: TempOwner, action: Action) => { executionEnded: boolean; childrenEnded: boolean } | null
  }

export function withTempRecord<T>(
  manager: Pick<TempManager, "repo" | "parent" | "instance"> & { validateLease?: (registry: Registry, id: string) => void },
  id: string,
  work: (issue: TempIssue, persist: (next: TempIssue) => void) => T,
): T {
  return writeState(manager.repo, (state) => {
    const dir = state.at("temp-lifecycle")
    const started = state.at("temp-lifecycle-started")
    return withOwnerLock(dir + ".lock", () => {
      const registry = load(dir, started)
      const index = registry.issues.findIndex((i) => i.id === id)
      const issue = registry.issues[index]
      if (!issue || issue.parent !== manager.parent || issue.owner.instance !== manager.instance) throw new Error("활성 발급 미확인")
      const checkLease = () => {
        if (registry.bindings.some((b) => b.id === id) && !manager.validateLease) throw new Error("관리자 배정 확인 필요")
        manager.validateLease?.(registry, id)
      }
      checkLease()
      const before = structuredClone(registry)
      // 인계하면 최초 배정은 사라진다. 이후에는 등록부와 실행 관리자가 소유를 확인한다.
      checkTrees(state, manager)

      const verify = () => {
        checkLease()
        if (!jsonEqual(before, load(dir, started))) throw new Error("검사 도중 등록부 변경")
      }
      const result = work(issue, (next) => {
        checkTrees(state, manager)
        verify()
        registry.issues[index] = next
        save(dir, registry)
        before.issues = structuredClone(registry.issues)
      })
      verify()
      return result
    })
  })
}

function locked<T>(manager: RetentionManager, id: string, work: (issue: ActiveIssue, saveChange: () => void) => T): T {
  return withTempRecord(manager, id, (issue, persist) => {
    if (issue.status !== "active") throw new Error("활성 발급 미확인")
    checkedUse(issue)
    return work(issue, () => persist(issue))
  })
}

// ready는 이 세대에서의 모의 판정이다. 배타 검사나 삭제 허가로 저장하지 않는다.
export function assessTemp(manager: RetentionManager, id: string, action: Action, onFailure?: () => void): TempDecision {
  try {
    const snapshot = locked(manager, id, (issue, saveChange) => {
      if (manager.authorized(id, { ...issue.owner }, { ...action }) !== true) throw new Error("실행과 세션 미확인")
      const end = action.kind === "release" && !issue.usage.uses.find((u) => u.key === action.key)?.ended ? manager.stopped(id, { ...issue.owner }, { ...action }) : null
      const next = changeUsage(issue.usage, action, end?.executionEnded === true && end.childrenEnded === true)
      if (next !== issue.usage) {
        issue.usage = next
        saveChange()
      }
      return structuredClone(issue)
    })
    const busy = usageHold(snapshot.usage)
    if (busy) return busy
    const list = structuredClone(manager.inventory(id, { ...snapshot.owner }, snapshot.usage.generation))
    if (!list) return hold("생성 목록 미확인", "목록 확인")
    const decision = inspect(snapshot, manager, list, "initial")
    if (!decision.ready) return decision
    return locked(manager, id, (issue) => {
      if (!jsonEqual(issue, snapshot)) return hold("검사 도중 사용 기록 변경", "마지막 반납")
      return inspect(issue, manager, list, "locked")
    })
  } catch {
    onFailure?.()
    return hold("발급 기록이나 종료, 내용 확인 실패")
  }
}
