// 클라우드로 보낼 글에서 저장소의 절대 경로를 바꾸고, 세션에 없는 경로를 찾는 규칙. 분명하지 않은 꼴은 바꾸지 않고, 있는 것으로 본다.
import assert from "node:assert/strict"
import { homedir } from "node:os"
import { afterEach, beforeEach } from "node:test"
import { cloudSpec, cloudWorld, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { localPath, outgoingText, repoRelative } from "./outgoing.ts"
import { commonTemplate } from "../spec/common-document.ts"
import { specMeta } from "../spec/spec-frontmatter.ts"

let world: CloudWorld
beforeEach(() => void (world = cloudWorld()))
afterEach(() => world.close())

const missing = (text: string) => world.run(() => localPath(text, world.repo))

test("분명히 저장소 안인 절대 경로만 상대 경로로 바꾸고, 바꾸지 않은 것은 세션에 없는 경로로 본다", () => {
  const { repo } = world
  const relative = (text: string) => world.run(() => repoRelative(text, repo))
  for (const [from, to] of [
    [`\`${repo}/src/a.ts\` 와 ${repo}/docs/b.md, ${repo}/.github 를 본다`, "`src/a.ts` 와 docs/b.md, .github 를 본다"],
    [`${repo}/src/a.ts를 고친다. \`cd ${repo}\``, "src/a.ts를 고친다. `cd ./`"],
    [`file://${repo}/docs/a.md`, "docs/a.md"],
    [`${repo}/src/../docs/a.md.`, "docs/a.md."],
    [`\`${repo}/\` 와 ${repo} 폴더`, "`./` 와 ./ 폴더"],
  ]) {
    assert.equal(relative(from), to)
    assert.equal(missing(to), null, to)
  }
  const rests = [
    "-notes/a.md",
    ".old/a.md",
    "/../other/a.md",
    "노트/a.md",
    " copy/a.md",
    " my copy 2/a.md",
    "@v2/a.md",
    "/..",
    "/src/../..",
    "/..에서",
    "/..**",
    "(1)/a.md",
    "(사본)/a.md",
    "에서 돌린다",
  ]
  for (const text of rests.map((rest) => repo + rest)) {
    assert.equal(relative(text), text)
    assert.ok(missing(text), text)
  }
  assert.equal(relative(`/other${repo}/a.md`), `/other${repo}/a.md`)
})

test("홈 폴더, 저장소 밖, 작업 폴더의 경로를 어떤 꼴로 적어도 찾는다", () => {
  const paths = ["~/.config/app.json", "~me/a.md", "/Users/me/data.json", "$HOME/a.md", "${HOME}/a.md", `${homedir()}/a.md`]
  const relative = [
    "./.orch/notes.md",
    ".orch/notes.md",
    "docs/../.orch/notes.md",
    "docs/.orch/a",
    ".ORCH/notes.md",
    "../other/a.md",
    "./../other/a.md",
    "docs/../../a.md",
    "..",
    "%2e%2e/a.md",
    ".%6frch/a.md",
    "/opt/docs/a.md",
    "$PWD/../other/a.md",
    "${ROOT}/../a",
    "/Volumes/Work/rules.yaml",
    "/private/tmp/a",
    "/data/plan.pdf",
  ]
  for (const path of [...paths, ...relative]) {
    for (const text of [
      `\`${path}\` 을 읽는다`,
      `"${path}"`,
      `(${path})`,
      `[문서](${path})`,
      `[문서](<${path}>)`,
      `|https://a.b/c|${path}|`,
      `https://a.b/c,${path}`,
      `참고:${path}`,
      `--file=${path}`,
      `**${path}**`,
      `- ${path}`,
      `["${path}"]`,
    ])
      assert.ok(missing(text), text)
  }
  for (const text of ["file:///Users/me/data.json", "file:///data/plan", "file://localhost/x", "cc -I/Users/me/include", "cc -I/Volumes/SDK/include", "참고/Volumes/Work/a"])
    assert.ok(missing(text), text)
  for (const text of [
    "경로(`/Users/`, `~/`)를 적지 않는다",
    "https://example.com/Users/me/../.orch/a.md",
    "main...HEAD 와 v1..v2",
    "기다린다...",
    "`GET /api/users/123` 을 부른다",
    "src/users/list.ts",
    "app/Users/page.tsx",
    "src/home/a.ts",
    "/users/1/orders",
    "docs/orchestration.md",
    "src/a..b.ts",
  ])
    assert.equal(missing(text), null, text)
})

const input = (extra: { common: string; body?: string }) => ({ body: "", id: "a", meta: specMeta(cloudSpec(world.repo, "a"))!, docs: null, title: "작업", base: "main", issue: null, ...extra })
const PROVIDERS = [undefined, { slug: "octo/app", start: "0".repeat(40) }]

test("고정 지시와 틀의 공통 규칙은 그대로 통과하고, 저장소 경로는 직접 표시한 작업에서도 바꾼다", () => {
  const { repo } = world
  for (const codex of PROVIDERS) {
    const plain = world.run(() => outgoingText(repo, { ...input({ common: commonTemplate() }), auto: true, codex }))
    assert.equal(missing(plain), null)
    for (const auto of [true, false]) {
      const text = world.run(() => outgoingText(repo, { ...input({ common: `- \`${repo}/docs/checks.md\` 를 따른다.\n`, body: `\n- \`${repo}/src/a/x.ts\` 를 고친다.\n` }), auto, codex }))
      assert.ok(!text.includes(repo))
      assert.match(text, /`docs\/checks\.md`[^]*`src\/a\/x\.ts`/)
    }
  }
})

test("틀이 만든 「먼저 읽을 문서」 줄에서 홈 폴더의 문서만 빼고, 저장소가 적은 규칙은 한 줄도 빼지 않는다", () => {
  const home = "~/.claude/references/x.md"
  world.config({ cloud: { enabled: true }, worker: { common: { read_first: `\`AGENTS.md\`, \`${home}\`, 고칠 스킬의 \`SKILL.md\`` } } })
  world.extra = (argv) => (argv.includes("ls-files") ? { code: 0, stdout: "AGENTS.md\0README.md\0", stderr: "", timedOut: false } : null)
  const made = `- 먼저 \`AGENTS.md\`, \`${home}\`, 고칠 스킬의 \`SKILL.md\` 를 읽는다. <!-- orch-rule: read-first -->`
  const sent = (common: string, auto = true) => world.run(() => outgoingText(world.repo, { ...input({ common: `${common}\n` }), auto }))
  assert.equal(missing(sent(made)), null)
  assert.match(sent(made), /- 먼저 `AGENTS\.md`, 고칠 스킬의 `SKILL\.md` 를 읽는다\./)
  assert.ok(sent(made, false).includes(home), "직접 표시한 작업의 규칙은 그대로 보낸다")
  for (const rule of [
    `- 먼저 \`AGENTS.md\`, \`${home}\` 를 읽는다.`,
    `- \`AGENTS.md\` 와 \`${home}\` 를 읽는다.`,
    `- 꼭 확인한다.\n  - \`AGENTS.md\`\n  - \`${home}\`: 배포 전에 확인할 것`,
    `- 검증은 \`${world.repo}/.orch/overlay.md\` 를 따른다.`,
  ]) {
    assert.ok(missing(sent(rule)), rule)
    assert.ok(sent(rule).includes(rule.replace(`${world.repo}/`, "")), "규칙의 글을 빼지 않는다")
  }
})
