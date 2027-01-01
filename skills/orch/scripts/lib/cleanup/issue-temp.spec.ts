import { createHash } from "node:crypto"
import assert from "node:assert/strict"
import { syncBuiltinESMExports } from "node:module"
import fs, { existsSync, chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import type { Action, TempRequest } from "../../core/temp-lifecycle.ts"
import type { Inventory } from "./temp-content.ts"
import { issueTemp, assessTemp, type RetentionManager, type TempManager } from "./temp-lifecycle.ts"
import { recoverTemp, type RecoveryManager } from "./temp-recovery.ts"
import { parseRegistry } from "./temp-lifecycle.schema.ts"
import { forgetLaunch, recordLaunch } from "../launch/launched.ts"
import { currentRunner, withRun } from "../proc.ts"
import { tryTake, withOwnerLock, OwnerLockBusy } from "../owner-lock.ts"
import { stateFile } from "../state-layout.ts"
import { recheckManaged, releaseManaged, type ExecutionManager } from "./temp-manager.ts"
import { issueManaged, issueTempCommand } from "./issue-temp.ts"

const request: TempRequest = { task: "task", dispatch: "run", purpose: "copy", session: "session", request: "1" }
const owner = { ...request, instance: "local", until: "verify-end", recipient: "review" }

function fixture() {
  const root = tempDir("issue-")
  const repo = join(root, "repo")
  const parent = join(root, "private")
  mkdirSync(join(repo, ".git"), { recursive: true })
  mkdirSync(parent, { mode: 0o700 })
  const controls = [join(root, "outside"), join(parent, "sibling"), join(repo, "approval"), join(repo, "task")]
  for (const file of controls) writeFileSync(file, "유지")
  const manager: TempManager = { repo, parent, instance: "local", active: () => owner }
  const trees = [repo]
  const fallback = currentRunner()
  const git = (argv: string[]) =>
    argv.slice(3).join(" ") === "worktree list --porcelain -z" ? { code: 0, stderr: "", timedOut: false, stdout: trees.map((t) => "worktree " + t + "\0\0").join("") } : fallback(argv)
  function assign(req: TempRequest) {
    recordLaunch(repo, { task: req.task, dispatch: req.dispatch, terminal: "same", run: "run", worktree: repo })
  }
  assign(request)
  const registry = stateFile(repo, "temp-lifecycle", "registry.json")
  const read = () => registry.read((file) => JSON.parse(readFileSync(file, "utf8")))
  const save = (value: unknown) => registry.write((file) => writeFileSync(file, JSON.stringify(value)))
  function issue(req = request, expected = 0) {
    let out = "",
      err = ""
    const code = withRun(git, () =>
      issueTempCommand(
        manager,
        req,
        (s) => (out += s),
        (s) => (err += s),
      ),
    )
    assert.equal(code, expected, err)
    if (expected === 0) {
      assert.match(out, /^\/[^\n]+\/use\n$/)
      assert.equal(err, "")
    } else {
      assert.equal(out, "")
      assert.ok(err)
    }
    for (const file of controls) assert.equal(readFileSync(file, "utf8"), "유지")
    return out.trim()
  }
  return { controls, git, repo, parent, root, manager, trees, issue, assign, read, save, fail: () => issue(request, 2) }
}

test("같은 터미널의 두 작업은 분리하고 활성 요청은 첫 사용을 더하지 않고 재사용한다", () => {
  const w = fixture()
  const use = w.issue()
  assert.deepEqual(readdirSync(use), [])
  for (const dir of [use, dirname(use)]) assert.equal(statSync(dir).mode & 0o777, 0o700)
  const saved = w.read()
  assert.deepEqual(saved.issues[0].owner, owner)
  assert.equal(saved.issues[0].firstUse, request.session)
  assert.equal(w.issue(), use)
  assert.deepEqual(w.read(), saved)
  const other = { ...request, task: "second", dispatch: "another" }
  w.assign(other)
  w.manager.active = () => ({ ...owner, ...other })
  assert.notEqual(w.issue(other), use)
  assert.equal(w.read().issues.length, 2)
})

test("배정, 실행 세션, 수신자, 종료 조건, 인스턴스가 달라지면 기록을 바꾸지 않는다", () => {
  const w = fixture()
  w.issue()
  const saved = w.read()
  for (const change of [{ session: "next" }, { recipient: "other" }, { until: "later" }, { instance: "remote" }]) {
    w.manager.active = () => ({ ...owner, ...change })
    w.fail()
  }
  w.manager.active = () => ({ ...owner, task: "unassigned" })
  w.issue({ ...request, task: "unassigned" }, 2)
  assert.deepEqual(w.read(), saved)
})

test("예약 뒤 중단되면 미완성 기록과 폴더를 보존하고 재요청도 거부한다", () => {
  const w = fixture()
  let calls = 0
  w.manager.active = () => (++calls === 1 ? owner : null)
  w.fail()
  const saved = w.read()
  assert.equal(saved.issues[0].status, "pending")
  const before = readdirSync(w.parent)
  w.manager.active = () => owner
  w.fail()
  assert.deepEqual(readdirSync(w.parent), before)
  assert.deepEqual(w.read(), saved)
})

test("발급 도중 생긴 파일은 그대로 두고 빈 폴더를 요청한 쪽에 건네지 않는다", () => {
  const w = fixture()
  let file = ""
  w.manager.active = () => {
    const id = readdirSync(w.parent).find((name) => name !== "sibling")
    if (id) {
      file = join(w.parent, id, "use", "result")
      writeFileSync(file, "보존")
    }
    return owner
  }
  w.fail()
  assert.equal(readFileSync(file, "utf8"), "보존")
  assert.equal(w.read().issues[0].status, "pending")
})

test("재요청을 확인하는 동안 실행이 끝나면 경로를 다시 주지 않는다", () => {
  const w = fixture()
  w.issue()
  let reads = 0
  w.manager.active = () => (++reads === 1 ? owner : null)
  w.fail()
})

test("등록 실패나 손상, 중복, 미지원 버전, 종료 기록에서는 경로를 출력하지 않는다", () => {
  const w = fixture()
  w.issue()
  const saved = w.read()
  const row = saved.issues[0]
  for (const bad of [
    { ...saved, version: 999 },
    { ...saved, issues: [row, row] },
    { ...saved, issues: [{ ...row, identity: {} }] },
  ]) {
    assert.throws(() => parseRegistry(bad))
    w.save(bad)
    w.fail()
    assert.deepEqual(w.read(), bad)
  }
  w.save({ ...saved, issues: [{ ...row, status: "closed" }] })
  w.fail()
  const fresh = fixture()
  stateFile(fresh.repo, "temp-lifecycle").write((file) => writeFileSync(file, "막힘"))
  fresh.fail()
  assert.deepEqual(readdirSync(fresh.parent), ["sibling"])
})

test("등록부 폴더가 사라져도 첫 발급으로 오인해 같은 요청에 새 경로를 주지 않는다", () => {
  const w = fixture()
  const use = w.issue()
  const before = readdirSync(w.parent)
  stateFile(w.repo, "temp-lifecycle").write((dir) => renameSync(dir, join(w.root, "saved")))
  w.fail()
  assert.deepEqual(readdirSync(w.parent), before)
  assert.deepEqual(readdirSync(use), [])
})

test("재요청 때 폴더 교체, 권한 변경, 표식 변조, 상위 링크를 거부한다", () => {
  for (const change of ["use", "mode", "marker", "link"]) {
    const w = fixture()
    const use = w.issue()
    if (change === "use") {
      renameSync(use, use + "-old")
      mkdirSync(use, { mode: 0o700 })
    } else if (change === "mode") chmodSync(use, 0o755)
    else if (change === "marker") writeFileSync(join(dirname(use), "marker"), "changed")
    else {
      renameSync(w.parent, w.parent + "-old")
      symlinkSync(w.parent + "-old", w.parent)
    }
    writeFileSync(join(use, "result"), "남김")
    w.fail()
    assert.equal(readFileSync(join(use, "result"), "utf8"), "남김")
  }
})

test("Git과 배정, 임시 및 검증 워크트리의 경로가 겹치면 발급하지 않는다", () => {
  for (const source of ["git", "launched-workers", "temp-worktrees", "verify-worktrees"] as const) {
    const w = fixture()
    const path = join(w.parent, "protected")
    if (source === "git") w.trees.push(path)
    else
      stateFile(w.repo, source, "protected.json").write((file) => {
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, JSON.stringify({ name: "protected", dispatch: "protected", worktree: path, path, sha: "abc", at: "now", on_remote: true, reason: "test", until: { pr: 1 }, marker: "m" }))
      })
    w.fail()
    assert.deepEqual(readdirSync(w.parent), ["sibling"])
  }
})

test("연결 파일이나 중첩 저장소가 생긴 복사본은 다시 발급하지 않는다", () => {
  for (const linked of [true, false]) {
    const w = fixture()
    const use = w.issue()
    if (linked) writeFileSync(join(use, ".git"), "gitdir: other")
    else mkdirSync(join(use, "nested", ".git"), { recursive: true })
    w.fail()
  }
})

test("실행을 재확인할 때 복사본이 연결 워크트리로 바뀌면 경로를 돌려주지 않는다", () => {
  const w = fixture()
  const use = w.issue()
  const file = join(use, ".git")
  let reads = 0
  w.manager.active = () => {
    if (++reads === 2) writeFileSync(file, "gitdir: other")
    return owner
  }
  w.fail()
  assert.equal(readFileSync(file, "utf8"), "gitdir: other")
})

const first: Action = { kind: "release", key: "first", session: request.session }
const check: Action = { ...first, kind: "check" }

function setup(purpose: TempRequest["purpose"] = "home") {
  const w = fixture()
  w.manager.active = () => ({ ...owner, purpose })
  const use = w.issue({ ...request, purpose })
  const id = w.read().issues[0].id
  const inventory: Inventory = { files: [] }
  const manager: RetentionManager = { ...w.manager, authorized: () => true, stopped: () => ({ executionEnded: true, childrenEnded: true }), inventory: () => inventory, openedBody: () => null }
  const runner = { git: w.git }
  function assess(action: Action = first) {
    const decision = withRun(runner.git, () => assessTemp(manager, id, action))
    for (const file of w.controls) assert.equal(readFileSync(file, "utf8"), "유지")
    assert.ok(statSync(use).isDirectory())
    return decision
  }
  return { ...w, runner, assess, use, id, manager, inventory }
}

test("구버전 첫 사용은 유지하며 종료 기록이나 자식 확인이 빠지면 반납하지 않는다", () => {
  const w = setup()
  const saved = w.read()
  delete saved.issues[0].usage
  assert.throws(() => parseRegistry(saved))
  w.save({ ...saved, version: 1 })
  for (const end of [null, { executionEnded: false, childrenEnded: true }, { executionEnded: true, childrenEnded: false }]) {
    w.manager.stopped = () => end
    assert.equal(w.assess().ready, false)
    assert.equal(w.assess(check).ready, false)
  }
  w.manager.stopped = () => ({ executionEnded: true, childrenEnded: true })
  assert.equal(w.assess().ready, true)
  assert.equal(w.read().version, 4)
  w.issue({ ...request, purpose: "home" }, 2)
})

test("공유 사용과 예약을 따로 반납하고 마지막 예약을 풀 때 바로 검사한다", () => {
  const w = setup()
  const guest = { session: "guest", key: "second" }
  const next = { session: "session", key: "later" }
  w.assess({ ...guest, kind: "use" })
  w.assess({ ...next, kind: "reserve" })
  assert.equal(w.assess().ready, false)
  assert.equal(w.assess({ ...guest, kind: "release", session: "other" }).ready, false)
  assert.equal(w.read().issues[0].usage.uses[1].ended, false)
  assert.equal(w.assess({ ...guest, kind: "release" }).ready, false)
  assert.equal(w.assess({ ...next, kind: "cancel" }).ready, true)
  const saved = w.read()
  assert.equal(w.assess().ready, true)
  assert.deepEqual(w.read(), saved)
})

test("긴 조회 도중 새 사용과 예약이 들어왔다가 끝나도 앞 세대의 판정을 폐기한다", () => {
  for (const kind of ["use", "reserve"] as const) {
    const w = setup()
    w.manager.inventory = () => {
      w.manager.inventory = () => w.inventory
      const next = { key: "next", session: "other" }
      assert.equal(w.assess({ ...next, kind }).ready, false)
      assert.equal(w.assess({ ...next, kind: kind === "use" ? "release" : "cancel" }).ready, true)
      return w.inventory
    }
    assert.deepEqual(w.assess(), { ready: false, reason: "검사 도중 사용 기록 변경", retry: "마지막 반납" })
    assert.equal(w.assess(check).ready, true)
  }
})

test("증빙의 외부 보관본과 수신자, 전달 버전이 모두 맞아야 하고 전달 뒤 바뀌면 남긴다", () => {
  const w = setup()
  const file = join(w.use, ".evidence")
  const archive = join(w.root, "archive")
  const hash = createHash("sha256").update("자료").digest("hex")
  writeFileSync(file, "자료")
  assert.equal(w.assess().ready, false)
  const evidence = { name: ".evidence", hash, kind: "evidence" as const, archive, delivered: { recipient: "다른 수신자", hash } }
  w.inventory.files.push(evidence)
  writeFileSync(archive, "자료")
  assert.equal(w.assess(check).ready, false)
  evidence.delivered = { recipient: owner.recipient, hash: "이전 버전" }
  assert.equal(w.assess(check).ready, false)
  evidence.delivered.hash = hash
  evidence.archive = file
  assert.equal(w.assess(check).ready, false)
  evidence.archive = archive
  writeFileSync(archive, "이전 버전")
  assert.equal(w.assess(check).ready, false)
  writeFileSync(archive, "자료")
  assert.equal(w.assess(check).ready, true)
  writeFileSync(file, "변경")
  assert.equal(w.assess(check).ready, false)
})

test("열린 PR을 다시 읽지 못하거나 조회 중 같은 세대의 파일이 바뀌면 남긴다", () => {
  const w = setup("pr-body")
  const file = join(w.use, "body")
  const archive = join(w.root, "archive")
  const hash = createHash("sha256").update("본문").digest("hex")
  writeFileSync(file, "본문")
  writeFileSync(archive, "본문")
  w.inventory.files.push({ name: "body", kind: "pr-body", hash, archive, delivered: { recipient: owner.recipient, hash } })
  assert.equal(w.assess().ready, false)
  w.manager.openedBody = () => "다른 본문"
  assert.equal(w.assess(check).ready, false)
  w.manager.openedBody = () => "본문"
  assert.equal(w.assess(check).ready, true)
  w.manager.openedBody = () => {
    writeFileSync(file, "다른 본문")
    return "본문"
  }
  assert.equal(w.assess(check).ready, false)
})

test("관측 실패와 링크, 워크트리 중첩은 보류하고 등록부와 대조 파일을 지킨다", () => {
  const w = setup()
  w.manager.inventory = () => null
  assert.equal(w.assess().ready, false)
  const before = w.read()
  w.manager.inventory = () => {
    throw new Error("조회 실패")
  }
  assert.equal(w.assess(check).ready, false)
  w.manager.inventory = () => w.inventory
  symlinkSync(w.controls[0], join(w.use, "link"))
  assert.equal(w.assess(check).ready, false)
  w.trees.push(w.use)
  assert.equal(w.assess(check).ready, false)
  assert.deepEqual(w.read(), before)
})

test("승인되지 않은 반납과 다른 인스턴스의 요청은 사용 기록을 바꾸지 않는다", () => {
  const w = setup()
  const before = w.read()
  w.manager.authorized = () => false
  assert.equal(w.assess().ready, false)
  w.manager.authorized = () => true
  w.manager.instance = "other"
  assert.equal(w.assess().ready, false)
  assert.deepEqual(w.read(), before)
})

test("미전달 결과와 조회 중 변경된 보관 목록은 다음 점검까지 남긴다", () => {
  const w = setup()
  const file = join(w.use, "result")
  const archive = join(w.root, "saved")
  const hash = createHash("sha256").update("결과").digest("hex")
  writeFileSync(file, "결과")
  writeFileSync(archive, "결과")
  w.inventory.files.push({ kind: "result", name: "result", hash, archive, delivered: null })
  assert.equal(w.assess().ready, false)
  w.inventory.files[0] = { kind: "result", name: "result", hash, archive, delivered: { recipient: owner.recipient, hash } }
  let calls = 0
  w.manager.inventory = () => (++calls === 1 ? w.inventory : null)
  assert.equal(w.assess(check).ready, false)
  w.manager.inventory = () => w.inventory
  assert.equal(w.assess(check).ready, true)
})

test("마지막 PR 조회에서 외부 보관본만 바뀌어도 본문을 남긴다", () => {
  const w = setup("pr-body")
  const archive = join(w.root, "saved")
  writeFileSync(join(w.use, "body"), "본문")
  writeFileSync(archive, "본문")
  const hash = createHash("sha256").update("본문").digest("hex")
  w.inventory.files.push({ kind: "pr-body", name: "body", archive, hash, delivered: { recipient: owner.recipient, hash } })
  let calls = 0
  w.manager.openedBody = () => {
    if (++calls === 3) writeFileSync(archive, "변경")
    return "본문"
  }
  assert.equal(w.assess().ready, false)
  assert.equal(calls, 3)
})

test("참조를 한 파일에 묶은 복사본은 모든 객체가 별도로 보존된 때만 반납 판정을 통과한다", () => {
  const w = cleanupFixture("copy")
  const archive = join(w.root, "archive")
  w.inventory.repository = archive
  for (const dir of [archive, w.use]) mkdirSync(join(dir, ".git", "objects"), { recursive: true })
  for (const name of ["heads", "tags"]) mkdirSync(join(w.use, ".git", "refs", name), { recursive: true })
  writeFileSync(join(w.use, ".git", "packed-refs"), "참조")
  w.inventory.files.push({ kind: "input", name: ".git/packed-refs", hash: createHash("sha256").update("참조").digest("hex") })
  writeFileSync(join(w.use, ".git", "objects", "sample"), "객체")
  w.inventory.files.push({ kind: "input", name: ".git/objects/sample", hash: createHash("sha256").update("객체").digest("hex") })
  const commit = "a".repeat(40) + "\n"
  let stored = commit
  let unique = ""
  let revoke = false
  let reads = 0
  w.runner.git = (argv: string[]) => {
    const repo = argv[2]
    if (repo !== w.use && repo !== archive) return w.git(argv)
    const command = argv.slice(3).join(" ")
    let stdout = ""
    if (command === "worktree list --porcelain -z") stdout = "worktree " + repo + "\0\0"
    if (command.startsWith("rev-parse ")) stdout = repo + "\nfalse\n"
    if (command.startsWith("cat-file ")) stdout = commit + unique
    if (command.startsWith("rev-list ")) {
      stdout = stored
      if (revoke && ++reads === 2) w.manager.inventory = () => null
    }
    return { stdout, stderr: "", code: 0, timedOut: false }
  }
  assert.equal(w.assess().ready, true)
  revoke = true
  assert.equal(w.assess(check).ready, false)
  assert.equal(reads, 2)
  w.manager.inventory = () => w.inventory
  revoke = false
  let lists = 0
  w.manager.inventory = () => {
    if (++lists === 3) stored = ""
    return w.inventory
  }
  assert.equal(w.assess(check).ready, false, "마지막 목록 조회에서 보관 브랜치가 사라졌다")
  assert.equal(stored, "")
  stored = commit
  w.manager.inventory = () => w.inventory
  unique = "b".repeat(40) + "\n"
  assert.equal(w.assess(check).ready, false)
  unique = ""
  assert.equal(traceRemoval(w, [], "after:b"), "held")
  stored = "f".repeat(40) + "\n"
  assert.equal(w.run(), "held", "재시작 뒤 보관 참조에서 원래 객체를 찾을 수 없다")
  assert.ok(existsSync(join(w.use, ".git", "objects", "sample")))
  stored = commit
  assert.equal(w.run(), "closed")
})

test("인계로 최초 배정이 사라져도 종료를 확인해 반납하고 현재 워크트리와 겹치면 보류한다", () => {
  const w = setup()
  w.assign({ ...request, dispatch: "next" })
  forgetLaunch(w.repo, request.dispatch)
  w.issue({ ...request, purpose: "home" }, 2)
  w.manager.stopped = () => null
  assert.equal(w.assess().ready, false)
  w.manager.stopped = () => ({ executionEnded: true, childrenEnded: true })
  assert.equal(w.assess().ready, true)
  assert.equal(w.assess(check).ready, true)
  w.trees.push(w.use)
  assert.equal(w.assess(check).ready, false)
})

test("최종 목록을 읽는 도중 열린 PR 본문이 바뀌면 보류한다", () => {
  const w = setup("pr-body")
  const archive = join(w.root, "saved")
  writeFileSync(join(w.use, "body"), "본문")
  writeFileSync(archive, "본문")
  const hash = createHash("sha256").update("본문").digest("hex")
  w.inventory.files.push({ kind: "pr-body", name: "body", archive, hash, delivered: { recipient: owner.recipient, hash } })
  let body = "본문",
    lists = 0
  w.manager.inventory = () => {
    if (++lists === 3) body = "변경"
    return w.inventory
  }
  w.manager.openedBody = () => body
  assert.equal(w.assess().ready, false)
  assert.equal(body, "변경")
})

const proof = { pid: process.pid, exclusive: true, childrenEnded: true, preservationPinned: true }

function cleanupFixture(purpose: TempRequest["purpose"] = "home") {
  const w = setup(purpose)
  mkdirSync(join(w.use, "dir"))
  for (const name of ["dir/a", "dir/b"]) {
    writeFileSync(join(w.use, name), name)
    w.inventory.files.push({ name, kind: "input", hash: createHash("sha256").update(name).digest("hex") })
  }
  const manager: RecoveryManager & RetentionManager = Object.assign(w.manager, { prove: () => proof })
  const folder = dirname(w.use)
  const run = () => {
    const cwd = process.cwd()
    const result = withRun(w.runner.git, () => recoverTemp(manager, w.id))
    assert.equal(process.cwd(), cwd)
    for (const file of w.controls) assert.equal(readFileSync(file, "utf8"), "유지")
    return result
  }
  return { ...w, manager, folder, run }
}

// 잠금 폴더와 등록부 조작은 그대로 두고 발급 대상의 상대 이름 조작만 가로챈다.
function traceRemoval(w: ReturnType<typeof cleanupFixture>, calls: string[], stop?: string) {
  const originals = { unlinkSync: fs.unlinkSync, rmdirSync: fs.rmdirSync, renameSync: fs.renameSync }
  try {
    for (const op of ["unlinkSync", "rmdirSync"] as const) {
      fs[op] = (file) => {
        if (typeof file !== "string" || file.startsWith("/")) return originals[op](file)
        assert.ok(!file.includes("/"))
        if (stop === "before:" + file) throw new Error("직전 중단")
        calls.push(file)
        originals[op](file)
        if (stop === "after:" + file) throw new Error("직후 중단")
      }
    }
    fs.renameSync = (from, to) => {
      if (String(from).startsWith(w.parent) || String(to).startsWith(w.parent)) calls.push("이동")
      originals.renameSync(from, to)
    }
    syncBuiltinESMExports()
    return w.run()
  } finally {
    Object.assign(fs, originals)
    syncBuiltinESMExports()
  }
}

test("모든 항목의 삭제 직전과 직후에 중단해도 배타성을 다시 확인하고 한 번씩만 지운다", () => {
  for (const when of ["before", "after"])
    for (const leaf of ["b", "a", "dir", "use", "marker", "발급"]) {
      const w = cleanupFixture()
      assert.equal(w.assess().ready, true)
      const calls: string[] = []
      assert.equal(traceRemoval(w, calls, when + ":" + (leaf === "발급" ? w.id : leaf)), "held")
      assert.equal(w.read().issues[0].status, "removing")
      w.manager.prove = () => null
      assert.equal(traceRemoval(w, calls), "held")
      assert.equal(withRun(w.git, () => assessTemp(w.manager, w.id, { kind: "use", key: "late", session: "later" })).ready, false)
      w.manager.prove = () => proof
      assert.equal(traceRemoval(w, calls), "closed")
      assert.equal(existsSync(w.folder), false)
      assert.equal(w.read().issues[0].status, "closed")
      assert.equal(traceRemoval(w, calls), "closed")
      assert.deepEqual(calls, ["b", "a", "dir", "use", "marker", w.id])
      w.issue({ ...request, purpose: "home" }, 2)
    }
})

test("최종 검사 뒤 발급 폴더나 상위를 교체하면 대체 경로를 이동하거나 지우지 않는다", () => {
  for (const target of ["folder", "parent", "link"]) {
    const w = cleanupFixture()
    assert.equal(w.assess().ready, true)
    const swap = renameSync
    let inode = 0,
      proofs = 0
    w.manager.prove = () => {
      if (++proofs === 2) {
        const dir = target === "folder" ? w.folder : w.parent
        swap(dir, dir + "-old")
        if (target === "link") symlinkSync(dir + "-old", dir)
        else {
          mkdirSync(w.folder, { recursive: true, mode: 0o700 })
          if (target === "parent") writeFileSync(join(w.parent, "sibling"), "유지")
          writeFileSync(join(w.folder, "data"), "교체")
        }
        inode = statSync(w.folder).ino
      }
      return proof
    }
    const calls: string[] = []
    assert.equal(traceRemoval(w, calls), "held")
    assert.equal(traceRemoval(w, calls), "held")
    assert.deepEqual(calls, [])
    assert.equal(statSync(w.folder).ino, inode)
    if (target !== "link") assert.equal(readFileSync(join(w.folder, "data"), "utf8"), "교체")
  }
})

test("공유, 배타 증명 누락, 미분류 파일, 내부 링크와 워크트리가 있으면 처음부터 남긴다", () => {
  for (const kind of ["share", "reserve", "proof", "pid", "children", "archive", "unknown", "link", "tree", "changed"]) {
    const w = cleanupFixture()
    assert.equal(w.assess().ready, true)
    if (kind === "share" || kind === "reserve") w.assess({ kind: kind === "share" ? "use" : "reserve", key: "late", session: "guest" })
    if (kind === "proof") w.manager.prove = () => ({ ...proof, exclusive: false })
    if (kind === "pid") w.manager.prove = () => ({ ...proof, pid: 0 })
    if (kind === "children") w.manager.prove = () => ({ ...proof, childrenEnded: false })
    if (kind === "archive") w.manager.prove = () => ({ ...proof, preservationPinned: false })
    if (kind === "unknown") writeFileSync(join(w.use, ".unknown"), "보존")
    if (kind === "link") symlinkSync(w.controls[0], join(w.use, "link"))
    if (kind === "tree") w.trees.push(w.use)
    if (kind === "changed") writeFileSync(join(w.use, "dir/a"), "변경")
    const calls: string[] = []
    assert.equal(traceRemoval(w, calls), "held", kind)
    assert.deepEqual(calls, [])
    assert.equal(readFileSync(join(w.use, "dir/b"), "utf8"), "dir/b")
  }
})

test("중단 뒤 예정 밖 소실, 새 파일, 내용과 신원 변경, 기록 손상은 남은 폴더 전체를 보존한다", () => {
  for (const kind of ["missing", "extra", "hash", "identity", "record", "position"]) {
    const w = cleanupFixture()
    w.assess()
    assert.equal(traceRemoval(w, [], "before:b"), "held")
    const a = join(w.use, "dir/a")
    if (kind === "missing" || kind === "identity") renameSync(a, join(w.root, "old"))
    if (kind === "identity") writeFileSync(a, "dir/a")
    if (kind === "hash") writeFileSync(a, "changed")
    if (kind === "extra") writeFileSync(join(w.use, "extra"), "new")
    if (kind === "record" || kind === "position") {
      const data = w.read()
      const journal = data.issues[0].journal
      if (kind === "record") journal.entries[0].name = "../sibling"
      else journal.next++
      w.save(data)
    }
    const calls: string[] = []
    assert.equal(traceRemoval(w, calls), "held")
    assert.deepEqual(calls, [])
    assert.ok(existsSync(join(w.use, "dir/b")))
  }
})

test("이전 프로세스가 남긴 잠금을 회수하고 정리 중에는 다른 실행에 잠금을 넘기지 않는다", () => {
  const w = cleanupFixture()
  w.assess()
  const lock = stateFile(w.repo, "temp-lifecycle").read((dir) => dir + ".lock")
  assert.equal(tryTake(lock, "2147483647 stale"), true)
  let busy = false
  w.manager.prove = () => {
    assert.throws(() => withOwnerLock(lock, () => {}, { waitMs: 0 }), OwnerLockBusy)
    busy = true
    return proof
  }
  assert.equal(w.run(), "closed")
  assert.equal(busy, true)
})

test("자식 종료와 증빙 전달이 불확실하면 재시작 뒤에도 보존하고 완료와 실제 부재를 함께 확인한다", () => {
  for (const kind of ["child", "evidence"]) {
    const w = cleanupFixture()
    const archive = join(w.root, "archive")
    writeFileSync(archive, "dir/a")
    const first = w.inventory.files[0]
    const evidence = { ...first, kind: "evidence" as const, archive, delivered: null }
    if (kind === "child") w.manager.stopped = () => null
    else w.inventory.files[0] = evidence
    const release = () => withRun(w.git, () => assessTemp(w.manager, w.id, { kind: "release", key: "first", session: request.session }))
    assert.equal(release().ready, false)
    for (const manager of [w.manager, { ...w.manager }]) {
      assert.equal(
        withRun(w.git, () => recoverTemp(manager, w.id)),
        "held",
      )
      assert.equal(w.read().issues[0].status, "active")
      assert.ok(existsSync(w.folder))
    }
    w.manager.stopped = () => ({ executionEnded: true, childrenEnded: true })
    w.inventory.files[0] = { ...evidence, delivered: { recipient: owner.recipient, hash: first.hash } }
    assert.equal(release().ready, true)
    assert.equal(traceRemoval(w, [], "after:b"), "held")
    writeFileSync(archive, "변경")
    assert.equal(w.run(), "held")
    assert.equal(readFileSync(join(w.use, "dir/a"), "utf8"), "dir/a")
    writeFileSync(archive, "dir/a")
    assert.equal(w.run(), "closed")
    assert.ok(!existsSync(w.folder))
    mkdirSync(w.folder)
    assert.equal(w.run(), "held")
    assert.ok(existsSync(w.folder))
  }
})

test("이전 버전의 반납 기록도 다시 검사하고 최종 승인 중 등록부가 바뀌면 덮어쓰지 않는다", () => {
  const w = cleanupFixture()
  w.assess()
  const old = { ...w.read(), version: 2 }
  w.save(old)
  let count = 0
  w.manager.prove = () => {
    if (++count === 2) w.save({ ...old, issues: [] })
    return proof
  }
  assert.equal(w.run(), "held")
  assert.deepEqual(w.read().issues, [])
  assert.ok(existsSync(join(w.use, "dir/a")))
  w.save(old)
  assert.equal(w.run(), "closed")
})

test("같은 배정에서 발급 건이 하나라도 남으면 관리자는 재시작 후에도 재배정을 보류한다", () => {
  const w = cleanupFixture()
  w.assess()
  const other = { ...request, purpose: "home" as const, request: "second" }
  const second = join(w.parent, "sibling")
  const issuer = { repo: w.repo, parent: w.parent, instance: "local", active: () => ({ ...owner, ...other }) }
  const use = withRun(w.git, () => issueTemp(issuer, other))
  const id = dirname(use).split("/").pop()!
  const canReassign = () => w.read().issues.every((row) => row.status === "closed" && withRun(w.git, () => recoverTemp({ ...w.manager }, row.id)) === "closed")
  assert.equal(w.run(), "closed")
  assert.equal(canReassign(), false)
  const manager = { ...w.manager, inventory: () => ({ files: [] }) }
  assert.equal(withRun(w.git, () => assessTemp(manager, id, first)).ready, true)
  assert.equal(
    withRun(w.git, () => recoverTemp(manager, id)),
    "closed",
  )
  assert.equal(canReassign(), true)
  assert.equal(readFileSync(second, "utf8"), "유지")
})

test("재시작 뒤 같은 목록을 다른 키 순서로 읽어도 정리를 이어 간다", () => {
  const w = cleanupFixture()
  w.assess()
  assert.equal(traceRemoval(w, [], "after:b"), "held")
  w.manager.inventory = () => ({ files: w.inventory.files.map(({ kind, hash, name }) => ({ kind, hash, name })) })
  assert.equal(w.run(), "closed")
})

function managedFixture() {
  const w = fixture()
  const state = {
    systemService: true,
    dedicatedAccount: true,
    privateDisk: true,
    protectedRegistry: true,
    noOtherWriters: true,
    confined: true,
    entryBlocked: true,
    restartBlocked: true,
    serviceStopped: true,
    group: "present" as const,
    events: "populated 0",
  }
  const assigned: { id: string; owner: typeof owner }[] = []
  const errors: string[] = [],
    notices: string[] = []
  const inventory: Inventory = { files: [] }
  let locked = true
  const manager: ExecutionManager & TempManager = {
    ...w.manager,
    account: "private",
    lease: "assignment",
    locked: () => locked,
    register: (id, source) => {
      assigned.push({ id, owner: source })
      return true
    },
    assigned: () => structuredClone(assigned),
    service: () => state,
    active: (_dispatch, purpose, key) => ({ ...owner, purpose, request: key }),
    authorized: () => true,
    stopped: () => ({ executionEnded: true, childrenEnded: true }),
    inventory: () => inventory,
    openedBody: () => null,
    cleaner: () => process.pid,
    pinned: () => true,
    cleanerEnded: () => true,
    unlock: () => {
      locked = false
      return true
    },
    error: (line) => errors.push(line),
    notify: (line) => {
      notices.push(line)
      return true
    },
  }
  const issue = (key = "1") => withRun(w.git, () => issueManaged(manager, { ...request, purpose: "home", request: key }))
  const run = (event?: Parameters<typeof recheckManaged>[1]) => withRun(w.git, () => recheckManaged({ ...manager }, event))
  const release = () => withRun(w.git, () => releaseManaged({ ...manager }))
  const controls = () => {
    for (const file of w.controls) assert.equal(readFileSync(file, "utf8"), "유지")
  }
  return { ...w, manager, state, assigned, errors, notices, inventory, issue, run, release, controls }
}

test("전용 계정과 배정 기록 없이는 경로를 내주지 않고 다른 배정이나 등록부 누락 때 원위치에 남긴다", () => {
  const w = managedFixture()
  w.state.dedicatedAccount = false
  assert.throws(() => w.issue())
  assert.deepEqual(w.assigned, [])
  w.state.dedicatedAccount = true
  const use = w.issue()
  assert.equal(w.issue(), use)
  const saved = w.read()
  for (const broken of [
    { ...saved, bindings: [] },
    { ...saved, issues: [] },
    { ...saved, bindings: [...saved.bindings, ...saved.bindings] },
    { ...saved, version: 3 },
  ]) {
    w.save(broken)
    assert.equal(w.run(), false)
    assert.equal(w.release(), false)
    assert.ok(existsSync(use))
  }
  w.save(saved)
  w.manager.lease = "other"
  assert.equal(w.run(), false)
  assert.ok(existsSync(use))
  assert.ok(w.errors.length)
  w.controls()
})

test("자식 종료나 배타성 미확인 때 같은 폴더와 배정 잠금을 유지하고 모든 발급과 정리 프로세스가 끝나야 해제한다", () => {
  const w = managedFixture()
  const use = w.issue(),
    other = w.issue("2")
  const ino = statSync(use).ino
  w.state.events = "populated 1"
  assert.equal(w.run(), false)
  assert.equal(w.read().issues[0].usage.uses[0].ended, false)
  assert.equal(w.release(), false)
  w.state.events = "populated 0"
  w.manager.cleaner = () => process.pid + 1
  assert.equal(w.run(), false)
  assert.match(w.read().bindings[0].notices.at(-1).reason, /배타/)
  assert.equal(statSync(use).ino, ino)
  w.manager.cleaner = () => process.pid
  assert.equal(w.run({ id: w.assigned[0].id, action: check }), false)
  assert.ok(!existsSync(use) && existsSync(other))
  assert.equal(w.release(), false)
  assert.equal(w.run(), true)
  w.manager.cleanerEnded = () => false
  assert.equal(w.release(), false)
  w.manager.cleanerEnded = () => true
  mkdirSync(dirname(other))
  assert.equal(w.release(), false)
  fs.rmdirSync(dirname(other))
  assert.equal(w.release(), true)
  assert.equal(w.manager.locked(), false)
  w.controls()
})

test("전달 보류 사유와 재확인 시점을 먼저 저장하고 재시작 뒤 실패한 알림만 재시도한다", () => {
  const w = managedFixture(),
    use = w.issue()
  const hash = createHash("sha256").update("자료").digest("hex")
  const archive = join(w.root, "archive")
  writeFileSync(archive, "자료")
  writeFileSync(join(use, "proof"), "자료")
  w.inventory.files.push({ name: "proof", kind: "evidence", hash, archive, delivered: null })
  const send = w.manager.notify
  w.manager.notify = () => {
    throw new Error("통신 실패")
  }
  assert.equal(w.run(), false)
  assert.deepEqual(w.read().bindings[0].notices.at(-1), { reason: "보관본 또는 전달 버전 미확인", retry: "보관과 전달 확인", sent: false })
  assert.equal(w.release(), false)
  w.manager.notify = send
  assert.equal(w.run(), false)
  assert.equal(w.run(), false)
  assert.equal(w.notices.length, 1)
  assert.match(w.notices[0], /task .*보관과 전달 확인/)
  w.inventory.files[0].delivered = { recipient: owner.recipient, hash }
  assert.ok(w.run())
  assert.ok(!existsSync(use))
  assert.ok(w.release())
  w.controls()
})

test("등록부 쓰기 실패는 별도로 보고하고 삭제 중단 뒤에는 새 증명을 받아 남은 항목만 정리한다", () => {
  const w = managedFixture(),
    use = w.issue()
  const rename = fs.renameSync
  try {
    fs.renameSync = (from, to) => {
      if (String(to).endsWith("registry.json")) throw new Error("쓰기 실패")
      rename(from, to)
    }
    syncBuiltinESMExports()
    assert.equal(w.run(), false)
    assert.ok(w.errors.some((e) => e.includes("등록부")))
    assert.ok(existsSync(use))
  } finally {
    fs.renameSync = rename
    syncBuiltinESMExports()
  }
  const calls: string[] = []
  assert.equal(traceRemoval(w, calls, "after:use"), false)
  assert.equal(w.read().issues[0].status, "removing")
  assert.match(w.read().bindings[0].notices.at(-1).reason, /정리 중단/)
  w.state.restartBlocked = false
  assert.equal(w.run(), false)
  assert.ok(existsSync(dirname(use)))
  w.state.restartBlocked = true
  assert.equal(traceRemoval(w, calls), true)
  assert.deepEqual(calls, ["use", "marker", w.assigned[0].id])
  assert.ok(w.release())
  w.controls()
})

test("보류 사유가 달라지고 정리가 끝나도 전달하지 못한 알림을 순서대로 재시도한다", () => {
  const w = managedFixture()
  w.issue()
  const send = w.manager.notify
  w.manager.notify = () => false
  w.state.events = "populated 1"
  assert.equal(w.run(), false)
  w.state.events = "populated 0"
  w.manager.pinned = () => false
  assert.equal(w.run(), false)
  w.manager.pinned = () => true
  assert.ok(w.run())
  assert.equal(w.release(), false)
  w.manager.notify = send
  assert.ok(w.release())
  assert.match(w.notices[0], /자식 종료/)
  assert.match(w.notices[1], /배타 실행/)
  w.controls()
})

test("누락 알림을 다시 보내는 동안 앞에서 확인한 발급 경로가 생기거나 상위를 읽지 못하면 배정 잠금을 유지한다", () => {
  for (const kind of ["recreated", "parent"]) {
    const w = managedFixture()
    const firstFolder = dirname(w.issue())
    w.issue("2")
    w.state.events = "populated 1"
    w.manager.notify = () => false
    assert.equal(w.run(), false)
    w.state.events = "populated 0"
    assert.ok(w.run())
    w.manager.notify = (text) => {
      if (text.includes(w.assigned[1].id)) {
        if (kind === "recreated") mkdirSync(firstFolder)
        else renameSync(w.parent, w.parent + "-old")
      }
      return true
    }
    assert.equal(w.release(), false)
    assert.ok(w.manager.locked())
    if (kind === "parent") renameSync(w.parent + "-old", w.parent)
    else assert.ok(existsSync(firstFolder))
    w.controls()
  }
})
