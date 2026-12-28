// 리뷰할 범위를 고르는 규칙과 diff 를 읽는 규칙을 본다. git 은 부르지 않고 인자와 출력을 가짜로 준다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { GIT_OPTIONS, nearestSpot, parseDiff, readDiff, renderDiff, reviewRange, splitFiles, type Git } from "./review-range.ts"

const TREE = "e".repeat(40)
const LAST = { reviewed: "last", ancestor: "before" }

// merge-base 는 ancestor, merge-tree 는 TREE 를 내는 git. 없는 커밋을 물으면 실패한다
function fakeGit(known: string[], merged = `${TREE}\n`, moved = false) {
  const calls: { args: string[]; allowed: number[] | undefined }[] = []
  const run: Git = (_cwd, args, allowed) => {
    calls.push({ args, allowed })
    if (args[1] === "--is-ancestor" && moved) throw new Error("들어 있지 않다")
    if (args[0] === "merge-base") return "ancestor\n"
    if (args[0] === "merge-tree") return merged
    if (args[0] === "cat-file" && known.includes(args[2])) return ""
    throw new Error(`git ${args[0]} 실패`)
  }
  return { run, calls }
}

test("첫 리뷰는 기준 브랜치에서 갈라진 뒤의 PR 변경 전체를 본다", () => {
  assert.deepEqual(reviewRange(".", "base", "head", null, fakeGit([]).run), { from: "ancestor", ancestor: "ancestor", mode: "full" })
})

test("다시 리뷰할 때는 지난 리뷰에 기준 브랜치를 합친 tree 와 비교해 합쳐 들어온 변경을 뺀다", () => {
  const { run, calls } = fakeGit(["last^{commit}"])
  assert.deepEqual(reviewRange(".", "base", "head", LAST, run), { from: TREE, ancestor: "ancestor", mode: "incremental" })
  // 충돌이 나면 1 로 끝나도 tree 를 읽는다
  assert.deepEqual(calls.at(-1), { args: ["merge-tree", "--write-tree", "--no-messages", "last", "ancestor"], allowed: [0, 1] })
})

test("지난 리뷰 커밋이 사라졌으면 전체를 다시 본다", () => {
  assert.equal(reviewRange(".", "base", "head", { ...LAST, reviewed: "gone" }, fakeGit([]).run).mode, "full")
})

test("PR 의 base 를 바꿔 지난 리뷰의 공통 조상이 빠졌으면, 새로 들어온 변경을 보도록 전체를 다시 본다", () => {
  assert.equal(reviewRange(".", "base", "head", LAST, fakeGit(["last^{commit}"], undefined, true).run).mode, "full")
})

test("합친 tree 를 읽지 못하면 엉뚱한 범위를 리뷰하지 않고 실패한다", () => {
  assert.throws(() => reviewRange(".", "base", "head", LAST, fakeGit(["last^{commit}"], "").run), /tree 를 만들지 못했다/)
})

test("git 은 PR 의 .gitattributes 대신 빈 tree 의 속성을 읽어, PR 이 바뀐 내용을 이진 파일로 감추지 못한다", () => {
  // 빈 tree 의 SHA 는 git 이 정한 값이다
  assert.ok(GIT_OPTIONS.includes("--attr-source=4b825dc642cb6eb9a060e54bf8d69288fbee4904"))
})

test("PR 이 .gitmodules 에 ignore = all 을 적어도 서브모듈이 가리키는 커밋의 변경을 리뷰에서 빼지 못한다", () => {
  const calls: string[][] = []
  readDiff(".", "from", "to", (_cwd, args) => {
    calls.push(args)
    return ""
  })
  assert.equal(calls.length, 1)
  assert.ok(calls[0].includes("--ignore-submodules=none"))
})

test("diff 의 줄마다 새 파일의 줄 번호를 붙이고 생성 파일은 이름만 알린다", () => {
  const files = parseDiff(
    [
      "diff --git a/a b.txt b/a b.txt",
      "--- a/a b.txt\t",
      "+++ b/a b.txt\t",
      "@@ -9,3 +9,3 @@",
      " 줄 9",
      "-줄 10",
      "+-- 머리처럼 보이는 줄",
      " 줄 11",
      "diff --git a/package-lock.json b/package-lock.json",
      "--- a/package-lock.json",
      "+++ b/package-lock.json",
      "@@ -1 +1 @@",
      "-1",
      "+2",
      "",
    ].join("\n"),
  )
  const { diff, index, count } = renderDiff(files)
  assert.equal(count, 1)
  assert.equal(diff, ["=== a b.txt", "@@", "     9  줄 9", "       -줄 10", "    10 +-- 머리처럼 보이는 줄", "    11  줄 11", ""].join("\n"))
  assert.match(index, /package-lock\.json: 도구가 만든/)
})

test("모든 파일이 순서대로 정확히 한 부분에 들어가고, 크기를 넘는 파일은 혼자 한 부분이 된다", () => {
  const file = (path: string, size: number) => ({ path, hunks: [[{ kind: "+" as const, old: 0, now: 1, text: "x".repeat(size) }]] })
  const files = [10, 900, 10, 200, 200, 200, 10, 5000, 10, 0].map((size, index) => file(`${index}.ts`, size))
  const parts = splitFiles([...files, file("package-lock.json", 9000)], 600)
  const paths = parts.map((part) => part.map(({ path }) => path))
  assert.deepEqual(
    paths.flat(),
    files.map(({ path }) => path),
  )
  for (const part of parts) assert.ok(part.length === 1 || Buffer.byteLength(renderDiff(part).diff) <= 600)
  assert.ok(paths.some((part) => part.join() === "1.ts"))
  assert.ok(paths.some((part) => part.join() === "7.ts"))
  assert.equal(splitFiles(files, 1e6).length, 1)
})

test("이름만 바뀐 파일과 지운 파일의 경로를 읽는다", () => {
  const files = parseDiff(
    [
      "diff --git a/gone.txt b/gone.txt",
      "deleted file mode 100644",
      "--- a/gone.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-1",
      "diff --git a/old.txt b/new.txt",
      "similarity index 100%",
      "rename from old.txt",
      "rename to new.txt",
      "",
    ].join("\n"),
  )
  assert.deepEqual(
    files.map(({ path }) => path),
    ["gone.txt", "new.txt"],
  )
  assert.deepEqual(nearestSpot(files, "gone.txt", 1), { path: "gone.txt", side: "LEFT", line: 1 })
})

test("지적은 PR diff 에 보이는 가장 가까운 줄에 단다", () => {
  const files = parseDiff(
    [
      "diff --git a/web/a.ts b/web/a.ts",
      "--- a/web/a.ts",
      "+++ b/web/a.ts",
      "@@ -10,2 +10,3 @@",
      " 문맥",
      "+더한 줄",
      " 문맥",
      "diff --git a/docs/b.md b/docs/b.md",
      "--- a/docs/b.md",
      "+++ b/docs/b.md",
      "@@ -1 +1 @@",
      "-옛 줄",
      "+새 줄",
      "",
    ].join("\n"),
  )
  const at = (path: string, line: number | null) => {
    const spot = nearestSpot(files, path, line)
    return spot && `${spot.path}:${spot.line}`
  }
  assert.equal(at("web/a.ts", 12), "web/a.ts:12")
  assert.equal(at("web/a.ts", 90), "web/a.ts:12")
  assert.equal(at("web/a.ts", null), "web/a.ts:11", "줄을 모르면 바뀐 줄에 단다")
  assert.equal(at("web/other.ts", 3), "web/a.ts:11")
  assert.equal(at("docs/c.md", 3), "docs/b.md:1")
  assert.equal(nearestSpot([], "a", 1), null)
})
