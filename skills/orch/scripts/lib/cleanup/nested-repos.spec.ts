import assert from "node:assert/strict"
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, test } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { plantRepo } from "../../../tests/fixtures/temp-worktrees.ts"
import { withRun } from "../proc.ts"
import { nestedRepos, nestedReposCheck } from "./nested-repos.ts"

let root = ""
let tree = ""

beforeEach(() => {
  root = realpathSync(tempDir("nested-repos-"))
  tree = join(root, "tree")
  mkdirSync(join(tree, "src"), { recursive: true })
  writeFileSync(join(tree, ".git"), "gitdir: /somewhere\n")
  writeFileSync(join(tree, "src", "a.ts"), "x")
})

const found = () => {
  const done = nestedRepos(tree)
  assert.ok(done.ok, done.ok ? "" : done.reason)
  return done.found
}

// worktree list 와 ls-files --stage 의 답만 있는 git
function check({ worktrees = [] as string[], submodules = [] as string[], fail = "" } = {}) {
  return withRun(
    (argv) => {
      const line = argv.join(" ")
      if (fail && line.includes(fail)) return { code: 128, stdout: "", stderr: "fatal: 읽지 못함", timedOut: false }
      const stdout = line.includes("worktree list") ? [tree, ...worktrees].map((path) => `worktree ${path}\nHEAD 1\n\n`).join("") : submodules.map((path) => `160000 1 0\t${path}\0`).join("")
      return { code: 0, stdout, stderr: "", timedOut: false }
    },
    () => nestedReposCheck(tree),
  )
}

describe("안에 든 다른 git 저장소 찾기", () => {
  test("워크트리 자신의 .git 은 세지 않는다", () => {
    assert.deepEqual(found(), [])
    assert.deepEqual(check(), { state: "pass" })
  })

  test("추적 파일이 있는 폴더, 무시 폴더, 깊은 폴더의 저장소와 bare 저장소, 이름을 바꾼 .git 을 찾는다", () => {
    plantRepo(join(tree, "src"))
    plantRepo(join(tree, "node_modules", "@a", "b"))
    plantRepo(join(tree, "dist", "mine.git"), true)
    plantRepo(join(tree, "docs", ".git-보관"), true)
    // 추적하는 파일이 있는 폴더 아래의 새 폴더와, 파일을 모두 지운 폴더
    mkdirSync(join(tree, "pkg"))
    writeFileSync(join(tree, "pkg", "a.ts"), "x")
    plantRepo(join(tree, "pkg", "new"))
    plantRepo(join(tree, "emptied"))
    assert.deepEqual(found(), ["dist/mine.git", "docs/.git-보관", "emptied", "node_modules/@a/b", "pkg/new", "src"])
  })

  test("HEAD, objects, refs 가 파일인 폴더는 저장소가 아니고, 링크로 둔 objects 는 저장소다", () => {
    mkdirSync(join(tree, "dist", "assets"), { recursive: true })
    for (const name of ["HEAD", "objects", "refs"]) writeFileSync(join(tree, "dist", "assets", name), "x")
    assert.deepEqual(found(), [])
    mkdirSync(join(tree, "linked", "refs"), { recursive: true })
    writeFileSync(join(tree, "linked", "HEAD"), "ref: refs/heads/main\n")
    symlinkSync(join(root), join(tree, "linked", "objects"))
    assert.deepEqual(found(), ["linked"])
    mkdirSync(join(tree, "loop", "refs"), { recursive: true })
    writeFileSync(join(tree, "loop", "HEAD"), "x")
    symlinkSync("objects", join(tree, "loop", "objects"))
    assert.equal(nestedRepos(tree).ok, false, "제자리를 도는 링크는 읽지 못한 것이다")
  })

  test("맨 위의 bare 저장소와, 찾은 저장소에 든 저장소도 찾는다", () => {
    plantRepo(tree, true)
    plantRepo(join(tree, "src"))
    plantRepo(join(tree, "src", "in"))
    plantRepo(join(tree, "src", ".git", "modules", "sub"), true)
    assert.deepEqual(found(), [".", "src", "src/in"])
    assert.deepEqual(check(), { state: "block", reason: "안에 다른 git 저장소가 있다: ., src, src/in" })
  })

  test(".git 이 파일이거나 링크여도 저장소다", () => {
    mkdirSync(join(tree, "file"))
    writeFileSync(join(tree, "file", ".git"), "gitdir: ../elsewhere\n")
    mkdirSync(join(tree, "link"))
    symlinkSync(join(root, "elsewhere"), join(tree, "link", ".git"))
    assert.deepEqual(found(), ["file", "link"])
  })

  test("링크를 따라가지 않아 밖의 저장소는 세지 않고, 링크가 돌아도 끝난다", () => {
    plantRepo(join(root, "outside"))
    symlinkSync(join(root, "outside"), join(tree, "src", "outside"))
    symlinkSync(tree, join(tree, "src", "loop"))
    assert.deepEqual(found(), [])
  })

  test("폴더를 읽지 못하면 모름이다", () => {
    const done = withRun(
      () => assert.fail("git 을 부르지 않는다"),
      () => nestedReposCheck(join(root, "없는-폴더")),
    )
    assert.equal(done.state, "unknown")
  })

  test("등록된 안쪽 워크트리와 서브모듈은 다른 확인이 맡고, 나머지만 이름을 적는다", () => {
    for (const rel of ["inner", "sub", "a", "b", "c", "d"]) plantRepo(join(tree, rel))
    const known = { worktrees: [join(tree, "inner")], submodules: ["sub"] }
    assert.deepEqual(check(known), { state: "block", reason: "안에 다른 git 저장소가 있다: a, b, c 외 1개" })
  })

  for (const fail of ["worktree list", "ls-files --stage"]) {
    test(`저장소를 찾았는데 ${fail} 를 읽지 못하면 모름이다`, () => {
      plantRepo(join(tree, "src"))
      assert.equal(check({ fail }).state, "unknown")
    })
  }
})
