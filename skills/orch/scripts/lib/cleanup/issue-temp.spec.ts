import { createHash } from "node:crypto"
import assert from "node:assert/strict"
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import type { Action, TempRequest } from "../../core/temp-lifecycle.ts"
import type { Inventory } from "./temp-content.ts"
import { assessTemp, type RetentionManager, type TempManager } from "./temp-lifecycle.ts"
import { parseRegistry } from "./temp-lifecycle.schema.ts"
import { forgetLaunch, recordLaunch } from "../launch/launched.ts"
import { currentRunner, withRun } from "../proc.ts"
import { stateFile } from "../state-layout.ts"
import { issueTempCommand } from "./issue-temp.ts"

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
    { ...saved, version: 3 },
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
  assert.equal(w.read().version, 2)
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
  const w = setup("copy")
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
