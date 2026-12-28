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

test("저장소 안의 절대 경로만 상대 경로로 바꾼다", () => {
  const { repo } = world
  const relative = (text: string) => world.run(() => repoRelative(text, repo))
  assert.equal(relative(`\`${repo}/src/a.ts\` 와 ${repo}/docs/b.md, ${repo}/.github 를 본다`), "`src/a.ts` 와 docs/b.md, .github 를 본다")
  assert.equal(relative(`${repo} 에서 돌린다. 폴더는 ${repo}. 끝은 \`${repo}/\``), ". 에서 돌린다. 폴더는 .. 끝은 `./`")
  for (const text of [`${repo}-notes/a.md`, `${repo}.old/a.md`, `/other${repo}/a.md`, "https://example.com/a.md"]) assert.equal(relative(text), text)
})

test("홈 폴더의 경로를 찾고, 경로가 없는 `~/` 와 주소는 찾지 않는다", () => {
  for (const path of ["~/.config/app.json", "/Users/me/data.json", "$HOME/a.md", "${HOME}/a.md", `${homedir()}/a.md`]) {
    for (const text of [`\`${path}\` 을 읽는다`, `--file=${path}`, `["${path}"]`, `file://${path}`]) assert.equal(homePath(text), path, text)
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
