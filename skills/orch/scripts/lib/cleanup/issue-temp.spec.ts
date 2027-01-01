import assert from "node:assert/strict"
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import type { TempRequest } from "../../core/temp-lifecycle.ts"
import type { TempManager } from "./temp-lifecycle.ts"
import { parseRegistry } from "./temp-lifecycle.schema.ts"
import { recordLaunch } from "../launch/launched.ts"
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
  return { repo, parent, root, manager, trees, issue, assign, read, save, fail: () => issue(request, 2) }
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
    { ...saved, version: 2 },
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
