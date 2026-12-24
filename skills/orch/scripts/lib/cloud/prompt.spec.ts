import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { afterEach, beforeEach } from "node:test"
import { cloudSpec, cloudWorld, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { commonTemplate } from "../spec/common-document.ts"
import { RULE_NAMES, topItems } from "../spec/common-rules.ts"
import { readSpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { actualOf, CLOUD_RULES, cloudMark, cloudPrompt, cloudRules } from "./prompt.ts"

let world: CloudWorld
beforeEach(() => {
  world = cloudWorld()
})
afterEach(() => world.close())

const ISSUE = "https://github.com/octo/app/issues/5"
function prompt(lines: string[] = [], { issue = null as string | null, common = commonTemplate(), body = "" } = {}): string {
  const document = readSpecFrontmatter(readFileSync(cloudSpec(world.repo, "a", { lines: ["cloud: true", ...lines], body }), "utf8"))
  assert.ok(document.format === "frontmatter")
  return cloudPrompt({ id: "id-1", meta: document.meta, title: document.title ?? "", body: document.body, common, base: "main", issue })
}

test("모든 공통 규칙 이름에 보낼지 뺄지 바꿀지가 정해져 있다", () => {
  assert.deepEqual(Object.keys(CLOUD_RULES).sort(), [...RULE_NAMES].sort())
})

test("틀에서 남긴 규칙은 orch 명령과 코디네이터를 시키지 않는다", () => {
  const kept = topItems(cloudRules(commonTemplate())).map((item) => item.lines[0])
  assert.ok(kept.length > 10)
  for (const line of kept) if (!line.includes("감싸라는 안내는 따르지 않고")) assert.doesNotMatch(line, /`(?:orch|orca) |worker_done|코디네이터/, line)
})

test("이름 없는 저장소 규칙과 표에 없는 이름은 그대로 보내고, 뺀 규칙의 하위 줄과 빈 제목은 남기지 않는다", () => {
  const common = [
    "## 규칙",
    "- 진행 보드를 고치지 않는다. <!-- orch-rule: no-board-edit -->",
    "  - 하위 줄",
    "## 이 저장소의 규칙",
    "- 주석은 한국어로 쓴다.",
    "- 새 규칙이다. <!-- orch-rule: not-in-table -->",
    "- **PR 생성은 지시서가 허락한 경우에만 한다.** <!-- orch-rule: pr-permission -->",
    "  - 허락이 없으면 보고한다.",
    "  - 제목은 한국어로 쓴다.",
  ].join("\n")
  assert.equal(cloudRules(common), ["## 이 저장소의 규칙", "- 주석은 한국어로 쓴다.", "- 새 규칙이다.", "- PR 은 하나만 연다.", "  - 제목은 한국어로 쓴다."].join("\n"))
})

test("본문에 브랜치, 고칠 경로, 표시, 이슈가 들어가고 프론트매터는 들어가지 않는다", () => {
  const text = prompt([], { issue: ISSUE })
  for (const part of ["`feat/a` 브랜치", "`src/a/`", cloudMark("id-1"), `이슈: ${ISSUE}.`, "- 한 줄을 고친다."]) assert.ok(text.includes(part), part)
  assert.doesNotMatch(text, /^---$|^kind:|loop:|permissions/m)
  assert.equal(text.match(/^# /gm)?.length, 1)
})

test("묻지 않기, 머지하지 않기, CI 고치기, 주소와 경로를 적지 않기를 늘 지시한다", () => {
  const text = prompt()
  for (const part of [/답할 사람이 없다\. 질문하고 멈추지 않는다/, /가장 작은 변경/, /머지하지 않고/, /CI 결과를 보고/, /세션의 주소/, /`gh api`/]) assert.match(text, part)
  assert.doesNotMatch(text, /실행 모델/, "클라우드 환경이 막는 줄을 시키지 않는다")
  assert.doesNotMatch(text, /이슈: http/)
})

test("삭제 명령의 승인을 기다리며 멈추지 않도록 rm 을 쓰지 말고 임시 파일을 두라고 지시한다", () => {
  assert.match(prompt(), /`rm` 이 든 명령을 쓰지 않는다.*임시 폴더와 임시 워크트리는 그대로 둔다/)
})

test("담당 경로 밖이 필요하면 할 수 있는 데까지 하고 남은 일을 PR 본문에 적으라고 지시한다", () => {
  assert.match(prompt(), /담당 경로 밖을 고쳐야 끝나는 일이면 담당 안에서 할 수 있는 데까지 하고 PR 을 연다\. 남은 일과 필요한 파일을 PR 본문에 적는다/)
})

test("도구 출력 파일은 Read 도구로 읽고 확인 창이 뜨는 명령을 되풀이하지 말라고 지시한다", () => {
  assert.match(prompt(), /도구 출력 파일은 .*셸 명령 대신 Read 도구로 읽는다\. 확인 창이 뜨는 명령은 되풀이하지 않고/)
})

test("Draft 이유를 적은 지시서는 PR 을 Draft 로 열게 한다", () => {
  assert.match(prompt(["merge: { draft: 배포 뒤에 연다 }"]), /Draft 로 연다\. 이유: 배포 뒤에 연다/)
  assert.doesNotMatch(prompt(), /Draft 로 연다\. 이유/)
})

test("본문의 백틱과 달러 기호를 바꾸지 않는다", () => {
  const body = "\n`echo $HOME $(id)` 와 $1 을 그대로 둔다\n"
  assert.ok(prompt([], { body }).includes(body.trim()))
})

test("PR 본문에서 실제 모델과 effort 를 읽고, 없거나 모르면 모름으로 본다", () => {
  assert.deepEqual(actualOf("설명\n실행 모델: claude-opus-5-6, effort: medium\n끝"), { model: "claude-opus-5-6", effort: "medium" })
  assert.deepEqual(actualOf("- 실행 모델: `claude-opus-5-6`, effort: 모름"), { model: "claude-opus-5-6", effort: null })
  for (const body of ["", "실행 모델: 모름, effort: 모름", "실행 모델: <모델 id>, effort: <effort>"]) assert.equal(actualOf(body), null)
})

test("모델 이름 꼴이 아닌 글은 모름으로 둔다", () => {
  const bodies = [
    "실행 모델: 적지 않음(세션 규칙), effort: medium",
    "실행 모델: 적지 않음(세션 환경 규칙이 PR 본문에 모델 id 를 적는 것을 막는다), effort: medium",
    "실행 모델: Claude, effort: high",
    "실행 모델: claude-other-1, effort: high",
    "실행 모델: gpt-6.2-sol, effort: high",
  ]
  for (const body of bodies) assert.equal(actualOf(body), null, body)
  assert.deepEqual(actualOf("실행 모델: claude-opus-5-6, effort: 적지 않음"), { model: "claude-opus-5-6", effort: null })
})

test("이유를 문장으로 적었거나 모델 이름 뒤에 말이 이어지면 모름으로 본다", () => {
  for (const value of ["이 환경의 규칙 때문에 적지 않음", "세션 지침이 PR 본문에 모델 id 를 넣지 못하게 해서 적지 않음(…)", "claude-opus-5-6 은 요청한 값이고 실제 값은 알 수 없음"])
    assert.equal(actualOf(`실행 모델: ${value}, effort: high`), null, value)
})

test("첫 모델 줄이 문장이면 뒤의 예시를 모델로 읽지 않는다", () => {
  for (const first of ["실행 모델: claude-opus-5-6 인지 알 수 없음", "실행 모델: 적지 않음(환경 규칙), effort: high"])
    assert.equal(actualOf(`${first}\n\n예: \`실행 모델: claude-opus-5-6, effort: high\``), null, first)
  assert.deepEqual(actualOf("`실행 모델:` 줄이에요.\n실행 모델: claude-opus-5-6, effort: high"), { model: "claude-opus-5-6", effort: "high" })
})

test("CRLF 본문과 값 뒤의 마침표가 있어도 모델을 읽는다", () => {
  for (const value of ["claude-opus-5-6\r\n끝", "`claude-opus-5-6`.", "claude-opus-5-6."]) assert.deepEqual(actualOf(`실행 모델: ${value}`), { model: "claude-opus-5-6", effort: null }, value)
})

test("다른 일보다 먼저 브랜치를 만들어 빈 커밋 없이 push 하라고 맨 앞에서 지시한다", () => {
  const first = prompt()
    .split("\n")
    .find((line) => line.startsWith("- "))
  assert.match(first ?? "", /^- 다른 일을 하기 전에 먼저 .*`main` 최신에서 `feat\/a` 브랜치를 만들고 `git push -u origin feat\/a` 로 그대로 push 한다.*빈 커밋은 만들지 않고/)
})
