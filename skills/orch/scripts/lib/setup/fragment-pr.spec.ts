import { withProtectedWrites } from "../pr/guarded-port.ts"
// 공통 지침 조각의 갱신 PR(lib/setup/fragment-pr.ts)을 본다(shared-fragments 스펙 REQ4).
// git 은 tests/helpers/public-git.ts 의 가짜, GitHub 은 메모리 모델이다. 프로세스를 띄우지 않고 실제 GitHub 에 쓰지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test as nodeTest, type TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { PublicGit, type Tree } from "../../../tests/helpers/public-git.ts"
import { withGitHub } from "../github/port.ts"
import { withRun } from "../proc.ts"
import { FRAGMENT_BRANCH, syncFragmentPr } from "./fragment-pr.ts"
import { fragmentDigest } from "./shared-fragments.ts"

const V1 = "첫 규칙\n"
const V2 = "둘째 규칙\n\n- 목록\n"
const V3 = "셋째 규칙\n"
const block = (name: string, body: string) => `<!-- orch-fragment: ${name} begin -->\n${body}<!-- orch-fragment: ${name} end -->\n`
const doc = (body: string, name = "rules") => `\uFEFF# 지침  \r\n\n저장소 머리말\t\n${block(name, body)}\n## 특히 볼 것\n저장소 규칙, 끝 줄바꿈 없음`

class World {
  git = new PublicGit()
  gh = new MemoryGitHub({ repo: { url: "https://github.com/me/app" } })
  repo: string
  root: string
  constructor(t: TestContext) {
    this.root = tempDir("fragment-pr-", t)
    this.repo = join(this.root, "app")
    mkdirSync(join(this.repo, ".git"), { recursive: true })
  }
  // 설치본 하나. versions 의 마지막이 지금 원본이다
  bundle(label: string, versions: Record<string, string[]>): string {
    const dir = join(this.root, label)
    mkdirSync(dir, { recursive: true })
    for (const [name, texts] of Object.entries(versions)) writeFileSync(join(dir, `${name}.md`), texts.at(-1)!)
    writeFileSync(join(dir, "history.json"), JSON.stringify(Object.fromEntries(Object.entries(versions).map(([name, texts]) => [name, texts.map(fragmentDigest)]))))
    return dir
  }
  base(files: Record<string, string | { mode: string; text: string }>): string {
    const tree: Tree = Object.fromEntries(Object.entries(files).map(([path, file]) => [path, typeof file === "string" ? this.git.doc(file) : file]))
    const before = this.git.remote.main
    this.git.remote.main = this.git.commit(tree, before ? [before] : [], `base ${this.git.commits.size}`)
    return this.git.remote.main
  }
  // 갱신 브랜치에 커밋을 하나 더한다
  commitOnBranch(change: (tree: Tree) => void, message: string): void {
    const head = this.git.remote[FRAGMENT_BRANCH]
    const tree = { ...this.git.commits.get(head)!.tree }
    change(tree)
    this.git.remote[FRAGMENT_BRANCH] = this.git.commit(tree, [head], message)
  }
  text(path: string, branch = FRAGMENT_BRANCH): string {
    return this.git.commits.get(this.git.remote[branch])!.tree[path].text
  }
  sync(sources: string) {
    return withRun(this.git.runner, () => withGitHub(this.gh, () => syncFragmentPr(this.repo, "main", sources)))
  }
  prs(state = "OPEN") {
    return Object.entries(this.gh.state.prs).filter(([, pr]) => pr.state === state)
  }
  // 아무것도 쓰지 않았다
  untouched(): void {
    assert.equal(this.git.pushes.length, 0, "push 하지 않아야 한다")
    assert.equal(Object.keys(this.gh.state.prs).filter((n) => this.gh.state.prs[n].state === "OPEN").length, 0, "PR 을 열지 않아야 한다")
  }
}

// 원격이 갱신 브랜치의 push 를 거절한다. 문구는 실제 git 처럼 커밋 SHA 를 담고, 커밋은 만든 시각이 달라지듯 부를 때마다 다르다
function rejectPush(w: World, reason: () => string): void {
  const runner = w.git.runner
  let made = 0
  w.git.runner = (argv, opts) => {
    if (argv.includes("commit-tree")) return runner([...argv.slice(0, -1), `${argv.at(-1)}\n시각 ${++made}`], opts)
    if (!argv.includes("push")) return runner(argv, opts)
    const commit = argv.at(-1)!.split(":")[0]
    const stderr = [
      `remote: Resolving deltas:   0% (0/${made})        \rremote: Resolving deltas: 100% (${made}/${made}), completed with 1 local object.        `,
      `remote: error: GH013: Repository rule violations found for refs/heads/${FRAGMENT_BRANCH}.        `,
      `remote: Review all repository rules at https://github.com/me/app/rules?ref=refs%2Fheads%2F${encodeURIComponent(FRAGMENT_BRANCH)}        `,
      "remote:         ",
      `remote: - ${reason()} Found 1 violation: ${commit.slice(0, 9)}        `,
      "To https://github.com/me/app",
      ` ! [remote rejected] ${commit} -> ${FRAGMENT_BRANCH} (push declined due to repository rule violations)`,
      "error: failed to push some refs to 'https://github.com/me/app'",
    ]
    return { code: 1, stdout: "", stderr: `${stderr.join("\n")}\n`, timedOut: false }
  }
}

const test = (name: string, body: (w: World) => void) => nodeTest(name, (t) => body(new World(t)))

test("사본이 낡았으면 표지 사이만 바꾼 PR 하나를 열고, 다음 틱에는 아무것도 하지 않는다", (w) => {
  const base = w.base({ "AGENTS.md": doc(V1), "docs/guide.md": "안내\n" })
  const sources = w.bundle("v2", { rules: [V1, V2] })
  const got = w.sync(sources)
  assert.deepEqual(got, { action: "opened", pr: 1, url: "https://github.com/me/app/pull/1", names: ["rules"], holds: [] })
  assert.equal(w.text("AGENTS.md"), doc(V2), "표지 밖의 BOM, 공백, 줄바꿈까지 그대로여야 한다")
  assert.equal(w.text("docs/guide.md"), "안내\n")
  assert.deepEqual(w.git.commits.get(w.git.remote[FRAGMENT_BRANCH])!.parents, [base])
  assert.equal(w.git.remote.main, base, "기준 브랜치에 쓰지 않는다")
  assert.equal(w.sync(sources).action, null)
  assert.equal(w.git.pushes.length, 1)
  assert.equal(w.prs().length, 1)
})

test("주 checkout 의 파일, 브랜치, 색인을 바꾸는 git 명령을 부르지 않는다", (w) => {
  w.base({ "AGENTS.md": doc(V1) })
  w.sync(w.bundle("v2", { rules: [V1, V2] }))
  const allowed = new Set(["rev-parse", "grep", "ls-tree", "cat-file", "hash-object", "ls-remote", "fetch", "read-tree", "update-index", "write-tree", "commit-tree", "push"])
  assert.deepEqual(
    w.git.calls.map((args) => args[0]).filter((name) => !allowed.has(name)),
    [],
  )
  assert.ok(w.git.calls.filter((args) => args[0] === "fetch").every((args) => args.includes("--no-write-fetch-head")))
})

test("줄바꿈이 CRLF 인 사본은 CRLF 로 맞춘다", (w) => {
  const crlf = (text: string) => text.replaceAll("\n", "\r\n")
  w.base({ "AGENTS.md": crlf(block("rules", V1)) })
  assert.equal(w.sync(w.bundle("v2", { rules: [V1, V2] })).action, "opened")
  assert.equal(w.text("AGENTS.md"), crlf(block("rules", V2)))
})

test("사본이 맞으면 GitHub 도 원격도 부르지 않는다", (w) => {
  w.base({ "AGENTS.md": doc(V2) })
  assert.deepEqual(w.sync(w.bundle("v2", { rules: [V1, V2] })), { action: null, pr: null, url: "", names: [], holds: [] })
  assert.equal(w.gh.calls.length, 0)
  assert.ok(!w.git.calls.some((args) => ["ls-remote", "fetch", "push"].includes(args[0])))
})

test("이름을 코드에 적지 않은 조각과 AGENTS.md 가 아닌 문서도 한 PR 에서 맞추고, 표지만 있는 빈 사본은 채운다", (w) => {
  w.base({ "AGENTS.md": doc(V1), "docs/other.md": block("brand-new", "") })
  const got = w.sync(w.bundle("v2", { rules: [V1, V2], "brand-new": ["새 조각\n"] }))
  assert.deepEqual(got.names, ["brand-new", "rules"])
  assert.equal(w.text("AGENTS.md"), doc(V2))
  assert.equal(w.text("docs/other.md"), block("brand-new", "새 조각\n"))
  assert.equal(w.prs().length, 1)
})

test("받아 둔 기준 브랜치가 낡았어도 원격이 이미 맞으면 PR 을 열지 않는다", (w) => {
  const old = w.base({ "AGENTS.md": doc(V1) })
  w.base({ "AGENTS.md": doc(V2) })
  w.git.tracking.main = old
  assert.equal(w.sync(w.bundle("v2", { rules: [V1, V2] })).action, null)
  w.untouched()
})

test("사용자가 닫은 PR 은 다시 열지 않고, 원본이 다시 바뀌면 새 PR 을 연다", (w) => {
  w.base({ "AGENTS.md": doc(V1) })
  const v2 = w.bundle("v2", { rules: [V1, V2] })
  w.sync(v2)
  w.gh.state.prs["1"].state = "CLOSED"
  assert.deepEqual(w.sync(v2), { action: null, pr: null, url: "", names: [], holds: [] })
  assert.equal(w.git.pushes.length, 1)
  assert.equal(w.prs().length, 0)
  // 닫을 때 브랜치를 지웠어도 같다
  const head = w.git.remote[FRAGMENT_BRANCH]
  delete w.git.remote[FRAGMENT_BRANCH]
  assert.equal(w.sync(v2).action, null)
  w.git.remote[FRAGMENT_BRANCH] = head

  const got = w.sync(w.bundle("v3", { rules: [V1, V2, V3] }))
  assert.equal(got.action, "opened")
  assert.equal(got.pr, 2)
  assert.equal(w.text("AGENTS.md"), doc(V3))
})

test("닫은 PR 의 표시를 읽을 수 없으면 열지 않고 이유를 알린다", (w) => {
  w.base({ "AGENTS.md": doc(V1) })
  w.gh.state.prs["4"] = { state: "CLOSED", headRefName: FRAGMENT_BRANCH, baseRefName: "main", title: "t", body: "지운 본문", url: "" }
  assert.match(w.sync(w.bundle("v2", { rules: [V1, V2] })).holds.join(), /#4 의 본문에서 표시를 읽지 못했다/)
  w.untouched()
})

test("열린 갱신 PR 이 있는데 원본이 또 바뀌면 강제 push 없이 같은 PR 을 갱신하고 사람이 더한 본문은 둔다", (w) => {
  const base = w.base({ "AGENTS.md": doc(V1) })
  w.sync(w.bundle("v2", { rules: [V1, V2] }))
  const first = w.git.remote[FRAGMENT_BRANCH]
  w.gh.state.prs["1"].body = `${String(w.gh.state.prs["1"].body)}\n리뷰 기록\n`
  const v3 = w.bundle("v3", { rules: [V1, V2, V3] })
  const got = w.sync(v3)
  assert.deepEqual([got.action, got.pr, got.holds], ["updated", 1, []])
  assert.equal(w.text("AGENTS.md"), doc(V3))
  assert.deepEqual(w.git.commits.get(w.git.remote[FRAGMENT_BRANCH])!.parents, [first, base])
  assert.ok(w.git.calls.every((args) => args[0] !== "push" || !args.some((arg) => arg.startsWith("--force") || arg.startsWith("+"))))
  const body = String(w.gh.state.prs["1"].body)
  assert.match(body, /리뷰 기록/)
  assert.ok(body.includes(fragmentDigest(V3)) && !body.includes(fragmentDigest(V2)))
  assert.equal(w.sync(v3).action, null)
  assert.equal(w.prs().length, 1)
})

test("갱신 브랜치에 다른 사람의 커밋이 있으면 건드리지 않고 알린다", (w) => {
  w.base({ "AGENTS.md": doc(V1) })
  const v2 = w.bundle("v2", { rules: [V1, V2] })
  w.sync(v2)
  w.commitOnBranch((tree) => (tree["AGENTS.md"] = w.git.doc(`${doc(V2)}\n사람이 더한 줄`)), "docs: 사람이 고침")
  const head = w.git.remote[FRAGMENT_BRANCH]
  // 원하는 내용이 이미 있으면 알릴 일도 없다
  assert.deepEqual(w.sync(v2).holds, [])
  const got = w.sync(w.bundle("v3", { rules: [V1, V2, V3] }))
  assert.equal(got.action, null)
  assert.match(got.holds.join(), /다른 커밋 [0-9a-f]{7} 이 있다/)
  assert.equal(w.git.remote[FRAGMENT_BRANCH], head)
})

test("커밋 메시지의 표시를 물려받은 커밋이라도 표지 밖이나 다른 파일을 바꿨으면 건드리지 않는다", (w) => {
  const cases: [(tree: Tree) => void, RegExp][] = [
    [(tree) => (tree["AGENTS.md"] = w.git.doc(`${doc(V2)}\n더한 줄`)), /표지 밖의 변경/],
    [(tree) => (tree["src/a.ts"] = w.git.doc("코드\n")), /사본이 아닌 변경/],
    [(tree) => (tree["AGENTS.md"] = w.git.doc(doc("사람이 고친 규칙\n"))), /직접 고친 사본/],
  ]
  w.base({ "AGENTS.md": doc(V1) })
  w.sync(w.bundle("v2", { rules: [V1, V2] }))
  const clean = w.git.remote[FRAGMENT_BRANCH]
  const v3 = w.bundle("v3", { rules: [V1, V2, V3] })
  for (const [change, reason] of cases) {
    w.git.remote[FRAGMENT_BRANCH] = clean
    w.commitOnBranch(change, "고침\n\nOrch-Fragments: rules=x")
    const got = w.sync(v3)
    assert.equal(got.action, null)
    assert.match(got.holds.join(), reason)
  }
  assert.equal(w.git.pushes.length, 1)
})

test("최신화가 기준 브랜치를 합친 커밋은 다른 사람의 변경으로 보지 않는다", (w) => {
  w.base({ "AGENTS.md": doc(V1), "a.txt": "1\n" })
  w.sync(w.bundle("v2", { rules: [V1, V2] }))
  const base = w.base({ "AGENTS.md": doc(V1), "a.txt": "2\n" })
  const head = w.git.remote[FRAGMENT_BRANCH]
  w.git.remote[FRAGMENT_BRANCH] = w.git.commit({ "AGENTS.md": w.git.doc(doc(V2)), "a.txt": w.git.doc("2\n") }, [head, base], "Merge branch 'main'")
  assert.equal(w.sync(w.bundle("v3", { rules: [V1, V2, V3] })).action, "updated")
  assert.equal(w.text("AGENTS.md"), doc(V3))
  assert.equal(w.text("a.txt"), "2\n")
})

test("기준 브랜치와 충돌하면 새 기준에 맞춰 같은 PR 을 다시 만든다", (w) => {
  w.base({ "AGENTS.md": doc(V1) })
  const sources = w.bundle("v2", { rules: [V1, V2] })
  w.sync(sources)
  w.base({ "AGENTS.md": `${doc(V1)}\n기준에서 더한 줄` })
  assert.equal(w.sync(sources).action, "updated")
  assert.equal(w.text("AGENTS.md"), `${doc(V2)}\n기준에서 더한 줄`)
  assert.equal(w.sync(sources).action, null)
})

test("두 맥이 동시에 돌아 한쪽이 먼저 push 하면 진 쪽은 멈추고, PR 은 하나만 열린다", (w) => {
  const base = w.base({ "AGENTS.md": doc(V1) })
  const sources = w.bundle("v2", { rules: [V1, V2] })
  w.git.beforePush = () => {
    w.git.remote[FRAGMENT_BRANCH] = w.git.commit({ "AGENTS.md": w.git.doc(doc(V2)) }, [base], `다른 맥\n\nOrch-Fragments: rules=${fragmentDigest(V2)}`)
  }
  const lost = w.sync(sources)
  assert.equal(lost.action, null)
  assert.match(lost.holds.join(), /push 하지 못했다/)
  assert.equal(w.prs().length, 0)
  // 다른 맥이 PR 을 열기 전에 끊겼으면 브랜치를 그대로 쓰고 PR 만 연다
  assert.equal(w.sync(sources).action, "opened")
  assert.equal(w.git.pushes.length, 0)
  assert.equal(w.sync(sources).action, null)
  assert.equal(w.prs().length, 1)
})

test("PR 을 여는 사이 다른 맥이 먼저 열었으면 알리지 않고 끝낸다", (w) => {
  w.base({ "AGENTS.md": doc(V1) })
  w.gh.failNext("pulls.create", { kind: "exit", stderr: "a pull request for branch already exists" })
  w.gh.onCall("pulls.create", 1, (state) => {
    state.prs["9"] = { state: "OPEN", headRefName: FRAGMENT_BRANCH, baseRefName: "main", title: "t", body: "", url: "" }
  })
  assert.deepEqual(w.sync(w.bundle("v2", { rules: [V1, V2] })), { action: null, pr: null, url: "", names: [], holds: [] })
  assert.equal(w.prs().length, 1)
})

test("push 응답을 잃었어도 원격에 반영됐으면 PR 을 연다", (w) => {
  w.base({ "AGENTS.md": doc(V1) })
  w.git.lostPush = true
  assert.equal(w.sync(w.bundle("v2", { rules: [V1, V2] })).action, "opened")
})

test("설치본이 저장소의 사본보다 옛 버전이면 새 사본을 되돌리지 않는다", (w) => {
  w.base({ "AGENTS.md": doc(V3) })
  const got = w.sync(w.bundle("v2", { rules: [V1, V2] }))
  assert.equal(got.action, null)
  assert.match(got.holds.join(), /설치본이 옛 버전/)
  w.untouched()
})

test("새 설치본이 올린 PR 이 열려 있거나 닫혔으면 옛 설치본은 중간 버전으로 바꾸지 않는다", (w) => {
  w.base({ "AGENTS.md": doc(V1) })
  w.sync(w.bundle("v3", { rules: [V1, V2, V3] }))
  const old = w.bundle("v2", { rules: [V1, V2] })
  for (const state of ["OPEN", "CLOSED"]) {
    w.gh.state.prs["1"].state = state
    assert.deepEqual(w.sync(old), { action: null, pr: null, url: "", names: [], holds: [] }, state)
  }
  assert.equal(w.text("AGENTS.md"), doc(V3))
  assert.equal(w.git.pushes.length, 1)
})

test("직접 고친 사본은 두고 알리며, 같은 저장소의 다른 낡은 사본만 맞춘다", (w) => {
  w.base({ "AGENTS.md": doc("우리가 고친 규칙\n"), "docs/b.md": block("rules", V1) })
  const got = w.sync(w.bundle("v2", { rules: [V1, V2] }))
  assert.equal(got.action, "opened")
  assert.match(got.holds.join(), /AGENTS\.md 의 rules 사본이 .*직접 고쳤거나/)
  assert.equal(w.text("AGENTS.md"), doc("우리가 고친 규칙\n"))
  assert.equal(w.text("docs/b.md"), block("rules", V2))
})

test("같은 파일에 직접 고친 다른 조각이 있어도 연 PR 을 이어서 갱신하고, PR 을 열지 못했으면 다음 틱에 연다", (w) => {
  const both = (body: string) => block("rules", body) + block("other", "우리가 고친 조각\n")
  w.base({ "AGENTS.md": both(V1) })
  const v2 = w.bundle("v2", { rules: [V1, V2], other: ["다른 조각\n"] })
  w.gh.failNext("pulls.create", { kind: "exit", stderr: "HTTP 502" })
  assert.match(w.sync(v2).holds.join(), /갱신 PR 을 열지 못했다/)
  assert.equal(w.sync(v2).action, "opened")
  assert.equal(w.sync(w.bundle("v3", { rules: [V1, V2, V3], other: ["다른 조각\n"] })).action, "updated")
  assert.equal(w.text("AGENTS.md"), both(V3))
})

test("push 뒤 본문 수정만 실패했으면 다음 틱이 본문을 맞추고 갱신했다고 알린다", (w) => {
  w.base({ "AGENTS.md": doc(V1) })
  w.sync(w.bundle("v2", { rules: [V1, V2] }))
  const v3 = w.bundle("v3", { rules: [V1, V2, V3] })
  w.gh.failNext("pulls.edit", { kind: "exit", stderr: "HTTP 502" })
  assert.match(w.sync(v3).holds.join(), /본문을 고치지 못했다/)
  assert.equal(w.sync(v3).action, "updated")
  assert.equal(w.git.pushes.length, 2)
  assert.equal(w.sync(v3).action, null)
})

test("표지가 깨졌거나 원본이 없거나 파일을 안전하게 고칠 수 없으면 열지 않고 이유를 알린다", (w) => {
  const sources = w.bundle("v2", { rules: [V1, V2] })
  const stale = block("rules", V1)
  const cases: [Parameters<World["base"]>[0], RegExp][] = [
    [{ "AGENTS.md": stale, "docs/b.md": "<!-- orch-fragment: rules begin -->\n" }, /docs\/b\.md /],
    [{ "AGENTS.md": stale + block("unknown", "") }, /unknown 원본을 읽을 수 없다/],
    [{ "AGENTS.md": { mode: "100755", text: stale } }, /실행 권한/],
    [{ "AGENTS.md": { mode: "120000", text: "CLAUDE.md" }, "CLAUDE.md": stale }, /일반 파일이어야 한다/],
  ]
  for (const [files, reason] of cases) {
    w.base(files)
    const got = w.sync(sources)
    assert.equal(got.action, null)
    assert.match(got.holds.join(), reason)
  }
  w.untouched()
})

test("UTF-8 이 아닌 파일은 표지 밖 바이트가 바뀔 수 있어 고치지 않는다", (w) => {
  w.base({ "AGENTS.md": doc(V1) })
  const runner = w.git.runner
  // 깨진 바이트를 글로 읽으면 객체 id 가 달라진다
  w.git.runner = (argv, opts) => (argv.includes("hash-object") && !argv.includes("-w") ? { code: 0, stdout: `${"0".repeat(40)}\n`, stderr: "", timedOut: false } : runner(argv, opts))
  assert.match(w.sync(w.bundle("v2", { rules: [V1, V2] })).holds.join(), /UTF-8 이 아니다/)
  w.untouched()
})

test("GitHub 조회나 원격 읽기가 실패하면 PR 을 열지 않고 이유를 알린다", (w) => {
  w.base({ "AGENTS.md": doc(V1) })
  const sources = w.bundle("v2", { rules: [V1, V2] })
  w.gh.failNext("pulls.list", { kind: "exit", stderr: "HTTP 502" })
  assert.match(w.sync(sources).holds.join(), /갱신 PR 을 조회하지 못했다.*502/)
  w.gh.failNext("repos.info", { kind: "exit", stderr: "HTTP 500" })
  assert.match(w.sync(sources).holds.join(), /저장소 주소를 읽지 못했다/)
  for (const command of ["ls-remote", "fetch", "push"]) {
    w.git.fail.add(command)
    assert.equal(w.sync(sources).holds.length, 1, command)
    w.git.fail.delete(command)
  }
  w.untouched()
  assert.equal(w.sync(sources).action, "opened", "다음 틱에 풀리면 연다")
})

const FORBIDDEN = "GraphQL: Resource not accessible by personal access token"

test("PR 을 열거나 본문을 고치지 못하면 GitHub 이 답한 이유를 알리고 PR 본문은 싣지 않는다", (w) => {
  w.base({ "AGENTS.md": doc(V1) })
  const v2 = w.bundle("v2", { rules: [V1, V2] })
  // gh pr create 는 주 checkout 에 커밋하지 않은 파일이 있으면 그 수를 답 앞에 쓴다. 수가 바뀌어도 같은 이유다
  const holds = [1, 2].map((n) => {
    w.gh.failNext("pulls.create", { kind: "exit", stderr: `Warning: ${n} uncommitted change${n > 1 ? "s" : ""}\npull request create failed: ${FORBIDDEN} (createPullRequest)\n` })
    return w.sync(v2).holds
  })
  assert.deepEqual(holds[0], [`갱신 PR 을 열지 못했다: gh pr create 가 종료 코드 1 로 끝났다: pull request create failed: ${FORBIDDEN} (createPullRequest)`])
  assert.deepEqual(holds[1], holds[0])
  w.sync(v2)
  w.gh.failNext("pulls.edit", { kind: "exit", stderr: `${FORBIDDEN} (updatePullRequest)\n` })
  assert.deepEqual(w.sync(w.bundle("v3", { rules: [V1, V2, V3] })).holds, [`갱신 PR #1 의 본문을 고치지 못했다: gh pr edit 가 종료 코드 1 로 끝났다: ${FORBIDDEN} (updatePullRequest)`])
})

test("PR 목록과 저장소 주소를 읽지 못해도 GitHub 이 답한 이유를 알린다", (w) => {
  w.base({ "AGENTS.md": doc(V1) })
  const sources = w.bundle("v2", { rules: [V1, V2] })
  w.gh.failNext("pulls.list", { kind: "exit", stderr: `${FORBIDDEN}\n` })
  assert.deepEqual(w.sync(sources).holds, [`갱신 PR 을 조회하지 못했다: gh pr list 가 종료 코드 1 로 끝났다: ${FORBIDDEN}`])
  w.gh.failNext("repos.info", { kind: "exit", stderr: `${FORBIDDEN}\n` })
  assert.deepEqual(w.sync(sources).holds, [`저장소 주소를 읽지 못했다: gh repo view 가 종료 코드 1 로 끝났다: ${FORBIDDEN}`])
})

test("답이 비어 있으면 실패한 명령과 종료 코드를 알린다", (w) => {
  w.base({ "AGENTS.md": doc(V1) })
  const sources = w.bundle("v2", { rules: [V1, V2] })
  const runner = w.git.runner
  w.git.runner = (argv, opts) => (argv.includes("push") ? { code: 124, stdout: "", stderr: "", timedOut: true } : runner(argv, opts))
  assert.deepEqual(w.sync(sources).holds, ["갱신 브랜치를 push 하지 못했다: 종료 코드 124"])
  w.git.runner = runner
  w.gh.failNext("pulls.create", { kind: "timeout" })
  assert.deepEqual(w.sync(sources).holds, ["갱신 PR 을 열지 못했다: gh pr create 가 종료 코드 124 로 끝났다"])
})

test("원격이 push 를 이어서 거절하면 커밋이 달라도 같은 이유를 내고, 거절 이유가 바뀌면 다른 이유를 낸다", (w) => {
  w.base({ "AGENTS.md": doc(V1) })
  const sources = w.bundle("v2", { rules: [V1, V2] })
  let rule = "Commits must have verified signatures."
  rejectPush(w, () => rule)
  const holds = [1, 2, 3].map(() => w.sync(sources).holds)
  assert.equal(holds[0].length, 1)
  assert.match(holds[0][0], /^갱신 브랜치를 push 하지 못했다: .*GH013.*Commits must have verified signatures\..*push declined due to repository rule violations/)
  assert.deepEqual([holds[1], holds[2]], [holds[0], holds[0]])
  rule = "Cannot create ref due to creations being restricted."
  const changed = w.sync(sources).holds
  assert.match(changed.join(), /Cannot create ref due to creations being restricted\./)
  assert.notDeepEqual(changed, holds[0])
  w.untouched()
})

nodeTest("배포하는 조각의 지금 원본은 버전 목록의 마지막에 있고, 앞 버전과 같은 내용으로 되돌리지 않았다", () => {
  const dir = new URL("../../../fragments/", import.meta.url)
  const history = JSON.parse(readFileSync(new URL("history.json", dir), "utf8")) as Record<string, string[]>
  const names = readdirSync(dir)
    .filter((file) => file.endsWith(".md"))
    .map((file) => file.slice(0, -3))
  assert.deepEqual(Object.keys(history).sort(), names.sort())
  for (const name of names) {
    const digest = fragmentDigest(readFileSync(new URL(`${name}.md`, dir), "utf8").replace(/\n?$/, "\n"))
    assert.equal(history[name].at(-1), digest, `${name}.md 를 고쳤으면 history.json 의 ${name} 끝에 ${digest} 를 더한다. 앞 지문은 지우지 않는다`)
    assert.equal(new Set(history[name]).size, history[name].length, `${name}.md 가 지난 버전과 같다. 옛 설치본이 새 사본을 되돌리므로 내용을 조금이라도 다르게 쓴다`)
  }
})

test("격리 실행기가 권한을 확인하지 못하면 사본 갱신 브랜치를 푸시하지 않는다", (w) => {
  w.base({ "AGENTS.md": doc(V1) })
  const sources = w.bundle("v2", { rules: [V1, V2] })
  const result = withRun(w.git.runner, () =>
    withGitHub(w.gh, () =>
      withProtectedWrites({ cwd: w.repo, repo: { host: "github.com", slug: "me/app" }, bind: () => null, observe: () => "unknown", report: () => {} }, () => syncFragmentPr(w.repo, "main", sources)),
    ),
  )
  assert.match(result.holds.join(" "), /권한/)
  w.untouched()
})
