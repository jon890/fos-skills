// lib/setup/shared-fragments.ts 와 orch fragments sync(fragments/sync.ts)를 같은 프로세스에서 본다. git 은 메모리 가짜다(사용자 결정 2026-12-14).
// doctor 의 FRAGMENT 줄은 doctor 가 부르는 fragmentDoctorLines 로 보고, 진입점이 두 명령을 어느 스크립트로 넘기는지는 throughEntry 로 본다.
import assert from "node:assert/strict"
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { main as orch } from "../../../bin/orch.ts"
import { throughEntry } from "../../../tests/helpers/entry-start.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { main as sync } from "../../fragments/sync.ts"
import { withRun, type RunOptions } from "../proc.ts"
import { fragmentDoctorLines, inspectFragments, updatedText } from "./shared-fragments.ts"

const review = readFileSync(new URL("../../../fragments/code-review.md", import.meta.url), "utf8")
const begin = (name: string) => `<!-- orch-fragment: ${name} begin -->`
const end = (name: string) => `<!-- orch-fragment: ${name} end -->`
const block = (name: string, body: string) => `${begin(name)}\n${body}${end(name)}\n`

let mem = new MemoryGit()

const gitRunner = (argv: string[], opts: RunOptions = {}) => {
  if (argv[0] !== "git") throw new Error(`git 밖의 명령을 불렀다: ${argv.join(" ")}`)
  return mem.run(argv.slice(1), { cwd: opts.cwd })
}

// orch fragments sync 를 같은 프로세스에서 부른다
function run(repo: string, args: string[] = []) {
  return inProcess(() => sync(["--repo", repo, ...args]), { runner: (argv, opts) => gitRunner(argv, opts) })
}

const doctorLines = (dir: string) => withRun(gitRunner, () => fragmentDoctorLines(dir))

test("여러 조각을 비교하고 코드 예시와 표지 밖 바이트를 보존한다", (t) => {
  const root = tempDir("fragments-", t)
  const file = join(root, "AGENTS.md")
  const local = "### 특히 볼 것\r\n저장소 규칙  \r\n"
  const fenced = `\uFEFF\`\`\`\`md\n\`\`\`\n${block("example", "")}\`\`\`\`\n`
  const nested = `- 예시\n    \`\`\`md\n    ${begin("example")}\n    ${end("example")}\n    \`\`\`\n`
  const list = `- \`\`\`md\n  ${begin("example")}\n  ${end("example")}\n  \`\`\`\n`
  const example = fenced + nested + list
  const before = example + block("alpha", "옛 내용\n").replaceAll("\n", "\r\n") + local + block("beta", "") + "끝"
  writeFileSync(file, before)
  writeFileSync(join(root, "alpha.md"), "새 문단\n\n- 목록\n")
  writeFileSync(join(root, "beta.md"), "마지막 줄바꿈 없는 원본")

  const { text, edits } = inspectFragments(file, root)
  assert.equal(text, before)
  assert.deepEqual(
    edits.map((edit) => edit.name),
    ["alpha", "beta"],
  )
  assert.equal(updatedText(before, edits), example + block("alpha", "새 문단\n\n- 목록\n").replaceAll("\n", "\r\n") + local + block("beta", "마지막 줄바꿈 없는 원본\n") + "끝")
  assert.equal(readFileSync(file, "utf8"), before)
})

test("워크트리에서만 미리보고 적용하며 doctor 는 같은 워크트리의 상태를 읽는다", async (t) => {
  const root = tempDir("fragments-", t)
  const repo = join(root, "main")
  const worktree = join(root, "review checkout")
  mem = new MemoryGit()
  mem.run(["init", "-q", "-b", "main", repo])
  const original = `## Code Review Rules\n\n${block("code-review", "옛 규칙\n")}\n### 특히 볼 것\n\n저장소 규칙\n`
  writeFileSync(join(repo, "AGENTS.md"), original)
  mem.run(["-C", repo, "add", "AGENTS.md"])
  mem.run(["-C", repo, "commit", "-q", "-m", "fixture"])
  assert.equal(mem.run(["-C", repo, "worktree", "add", "-q", "-b", "review", worktree]).code, 0)
  const file = join(worktree, "AGENTS.md")
  chmodSync(file, 0o640)
  const cwd = join(worktree, "docs")
  mkdirSync(cwd)

  const preview = await run(cwd)
  assert.equal(preview.code, 0, preview.stderr)
  assert.match(preview.stdout, /FRAGMENT-PREVIEW code-review .*AGENTS\.md:3\. 다음: [^\n]*\n-옛 규칙\n\+/)
  assert.equal(readFileSync(file, "utf8"), original)
  const stale = doctorLines(cwd)
  assert.equal(stale[0], `FRAGMENT-STALE code-review ${file}:3`)
  assert.match(stale[1], /fragments sync --repo/)
  assert.equal(readFileSync(file, "utf8"), original)

  const applied = await run(cwd, ["--apply"])
  assert.equal(applied.code, 0, applied.stderr)
  assert.match(applied.stdout, /FRAGMENT-APPLIED code-review/)
  assert.equal(readFileSync(file, "utf8"), original.replace("옛 규칙\n", review))
  assert.equal(statSync(file).mode & 0o777, 0o640)
  const inode = statSync(file).ino
  assert.match((await run(cwd, ["--apply"])).stdout, /FRAGMENT-OK code-review/)
  assert.equal(statSync(file).ino, inode)
  assert.deepEqual(doctorLines(cwd), [`FRAGMENT-OK code-review ${file}:3`])
  assert.equal(statSync(file).ino, inode)
  assert.equal(readFileSync(join(repo, "AGENTS.md"), "utf8"), original)
  assert.deepEqual(doctorLines(root), [], "저장소 밖이면 doctor 줄이 없다")
})

test("미등록 문서는 그대로 두고 잘못된 조각이 있으면 적용을 전부 중단한다", async (t) => {
  const root = tempDir("fragments-", t)
  mem = new MemoryGit()
  mem.run(["init", "-q", root])
  const file = join(root, "AGENTS.md")
  const apply = () => run(root, ["--apply"])
  assert.match((await apply()).stdout, /FRAGMENT-SKIP/)

  const valid = block("code-review", "")
  for (const invalid of [
    `${begin("open")}\n`,
    `${end("orphan")}\n`,
    block("missing-source", ""),
    valid,
    `${begin("outer")}\n${block("inner", "")}${end("outer")}\n`,
    "<!-- orch-fragment: ../outside begin -->\n",
  ]) {
    writeFileSync(file, valid + invalid)
    const failed = await apply()
    assert.equal(failed.code, 2)
    assert.match(failed.stderr, /FRAGMENT-INVALID/)
    assert.equal(readFileSync(file, "utf8"), valid + invalid)
  }
  const invalidUtf8 = Buffer.concat([Buffer.from(valid), Buffer.from([0xff])])
  writeFileSync(file, invalidUtf8)
  assert.equal((await apply()).code, 2)
  assert.deepEqual(readFileSync(file), invalidUtf8)
})

test("표지가 없는 AGENTS.md 링크는 조각 오류로 보지 않고, 표지가 있으면 링크 너머로 반영하지 않는다", async (t) => {
  const root = tempDir("fragments-", t)
  const repo = join(root, "repo")
  mem = new MemoryGit()
  mem.run(["init", "-q", repo])
  const claude = join(repo, "CLAUDE.md")
  const agents = join(repo, "AGENTS.md")
  const original = "# 지침\n\n저장소 규칙\n"
  writeFileSync(claude, original)
  symlinkSync("CLAUDE.md", agents)
  const skipped = await run(repo)
  assert.equal(skipped.code, 0, skipped.stderr)
  assert.match(skipped.stdout, /FRAGMENT-SKIP/)
  assert.deepEqual(doctorLines(repo), [])
  assert.equal(readFileSync(claude, "utf8"), original)
  assert.ok(lstatSync(agents).isSymbolicLink())

  const marked = block("code-review", "")
  writeFileSync(claude, marked)
  const failed = await run(repo, ["--apply"])
  assert.equal(failed.code, 2)
  assert.match(failed.stderr, /FRAGMENT-INVALID.*일반 파일/)
  assert.equal(readFileSync(claude, "utf8"), marked)
  assert.ok(lstatSync(agents).isSymbolicLink())
  assert.match(doctorLines(repo)[0] ?? "", /FRAGMENT-INVALID.*일반 파일/)
})

test("심볼릭 링크를 통해 다른 파일을 반영하지 않는다", async (t) => {
  const root = tempDir("fragments-", t)
  const repo = join(root, "repo")
  mem = new MemoryGit()
  mem.run(["init", "-q", repo])
  const file = join(repo, "AGENTS.md")
  const outside = join(root, "outside.md")
  const original = block("code-review", "")
  writeFileSync(outside, original)
  symlinkSync(outside, file)
  const failed = await run(repo, ["--apply"])
  assert.equal(failed.code, 2)
  assert.match(failed.stderr, /FRAGMENT-INVALID.*일반 파일/)
  assert.equal(readFileSync(outside, "utf8"), original)
  assert.ok(lstatSync(file).isSymbolicLink())
})

test("루프가 갱신 PR 을 여는 저장소의 doctor 는 루프가 바꿀 사본과 바꾸지 않을 사본을 나눠 알린다", (t) => {
  const repo = join(tempDir("fragments-", t), "repo")
  mem = new MemoryGit()
  mem.run(["init", "-q", repo])
  const lines = (body: string, auto: boolean) => {
    writeFileSync(join(repo, "AGENTS.md"), block("code-review", body))
    return withRun(gitRunner, () => fragmentDoctorLines(repo, auto))
  }
  assert.match(lines("", true)[1], /상주 루프가 갱신 PR 을 연다.*닫았으면.*fragments sync --repo/)
  assert.match(lines("직접 고친 규칙\n", true)[1], /fragments sync --repo .*루프가 바꾸지 않는다/)
  assert.doesNotMatch(lines("", false)[1], /루프/)
  assert.match(lines(review, true)[0], /^FRAGMENT-OK /)
  chmodSync(join(repo, "AGENTS.md"), 0o755)
  assert.match(lines("", true)[1], /실행 권한이 있는 파일이라 루프가 바꾸지 않는다/)
})

test("추적하는 다른 Markdown 의 표지도 sync 와 doctor 가 찾고, 코드 블록 안의 예시 문서는 고치지 않는다", async (t) => {
  const root = tempDir("fragments-", t)
  const repo = join(root, "repo")
  mem = new MemoryGit()
  mem.run(["init", "-q", repo])
  mkdirSync(join(repo, "docs"))
  const file = join(repo, "docs", "code-review.md")
  const example = join(repo, "docs", "spec.md")
  const untracked = join(repo, "docs", "scratch.md")
  const original = `# 코드 리뷰\n\n${block("code-review", "옛 규칙\n")}`
  const examples = `# 설계\n\n\`\`\`md\n${block("code-review", "")}\`\`\`\n\n    ${begin("code-review")}\n`
  writeFileSync(file, original)
  writeFileSync(example, examples)
  writeFileSync(untracked, original)
  mem.run(["-C", repo, "add", "docs/code-review.md", "docs/spec.md"])

  assert.equal(doctorLines(repo)[0], `FRAGMENT-STALE code-review ${realpathSync(file)}:3`)
  const applied = await run(repo, ["--apply"])
  assert.equal(applied.code, 0, applied.stderr)
  assert.match(applied.stdout, /FRAGMENT-APPLIED code-review .*code-review\.md:3/)
  assert.doesNotMatch(applied.stdout, /spec\.md/)
  assert.equal(readFileSync(file, "utf8"), original.replace("옛 규칙\n", review))
  assert.equal(readFileSync(example, "utf8"), examples)
  assert.equal(readFileSync(untracked, "utf8"), original)
})

test("코드 리뷰 조각을 맞추면 옛 글이 새 글로 바뀌고, 저장소가 가진 절은 그대로이며 다시 맞춰도 바뀌지 않는다", async (t) => {
  const root = tempDir("fragments-", t)
  mem = new MemoryGit()
  mem.run(["init", "-q", root])
  mkdirSync(join(root, "docs"))
  const file = join(root, "docs", "code-review.md")
  const document = (body: string) => `# 코드 리뷰 기준\n\n## 등급\n\n${block("code-review", body)}\n## 특히 볼 것\n\n- 저장소가 볼 것\n\n## 지적하지 않는 것\n\n- 저장소가 뺀 것\n`
  const old = "변경 사항을 검토하고 Codex 배지 P0~P3 에 해당하는 지적을 모두 보고한다.\n\n| 등급 | 뜻 |\n| --- | --- |\n| P3 | 개선 제안 |\n"
  writeFileSync(file, document(old))
  mem.run(["-C", root, "add", "docs/code-review.md"])

  assert.match((await run(root, ["--apply"])).stdout, /FRAGMENT-APPLIED code-review/)
  assert.equal(readFileSync(file, "utf8"), document(review))
  assert.match((await run(root, ["--apply"])).stdout, /FRAGMENT-OK code-review/)
  assert.equal(readFileSync(file, "utf8"), document(review))
})

test("코드 리뷰 조각의 제목은 ### 부터 써서 AGENTS.md 의 Code Review Rules 절을 끊지 않는다", () => {
  assert.doesNotMatch(review, /^#{1,2} /m)
})

test("다른 Markdown 의 표지가 깨졌으면 그 파일을 알리고 어느 파일도 고치지 않는다", async (t) => {
  const root = tempDir("fragments-", t)
  mem = new MemoryGit()
  mem.run(["init", "-q", root])
  const agents = join(root, "AGENTS.md")
  const other = join(root, "guide.md")
  const stale = block("code-review", "옛 규칙\n")
  writeFileSync(agents, stale)
  writeFileSync(other, `${begin("open")}\n`)
  mem.run(["-C", root, "add", "AGENTS.md", "guide.md"])
  const failed = await run(root, ["--apply"])
  assert.equal(failed.code, 2)
  assert.match(failed.stderr, /FRAGMENT-INVALID .*guide\.md /)
  assert.equal(readFileSync(agents, "utf8"), stale)
})

test("진입점은 orch fragments sync 와 doctor 를 fragments/sync.ts 와 doctor/orch-doctor.ts 로 넘긴다", async (t) => {
  const root = tempDir("fragments-", t)
  const synced = await throughEntry((start) => orch(["fragments", "sync", "--repo", root, "--apply"], start), root)
  assert.equal(synced.code, 0, synced.stderr)
  const doctor = await throughEntry((start) => orch(["doctor", "--skip-version", "--skip-questions"], start), root)
  assert.equal(doctor.code, 0, doctor.stderr)
  assert.deepEqual(
    [...synced.started, ...doctor.started].map((s) => [s.script, s.args]),
    [
      ["fragments/sync.ts", ["--repo", realpathSync(root), "--apply"]],
      ["doctor/orch-doctor.ts", ["--skip-version", "--skip-questions"]],
    ],
  )
})
