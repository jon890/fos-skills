import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { afterEach, beforeEach } from "node:test"
import { cloudSpec, cloudWorld, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { commonTemplate } from "../spec/common-document.ts"
import { RULE_NAMES, topItems } from "../spec/common-rules.ts"
import { readSpecFrontmatter } from "../spec/spec-frontmatter.ts"
import type { FeatureDocs } from "./gate.ts"
import { actualOf, CLOUD_RULES, CODEX_RULES, CODEX_STAGE_RULES, cloudMark, cloudPrompt, cloudRules, codexPrompt, PLUGIN_REPOSITORY, STAGE_RULES } from "./prompt.ts"

let world: CloudWorld
beforeEach(() => {
  world = cloudWorld()
})
afterEach(() => world.close())

const ISSUE = "https://github.com/octo/app/issues/5"

function prompt(lines: string[] = [], { issue = null as string | null, common = commonTemplate(), body = "", docs = null as FeatureDocs | null, base = "main", defaultBranch = base } = {}): string {
  const document = readSpecFrontmatter(readFileSync(cloudSpec(world.repo, "a", { lines: ["cloud: true", ...lines], body }), "utf8"))
  assert.ok(document.format === "frontmatter")
  return cloudPrompt({ id: "id-1", meta: document.meta, docs, title: document.title ?? "", body: document.body, common, base, defaultBranch, issue })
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
  assert.match(prompt(), /`rm` 이 든 명령을 쓰지 않고.*승인을 기다리며 세션이 멈추고.*임시 폴더와 임시 워크트리는 그대로 둔다/)
})

test("paths 는 예상 범위로 알리고, 꼭 필요한 파일은 목록 밖이어도 고친 뒤 이유를 PR 본문에 적게 한다", () => {
  for (const text of [prompt(), stagePrompt()]) {
    assert.match(text, /고칠 것으로 예상한 파일: `src\/a\/`\. 작업 지시를 끝내는 데 꼭 필요한 파일이면 이 목록 밖이어도 고치고, 그 파일과 이유를 PR 본문에 적는다/)
    assert.match(text, /꼭 필요하지 않은 정리나 개선은 목록 밖에서 하지 않는다/)
    assert.doesNotMatch(text, /경로만 고친다|담당 안에서|지시서 범위 밖의 파일은 고치지 않는다/, "목록 밖을 모두 막는 문장이 남지 않는다")
  }
})

test("작업 지시가 고치지 말라고 적은 파일은 고치지 않고 남은 일을 PR 본문에 적게 한다", () => {
  assert.match(prompt(), /고치지 말라고 적은 파일\(함께 도는 다른 작업의 파일 등\)은 꼭 필요해도 고치지 않는다\. .*할 수 있는 데까지 하고 PR 을 연다\. 남은 일과 필요한 파일을 PR 본문에 적는다/)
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

const DOCS = { spec: "docs/features/pay/spec.md", design: "docs/features/pay/design.md" }
const stagePrompt = (stages = "implementation 2/3", docs: FeatureDocs = DOCS, lines: string[] = []) => prompt([`loop: { spec: ${docs.spec}, stages: ${stages} }`, ...lines], { docs })

test("구현 단계의 본문에는 두 문서의 경로, 몇 번째 PR 인지, 맡은 단계가 들어가고 먼저 끝까지 읽게 한다", () => {
  const text = stagePrompt()
  assert.match(text, /기능 구현 PR 3개 가운데 2번째다\. 맡은 단계는 `implementation 2\/3` 하나다/)
  assert.match(text, /구현하기 전에 스펙 `docs\/features\/pay\/spec\.md` 과 기술 설계 `docs\/features\/pay\/design\.md` 를 끝까지 읽는다/)
  assert.match(stagePrompt("implementation", { spec: DOCS.spec, design: DOCS.spec }), /기술 설계는 그 안의 `## 기술 설계` 절이다/)
})

test("몇 번째 PR 인지는 pr_row, 브랜치의 -prN, 적힌 차수 순으로 고르고 모르는 수는 쓰지 않는다", () => {
  const bare = (lines: string[]) => stagePrompt("implementation", DOCS, lines)
  const byRow = bare(["board: { id: pay, pr_row: 2 }", "branch: feat/pay-pr3"])
  assert.match(byRow, /설계의 PR 나눔에서 2번째 구현 PR 이다\. 맡은 단계는 `implementation` 하나다/)
  assert.match(bare(["branch: feat/pay-pr3"]), /설계의 PR 나눔에서 3번째 구현 PR 이다/)
  const unknown = bare([])
  assert.match(unknown, /맡은 단계는 `implementation` 하나다/)
  for (const text of [byRow, unknown]) assert.doesNotMatch(text, /1\/1|PR \d+개|1번째/)
  assert.doesNotMatch(unknown, /번째/)
  assert.match(stagePrompt("implementation 2/3", DOCS, ["board: { id: pay, pr_row: 2 }"]), /기능 구현 PR 3개 가운데 2번째다/)
})

test("구현 단계는 스펙과 설계에 없는 결정을 고르지 않고 Draft PR 의 정할 것 절에 남기게 한다", () => {
  const text = stagePrompt()
  assert.match(text, /결정이 필요하면 고르지 않는다\..*PR 을 Draft 로 둔다\. PR 본문의 `정할 것` 절에/)
  assert.match(text, /기술 판단은 권장안으로 진행하고 고른 안과 이유를 PR 본문의 결정 절에/)
  assert.doesNotMatch(text, /가장 작은 변경을 고르고|스펙과 계획 없이 바로 구현한다/)
  assert.match(text, /요구사항마다 구현한 곳, 확인한 방법과 결과/)
})

test("클라우드 구현 단계는 필요한 파일을 예상 목록 밖에서도 고치고 명령의 출력과 저장 형식 변경은 결정으로 남긴다", () => {
  for (const text of [stagePrompt(), codex([`loop: { spec: ${DOCS.spec}, stages: implementation 2/3 }`], DOCS)]) {
    assert.match(text, /꼭 필요한?.*파일이면 이 목록 밖이어도 고치고|꼭 필요하거나.*파일이면 이 목록 밖이어도 고치고/)
    assert.match(text, /공개된 명령의 출력이나 저장 형식 변경/)
    assert.doesNotMatch(text, /지시서 범위를 넘는 변경/)
  }
})

test("작은 작업과 구현 단계 모두 fos-skills 파일이 없으면 공개 저장소를 clone 하고, 저장소 추가 도구는 부르지 말라고 지시한다", () => {
  for (const text of [prompt(), stagePrompt()]) {
    assert.ok(
      text.includes(
        `fos-skills 플러그인도 없다. 지시가 fos-skills 스킬의 문서나 스크립트를 말하는데(설치 경로로 적혀 있어도 같다) 작업 저장소에 그 파일이 없으면, 저장소 밖의 새 임시 폴더에 \`git clone --depth 1 ${PLUGIN_REPOSITORY}\` 로 받아 읽는다. 받은 파일은 커밋하지 않는다`,
      ),
    )
    assert.match(text, /세션에 저장소를 추가하거나\(`add_repo` 등\) 플러그인을 설치하는 도구를 부르지 않는다\. 승인을 기다리며/)
    assert.match(text, /clone 도 실패하면 그 파일 없이 할 수 있는 데까지 하고, 하지 못한 일을 PR 본문에 적는다/)
  }
})

test("Markdown 을 바꿨으면 PR 전에 그 작업의 기준 브랜치로 문서 검사를 돌리고, fos-skills 자신이면 clone 하지 않게 한다", () => {
  for (const text of [prompt(), stagePrompt()]) {
    assert.match(text, /Markdown 파일을 바꿨으면 PR 을 열기 전에 작업 저장소에서 `node <검사 파일> check --changed-since origin\/main` 를 돌린다/)
    assert.match(text, /검사 파일은 `skills\/plan\/scripts\/adr-docs\.ts` 다\. 작업 저장소에 그 파일이 있으면 fos-skills 자신이므로 clone 하지 않고 그 파일을 쓴다/)
    assert.match(text, /`PR 밖 위반:` 아래는 고치지 않는다\. 그 표시가 없으면 출력된 위반을 모두 고치고, 종료 코드가 0 이 될 때까지 다시 돌린다/)
    assert.match(text, /clone 이 실패하거나 위반 줄 없이 실행이 실패하거나 종료 코드가 2 이면 문서 검사를 돌리지 못했다고 PR 본문에 적고 PR 은 연다/)
  }
  const other = prompt([], { base: "feat/pay", defaultBranch: "main" })
  assert.match(other, /check --changed-since origin\/feat\/pay/)
  assert.doesNotMatch(other, /check --changed-since origin\/main/)
  assert.match(other, /base 가 `main` 라거나 `origin\/main` 를 쓰라는/)
})

test("clone 할 주소는 플러그인 매니페스트의 저장소 주소와 같다", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../../../../.claude-plugin/plugin.json", import.meta.url), "utf8")) as { repository?: unknown }
  assert.equal(PLUGIN_REPOSITORY, manifest.repository)
})

test("구현 단계에서 바꾸는 규칙은 모두 있는 이름이고 orch 명령과 코디네이터를 시키지 않는다", () => {
  for (const [name, rule] of Object.entries(STAGE_RULES)) {
    assert.ok([...RULE_NAMES].includes(name), name)
    if (typeof rule === "object") assert.doesNotMatch(rule.to, /`(?:orch|orca) |worker_done|코디네이터/, name)
  }
})

test("작은 작업의 본문은 구현 단계를 받기 전과 같다", () => {
  const common = ["## 규칙", "- 루프 없이 한다. <!-- orch-rule: loop-none -->", "- 근거를 적는다. <!-- orch-rule: feature-evidence -->", "- 묻는다. <!-- orch-rule: ask-only -->"].join("\n")
  assert.equal(
    prompt([], { common }),
    `# a 작업

사람이 지켜보지 않는 클라우드 세션의 작업이다. 이 절의 지시가 뒤의 저장소 규칙과 작업 지시보다 앞선다.

- 다른 일을 하기 전에 먼저 저장소의 기본 브랜치 \`main\` 최신에서 \`feat/a\` 브랜치를 만들고 \`git push -u origin feat/a\` 로 그대로 push 한다. 원격의 이 브랜치로 세션이 시작했는지 확인한다. 빈 커밋은 만들지 않고, 브랜치 이름을 바꾸지 않는다.
- 끝까지 혼자 진행한다. 이 세션에는 답할 사람이 없다. 질문하고 멈추지 않는다. 판단이 필요하면 지시를 만족하는 가장 작은 변경을 고르고 이유를 PR 본문에 적는다.
- 고칠 것으로 예상한 파일: \`src/a/\`. 작업 지시를 끝내는 데 꼭 필요한 파일이면 이 목록 밖이어도 고치고, 그 파일과 이유를 PR 본문에 적는다. 그렇게 고친 파일은 지시서 범위 안으로 본다. 꼭 필요하지 않은 정리나 개선은 목록 밖에서 하지 않는다.
- 작업 지시가 고치지 말라고 적은 파일(함께 도는 다른 작업의 파일 등)은 꼭 필요해도 고치지 않는다. 그 파일을 고쳐야 끝나는 일이면 할 수 있는 데까지 하고 PR 을 연다. 남은 일과 필요한 파일을 PR 본문에 적는다.
- 도구 출력 파일은 \`sed\`, \`cat\` 같은 셸 명령 대신 Read 도구로 읽는다. 확인 창이 뜨는 명령은 되풀이하지 않고 다른 방법을 쓴다.
- PR 하나를 \`main\` 를 base 로 연다. \`gh pr\` 명령은 막혀 있으므로 내장 GitHub 도구나 \`gh api\` 를 쓴다.
- PR 본문에 \`<!-- orch-cloud id-1 -->\` 를 글자 그대로 한 줄로 넣고, 본문을 고칠 때도 지우지 않는다.
- PR 을 연 뒤 CI 결과를 보고, 실패하면 원인을 고쳐 같은 브랜치에 push 한다.
- PR 을 머지하지 않고 자동 머지도 켜지 않는다.
- 커밋, PR 제목, PR 본문에 이 세션의 주소와 사용자 컴퓨터의 경로(\`/Users/\`, \`~/\`)를 적지 않는다.
- \`rm\` 이 든 명령을 쓰지 않고, 세션에 저장소를 추가하거나(\`add_repo\` 등) 플러그인을 설치하는 도구를 부르지 않는다. 승인을 기다리며 세션이 멈추고 눌러 줄 사람이 없다. 임시 폴더와 임시 워크트리는 그대로 둔다. 저장소 파일은 \`git rm\` 으로 지운다.
- 이 환경에는 \`orch\`, \`orca\` 명령과 사용자 컴퓨터의 파일이 없다. 그것을 쓰라는 규칙은 건너뛰고, 건너뛴 규칙을 PR 본문에 적는다.
- fos-skills 플러그인도 없다. 지시가 fos-skills 스킬의 문서나 스크립트를 말하는데(설치 경로로 적혀 있어도 같다) 작업 저장소에 그 파일이 없으면, 저장소 밖의 새 임시 폴더에 \`git clone --depth 1 https://github.com/jon890/fos-skills\` 로 받아 읽는다. 받은 파일은 커밋하지 않는다. clone 도 실패하면 그 파일 없이 할 수 있는 데까지 하고, 하지 못한 일을 PR 본문에 적는다.
- Markdown 파일을 바꿨으면 PR 을 열기 전에 작업 저장소에서 \`node <검사 파일> check --changed-since origin/main\` 를 돌린다. 검사 파일은 \`skills/plan/scripts/adr-docs.ts\` 다. 작업 저장소에 그 파일이 있으면 fos-skills 자신이므로 clone 하지 않고 그 파일을 쓴다. 없으면 위와 같이 clone 한 폴더의 파일을 쓰고, 아직 받지 않았으면 그때 clone 한다. \`PR 밖 위반:\` 아래는 고치지 않는다. 그 표시가 없으면 출력된 위반을 모두 고치고, 종료 코드가 0 이 될 때까지 다시 돌린다. clone 이 실패하거나 위반 줄 없이 실행이 실패하거나 종료 코드가 2 이면 문서 검사를 돌리지 못했다고 PR 본문에 적고 PR 은 연다.

## 규칙
- 스펙과 계획 없이 바로 구현한다. PR 본문에 확인한 방법과 결과를 적는다.
- 화면이나 외부 API 계약 변경, 공개된 명령의 출력이나 저장 형식 변경, 기록된 결정을 뒤집는 일, 데이터 삭제가 필요하면 하지 않고 PR 본문에 적는다.

## 작업 지시

## 할 일

- 한 줄을 고친다.
`,
  )
})

test("Codex는 기준 브랜치를 받은 뒤 시작 커밋이 그 이력에 있을 때만 작업 브랜치를 만든다", () => {
  const document = readSpecFrontmatter(readFileSync(cloudSpec(world.repo, "a", { lines: ["cloud: true"], body: "" }), "utf8"))
  assert.ok(document.format === "frontmatter")
  const start = "a".repeat(40)
  const text = codexPrompt({ id: "id-1", meta: document.meta, title: "", body: "", common: "", base: "release/v1" }, "octo/app", start)
  assert.ok(text.indexOf("/workspace") < text.indexOf("git fetch origin"))
  assert.deepEqual(
    text.split("\n").filter((line) => line.startsWith("git ")),
    [
      "git fetch origin +refs/heads/release/v1:refs/remotes/origin/release/v1 &&",
      `git cat-file -e '${start}^{commit}' &&`,
      `git merge-base --is-ancestor ${start} refs/remotes/origin/release/v1 &&`,
      `git switch -c ${document.meta.branch} ${start}`,
    ],
  )
  assert.match(text, /어느 명령이든 실패하면 다음 명령을 실행하지 않고 중단/)
  assert.match(text, /lockfile.*다시 설치/)
  assert.match(text, /decision과 stopped.*reason/)
})

test("Codex 구현 단계의 본문은 맡은 단계와 두 문서를 담고, 만들지 않을 PR 대신 마지막 답에 남기게 한다", () => {
  const document = readSpecFrontmatter(readFileSync(cloudSpec(world.repo, "a", { lines: ["cloud: true", `loop: { spec: ${DOCS.spec}, stages: implementation 2/3 }`], body: "" }), "utf8"))
  assert.ok(document.format === "frontmatter")
  const input = { id: "id-1", meta: document.meta, docs: DOCS, title: "", body: "", common: commonTemplate(), base: "main" }
  const text = codexPrompt(input, "octo/app", "a".repeat(40))
  assert.match(text, /기능 구현 PR 3개 가운데 2번째다\. 맡은 단계는 `implementation 2\/3` 하나다/)
  assert.match(text, /기술 설계 `docs\/features\/pay\/design\.md` 를 끝까지 읽는다/)
  assert.match(text, /결정이 남았는데 `done` 으로 답하지 않는다/)
  assert.match(text, /마이그레이션이나 ADR 이 필요하면 만들지 않고 `stopped`/)
  // Codex 세션은 PR 을 만들지 않으므로 PR 에 적거나 Draft 로 두라는 말이 없어야 한다
  assert.doesNotMatch(text, /PR 본문|Draft|gh pr create/)
  const small = codexPrompt({ ...input, docs: null }, "octo/app", "a".repeat(40))
  assert.doesNotMatch(small, /맡은 단계는|기술 설계/)
})

const codex = (lines: string[] = [], docs: FeatureDocs | null = null) => {
  const document = readSpecFrontmatter(readFileSync(cloudSpec(world.repo, "a", { lines: ["cloud: true", ...lines], body: "" }), "utf8"))
  assert.ok(document.format === "frontmatter")
  return codexPrompt({ id: "id-1", meta: document.meta, docs, title: "", body: "", common: commonTemplate(), base: "main" }, "octo/app", "a".repeat(40))
}

test("Codex 는 목록 밖이어도 꼭 필요하거나 저장소 검사가 요구하는 파일을 고치고 summary 에 이유를 남기게 한다", () => {
  for (const text of [codex(), codex([`loop: { spec: ${DOCS.spec}, stages: implementation 2/3 }`], DOCS)]) {
    assert.match(text, /고칠 것으로 예상한 파일: `src\/a\/`\. 작업 지시를 끝내는 데 꼭 필요하거나 저장소 검사가 요구하는 파일이면 이 목록 밖이어도 고치고, 그 파일과 이유를 summary 에 적는다/)
    assert.match(text, /그렇게 고친 파일은 지시서 범위 안으로 본다\. 꼭 필요하지 않은 정리나 개선은 목록 밖에서 하지 않는다/)
    assert.match(text, /작업 지시가 고치지 말라고 적은 파일.*고치지 않는다.*`stopped` 로 답하고 reason 에 필요한 파일을 적는다/)
    assert.doesNotMatch(text, /다음 경로 안에서만|PR 본문/)
  }
})

test("Codex 는 답할 사람이 없어 묻지 않고, 작은 고침의 기술 판단은 가장 작은 변경으로 정하며 정해진 일만 decision 으로 답하게 한다", () => {
  const small = codex()
  assert.match(small, /답할 사람이 없다\. 질문하고 멈추지 않는다\. 기술 판단이 필요하면 지시를 만족하는 가장 작은 변경을 고르고 이유를 summary 에 적는다/)
  assert.match(small, /화면이나 외부 API 계약 변경, 공개된 명령의 출력이나 저장 형식 변경, 기록된 결정을 뒤집는 일, 데이터 삭제가 필요하면 하지 않고 `decision` 으로 답한다/)
  assert.match(small, /확인한 방법과 결과는 마지막 답의 checks 에 적는다/)
  const stage = codex([`loop: { spec: ${DOCS.spec}, stages: implementation 2/3 }`], DOCS)
  // 승인된 설계에 적힌 API 변경까지 decision 이 되지 않게, 구현 단계는 스펙과 설계에 없는 것만 묻는다
  assert.match(
    stage,
    /- 스펙과 설계에 없는 화면이나 외부 API 계약 변경, 공개된 명령의 출력이나 저장 형식 변경, 기록된 결정을 뒤집는 일, 데이터 삭제나 그 밖의 결정이 필요하면 하지 않고 `decision` 으로 답한다/,
  )
  for (const text of [small, stage]) assert.doesNotMatch(text, /데이터 삭제이 필요하면|데이터 삭제나 그 밖의 결정가 필요하면/)
  assert.doesNotMatch(stage, /- 화면이나 외부 API 계약 변경/)
  assert.doesNotMatch(stage, /가장 작은 변경을 고르고/)
})

test("Codex 는 decision 이나 stopped 로 끝낼 때도 검사를 통과한 커밋을 먼저 push 하고 head 를 적게 하며 PR 은 만들지 않게 한다", () => {
  const text = codex()
  assert.match(
    text,
    /`decision` 이나 `stopped` 로 끝낼 때도 검사를 통과한 커밋이 있으면 답하기 전에 지정한 브랜치를 먼저 push한다\. 검사를 통과하지 못한 변경은 push하지 않는다\..*PR과 댓글은 만들지 않는다/,
  )
  assert.match(text, /중단은 stopped로 바꾸고 title, summary, checks를 뺀다\. 검사를 통과한 커밋을 push했으면 head에 그 전체 커밋 해시를 적고, 없으면 head를 뺀다/)
})

test("Codex 는 끝내지 못할 때 목록 밖에서 고친 파일과 이유를 커밋 메시지에 남기게 한다", () => {
  assert.match(codex(), /`decision` 과 `stopped` 답에는 summary 가 없으므로, 예상 목록 밖의 파일을 고쳤으면 그 파일과 이유를 커밋 메시지에도 적는다/)
})

test("Codex 에서 바꾸는 규칙은 모두 있는 이름이고 orch 명령과 코디네이터, PR 본문을 시키지 않는다", () => {
  for (const [name, rule] of [...Object.entries(CODEX_RULES), ...Object.entries(CODEX_STAGE_RULES)]) {
    assert.ok([...RULE_NAMES].includes(name), name)
    if (typeof rule === "object") assert.doesNotMatch(rule.to, /`(?:orch|orca) |worker_done|코디네이터|PR 본문/, name)
  }
})
