// lib/folder-paths.ts 의 경로 바꾸기. 저장된 기록마다의 확인은 stored-paths.spec.ts 가 한다.
import assert from "node:assert/strict"
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { beforeEach } from "node:test"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { moveFolder, moveFolderBack } from "../../tests/helpers/moved-folder.ts"
import { linkedWorktree } from "../../tests/helpers/repo-git.ts"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { existsMoved, fileKey, keyPath, liveArgs, livePath, livePathOr, liveSetting, liveWait, readLive, readMoved } from "./folder-paths.ts"
import { currentRunner, withRun } from "./proc.ts"
import { FOLDER_RECORD } from "./work-folder.ts"

let top = ""
let repo = ""
beforeEach(() => {
  top = tempDir("folder-paths-")
  repo = join(top, "repo")
  mkdirSync(join(repo, ".git"), { recursive: true })
  put(".orch/specs/a.md")
})

function put(rel: string, at = repo): string {
  const path = join(at, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, "글")
  return path
}

const old = (rel: string) => join(repo, ".orch", rel)
const fresh = (rel: string) => join(repo, ".foreman", rel)

// git 이 추적하는 파일이 없는 저장소로 본다
function noneTracked(body: () => void): void {
  const lookup = currentRunner()
  withRun((argv, opts) => (argv.includes("ls-files") ? { code: 0, stdout: "", stderr: "", timedOut: false } : lookup(argv, opts)), body)
}

// 옛 이름만 있는 저장소의 결과가 예전과 같은지 함께 본다
test("옮기지 않은 저장소에서는 어떤 경로도 바꾸지 않는다", () => {
  for (const path of [old("specs/a.md"), old("없는.md"), join(top, "docs/a.md"), "specs/a.md", ".orch/specs/a.md", ""]) assert.equal(livePath(path), path)
  assert.equal(liveSetting(repo, ".orch/board.json"), ".orch/board.json")
  const args = ["--spec", old("specs/a.md"), `--file=${old("board.json")}`, ".orch/specs/a.md"]
  assert.deepEqual(liveArgs(args, repo), args)
})

test("저장소가 옮겨졌으면 옛 경로를, 되돌려졌으면 새 경로를 지금 자리로 바꾼다", () => {
  moveFolder(repo)
  assert.equal(livePath(old("specs/a.md")), fresh("specs/a.md"))
  assert.equal(livePath(fresh("specs/a.md")), fresh("specs/a.md"))
  // 아직 없는 파일도 바꾼다. 거기에 쓸 수 있다
  assert.equal(livePath(old("queue/new.out")), fresh("queue/new.out"))
  moveFolderBack(repo)
  for (const path of [old("specs/a.md"), fresh("specs/a.md")]) assert.equal(livePath(path), old("specs/a.md"))
})

test("방금 구한 경로의 파일이 옮겨졌으면 지금 자리에서 찾고, 어디에도 없으면 없다고 한다", () => {
  const seen = (rel: string) => [old(rel), fresh(rel)].map((path) => existsMoved(path))
  moveFolder(repo)
  assert.equal(readMoved(old("specs/a.md")), "글")
  assert.deepEqual(
    [seen("specs/a.md"), seen("없는.md")],
    [
      [true, true],
      [false, false],
    ],
  )
  assert.throws(() => readMoved(old("없는.md")), { code: "ENOENT" })
  moveFolderBack(repo)
  assert.equal(readMoved(fresh("specs/a.md")), "글")
  assert.deepEqual(
    [seen("specs/a.md"), seen("없는.md")],
    [
      [true, true],
      [false, false],
    ],
  )
  assert.throws(() => readMoved(old("없는.md")), { code: "ENOENT" })
})

test("경로마다 그 저장소를 따로 판단해, 옮긴 저장소와 옮기지 않은 저장소가 섞여도 된다", () => {
  const other = join(top, "other")
  put(".orch/board.json", other)
  moveFolder(repo)
  assert.equal(livePath(join(other, ".orch/board.json")), join(other, ".orch/board.json"))
  assert.equal(livePath(old("board.json")), fresh("board.json"))
})

test("워크트리의 worker-specs 와 scratch 는 있는 쪽의 경로를 낸다", () => {
  const tree = join(top, "tree")
  linkedWorktree(repo, tree)
  put(".orch/worker-specs/a/a.md", tree)
  moveFolder(repo)
  for (const name of [".orch", ".foreman"]) assert.equal(livePath(join(tree, name, "worker-specs/a/a.md")), join(tree, ".orch/worker-specs/a/a.md"))
  assert.equal(livePath(join(tree, ".orch/scratch/x")), join(tree, ".foreman/scratch/x"))
})

test("없어진 저장소와 작업 폴더가 아닌 같은 이름의 폴더는 그대로 둔다", () => {
  const gone = join(top, "gone/.orch/specs/a.md")
  assert.equal(livePath(gone), gone)
  const nested = put(".orch/data/.foreman/a.md")
  assert.equal(livePath(nested), nested)
})

test("옮기지 않은 저장소에 있는 다른 도구의 .foreman 은 경로와 키를 바꾸지 않고, 되돌린 저장소의 기록만 .orch 로 바꾼다", () => {
  const notes = put(".foreman/notes.txt")
  const board = put(".foreman/boards/main.json")
  noneTracked(() => {
    for (const path of [notes, board, fresh("boards/new.json"), fresh("없는.txt"), join(repo, ".foreman")]) {
      assert.equal(livePath(path), path)
      assert.equal(liveSetting(repo, path), path)
      assert.equal(keyPath(path), path)
    }
    // 옮겼다가 되돌린 저장소에 남은 기록이다
    assert.equal(livePath(fresh("specs/a.md")), old("specs/a.md"))
    assert.equal(livePath(fresh("specs/지운.md")), old("specs/지운.md"))
  })
})

test("다른 저장소의 폴더를 정하지 못하면 livePath 는 던지고, 저장된 칸과 인자와 설정은 받은 경로를 그대로 낸다", () => {
  put(".foreman/board.json")
  const path = old("specs/a.md")
  noneTracked(() => {
    assert.throws(() => livePath(old("없는.md")), /STATE-FOLDER/)
    assert.equal(livePath(path, { soft: true }), path)
    assert.equal(livePathOr(path), path)
    assert.equal(liveSetting(repo, path), path)
    assert.deepEqual(liveArgs([old("없는.md")], repo), [old("없는.md")])
  })
  assert.equal(livePathOr(null), null)
  assert.equal(livePathOr(undefined), undefined)
})

test("다른 저장소의 이동이 멈춰 있어도 저장된 칸은 적힌 대로 내고, 파일은 이름이 바뀌기 전후의 자리에서 읽으며, 어디에도 없을 때만 기다린다", () => {
  const path = old("specs/a.md")
  const real = Atomics.wait
  let waits = 0
  let onWait = () => {}
  Atomics.wait = (() => (waits++, onWait(), "timed-out")) as typeof Atomics.wait
  try {
    put(`.orch/${FOLDER_RECORD}`)
    for (let i = 0; i < 3; i++) {
      assert.equal(livePathOr(path), path)
      assert.deepEqual(liveWait({ spec: path, args: ["--spec", path], cwd: top }), { spec: path, args: ["--spec", path], cwd: top })
    }
    assert.equal(readLive(path), "글", "이름을 바꾸기 전이다")
    renameSync(join(repo, ".orch"), join(repo, ".foreman"))
    assert.equal(readLive(path), "글", "이름은 바뀌었고 진행 기록이 남았다")
    assert.equal(waits, 0)
    rmSync(fresh("specs/a.md"))
    onWait = () => {
      rmSync(fresh(FOLDER_RECORD))
      renameSync(join(repo, ".foreman"), join(repo, ".orch"))
      put(".orch/specs/a.md")
      onWait = () => {}
    }
    assert.equal(readLive(path), "글")
    assert.equal(waits, 1)
    // 정한 뒤에는 다른 도구의 .foreman 에서 대신 읽지 않는다
    rmSync(path)
    put(".foreman/specs/a.md")
    noneTracked(() => assert.throws(() => readLive(path), { code: "ENOENT" }))
  } finally {
    Atomics.wait = real
  }
})

test("설정 값은 적은 꼴(상대 경로, 절대 경로)을 지켜 바꾼다", () => {
  moveFolder(repo)
  assert.equal(liveSetting(repo, ".orch/board.json"), ".foreman/board.json")
  assert.equal(liveSetting(repo, old("specs")), fresh("specs"))
  assert.equal(liveSetting(repo, "docs/board.json"), "docs/board.json")
})

test("비교 키는 폴더를 옮기기 전후와 되돌린 뒤에 같고, 저장소 안쪽의 다른 .foreman 은 바꾸지 않는다", () => {
  const before = fileKey(old("specs/a.md"))
  assert.equal(before, old("specs/a.md"))
  moveFolder(repo)
  for (const path of [old("specs/a.md"), fresh("specs/a.md")]) assert.equal(fileKey(path), before)
  assert.equal(keyPath(fresh("board.json")), old("board.json"))
  const nested = put("docs/.foreman/a.md")
  assert.equal(keyPath(nested), nested)
  moveFolderBack(repo)
  assert.equal(fileKey(old("specs/a.md")), before)
})

test("세션이 넘긴 인자는 경로뿐인 값만 바꾸고, 문장과 있는 파일과 옵션 이름은 그대로 둔다", () => {
  moveFolder(repo)
  const keep = ["--run", "run_1", "PR 본문은 .orch/data/pr.md 에 둔다", `지시서는 ${old("specs/a.md")} 다`, `${old("a.md")}\n둘째 줄`, "docs/a.md", "--note=.orch 를 읽는다"]
  assert.deepEqual(liveArgs(keep, repo), keep)
  assert.deepEqual(liveArgs([old("specs/a.md"), `--spec=${old("specs/a.md")}`, ".orch/specs/a.md", "--file=.orch/board.json"], repo), [
    fresh("specs/a.md"),
    `--spec=${fresh("specs/a.md")}`,
    ".foreman/specs/a.md",
    "--file=.foreman/board.json",
  ])
  // 되돌린 저장소에 새 경로를 넘겨도 같다
  moveFolderBack(repo)
  assert.deepEqual(liveArgs([fresh("specs/a.md")], repo), [old("specs/a.md")])
})

test("홈의 작업 폴더를 ~ 로 적은 인자도 바꾼다", () => {
  put(".orch/board.json", homedir())
  moveFolder(homedir())
  try {
    assert.deepEqual(liveArgs(["~/.orch/board.json"], repo), [join(homedir(), ".foreman/board.json")])
  } finally {
    rmSync(join(homedir(), ".orch"))
    rmSync(join(homedir(), ".foreman"), { recursive: true })
  }
})

test("대기 줄은 지시서와 인자를 함께 바꾸고, 없는 칸을 더하지 않는다", () => {
  moveFolder(repo)
  assert.deepEqual(liveWait({ spec: old("specs/a.md"), args: ["--spec", old("specs/a.md")], cwd: repo }), { spec: fresh("specs/a.md"), args: ["--spec", fresh("specs/a.md")], cwd: repo })
  assert.deepEqual(liveWait({ id: "a" }), { id: "a" })
})
