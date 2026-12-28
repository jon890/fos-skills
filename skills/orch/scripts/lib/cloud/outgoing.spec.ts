// 클라우드로 보낼 글에서 저장소의 절대 경로를 바꾸고 홈 폴더의 경로를 찾는 규칙.
import assert from "node:assert/strict"
import { homedir } from "node:os"
import { afterEach, beforeEach } from "node:test"
import { cloudSpec, cloudWorld, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { homePath, outgoingText, repoRelative } from "./outgoing.ts"
import { specMeta } from "../spec/spec-frontmatter.ts"

let world: CloudWorld
beforeEach(() => void (world = cloudWorld()))
afterEach(() => world.close())

test("저장소 안의 절대 경로만 상대 경로로 바꾸고, 밖을 가리키거나 폴더 이름의 일부일 수 있으면 그대로 둔다", () => {
  const { repo } = world
  const relative = (text: string) => world.run(() => repoRelative(text, repo))
  for (const [from, to] of [
    [`\`${repo}/src/a.ts\` 와 ${repo}/docs/b.md, ${repo}/.github 를 본다`, "`src/a.ts` 와 docs/b.md, .github 를 본다"],
    [`${repo}/src/a.ts를 고치고 ${repo}에서 돌린다.`, "src/a.ts를 고치고 ./에서 돌린다."],
    [`폴더는 ${repo}. 끝은 \`${repo}/\``, "폴더는 ./. 끝은 `./`"],
    [`cd ${repo} && npm test`, "cd ./ && npm test"],
    [`file://${repo}/docs/a.md`, "docs/a.md"],
    [`${repo}/src/../docs/a.md.`, "docs/a.md."],
    [`${repo}이다. ${repo}에서는 **${repo}** ${repo}(주 checkout) ${repo}에서.`, "./이다. ./에서는 **./** ./(주 checkout) ./에서."],
    [`\`cd ${repo} && cat src/a.ts\``, "`cd ./ && cat src/a.ts`"],
  ])
    assert.equal(relative(from), to)
  const others = [
    "-notes/a.md",
    ".old/a.md",
    "/../other/a.md",
    "노트/a.md",
    " copy/a.md",
    " copy 2/a.md",
    "@v2/a.md",
    "/..",
    "/src/../..",
    "/..에서",
    "/..**",
    "(1)/a.md",
    "(1) 를",
    "(old)/a.md",
    "(사본)/a.md",
  ].map((rest) => repo + rest)
  for (const text of [...others, `\`${repo} my old copy/a.md\``, `/other${repo}/a.md`, "https://example.com/a.md"]) assert.equal(relative(text), text)
})

test("홈 폴더의 경로를 찾고, 경로가 없는 `~/` 와 주소는 찾지 않는다", () => {
  for (const path of ["~/.config/app.json", "/Users/me/data.json", "$HOME/a.md", "${HOME}/a.md", `${homedir()}/a.md`]) {
    for (const text of [`\`${path}\` 을 읽는다`, `참고:${path}`, `cc -I${path}`, `file://localhost${path}`, `--file=${path}`, `["${path}"]`, `file://${path}`]) assert.equal(homePath(text), path, text)
  }
  for (const text of ["경로(`/Users/`, `~/`)를 적지 않는다", "https://example.com/Users/me", "HEAD~/a", "src/~/a"]) assert.equal(homePath(text), null, text)
})

test("고정 지시와 기본 공통 규칙에는 홈 폴더의 경로가 없고, 저장소 경로는 직접 표시한 작업에서도 바꾼다", () => {
  const { repo } = world
  const input = { id: "a", meta: specMeta(cloudSpec(repo, "a"))!, docs: null, title: "작업", base: "main", issue: null }
  const common = `- 먼저 \`AGENTS.md\`, \`~/refs/a.md\` 를 읽는다.\n- \`${repo}/docs/checks.md\` 를 따른다.\n`
  for (const codex of [undefined, { slug: "octo/app", start: "0".repeat(40) }]) {
    const text = (auto: boolean) => world.run(() => outgoingText(repo, { ...input, common, body: `\n- \`${repo}/src/a/x.ts\` 를 고친다.\n`, auto, codex }))
    for (const auto of [true, false]) {
      assert.ok(!text(auto).includes(repo))
      assert.match(text(auto), /`docs\/checks\.md`[^]*`src\/a\/x\.ts`/)
    }
    assert.equal(homePath(text(true)), null)
    assert.match(text(false), /`AGENTS\.md`, `~\/refs\/a\.md` 를 읽는다/, "직접 표시한 작업의 규칙은 그대로 보낸다")
    assert.match(text(true), /먼저 `AGENTS\.md` 를 읽는다/)
  }
})

test("공통 규칙에서 저장소 문서와 나란히 적은 홈 폴더의 문서만 뺀다. 어떤 말로 이어도 같다", () => {
  const meta = specMeta(cloudSpec(world.repo, "a"))!
  const sent = (rule: string) =>
    world.run(() =>
      outgoingText(world.repo, { id: "a", meta, docs: null, title: "작업", body: "", common: `${rule}\n`, base: "main", issue: null, auto: true, codex: { slug: "octo/app", start: "0" } }),
    )
  const home = "~/.claude/references/x.md"
  for (const rule of [
    `- \`AGENTS.md\` 와 \`${home}\` 를 읽는다.`,
    `- \`${home}\`와 \`AGENTS.md\` 를 읽는다.`,
    `- \`AGENTS.md\`,\`${home}\`,\`docs/a.md\` 를 읽는다.`,
    `- \`AGENTS.md\`, 그리고 \`${home}\` 를 읽는다.`,
    `- \`AGENTS.md\`(규칙), \`${home}\`(말투) 를 읽는다.`,
    `- AGENTS.md, ${home}#말투 를 읽는다.`,
    `- [규칙](AGENTS.md) 및 [말투](${home}) 를 읽는다.`,
    `- 먼저 읽는다.\n  - \`AGENTS.md\`\n  - \`${home}\`: 말투`,
  ]) {
    assert.equal(homePath(sent(rule)), null, sent(rule).split("\n\n").at(-3))
    assert.match(sent(rule), /AGENTS\.md/)
  }
  // 저장소 문서가 없거나 이어 주는 말이 없으면 다른 뜻일 수 있어 둔다
  for (const rule of [
    `- \`AGENTS.md\` 를 읽고, \`${home}\` 를 따른다.`,
    `- \`docs/a.md\` 의 규칙과 \`${home}\` 의 말투를 지킨다.`,
    `- \`docs/a.md\` 를 따른다.\n  - \`${home}\` 에 적힌 낱말은 커밋하지 않는다.`,
    `- \`docs/a.md\` 를 따른다.\n  - \`${home}\``,
    `- \`${home}\` 를 따른다.`,
    `- \`AGENTS.md\` 를 읽고 말투는 \`${home}\` 를 따른다.`,
    "- `AGENTS.md`, `~/tools/check.sh` 를 쓴다.",
  ]) {
    assert.ok(homePath(sent(rule)), rule)
    assert.ok(sent(rule).includes(rule), "규칙의 글을 바꾸지 않는다")
  }
})
