// 문서의 표·목록이 코드의 원본과 같은지 본다.
//   - scripts/lib/help/notices.ts 의 할 일 규칙과 스크립트가 Run 메시지로 보내는 알림 이름
// 문서만 고치거나 코드만 고치면 코디네이터가 모르는 알림이 온다.

import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { MODEL_ROWS } from "../../scripts/core/model-table.ts"
import { COMMANDS } from "../../scripts/lib/commands.ts"
import { DIGEST_KINDS } from "../../scripts/lib/coordinator/notice-digest.ts"
import { GROUP_GUIDE, HELP, renderHelp } from "../../scripts/lib/help/index.ts"
import { hasNotice, noticeNext } from "../../scripts/lib/help/notices.ts"
import { check } from "../../../../export-only-skills/korean-check/scripts/check-readability.ts"

const ORCH = fileURLToPath(new URL("../..", import.meta.url))
const read = (...parts: string[]) => readFileSync(join(ORCH, ...parts), "utf8")

test("자동 진행 표시는 단계 명령의 도움말에, 다음 단계에 할 일은 STEP-READY 알림에 있다", () => {
  const step = renderHelp(HELP["board step"])
  for (const word of ["[auto]", "[ask]", "[wait]", "(스펙:", "(계획:", "(앞 사건:", "real", "기능 루프의 다음 단계"]) assert.ok(step.includes(word), word)
  const loop = GROUP_GUIDE.spec
  for (const word of [
    "차례는 spec, technical-design, implementation",
    "앞 단계가 머지됐거나",
    "결정에 답하면",
    "다시 묻지 않고 다음 지시서를 써서 바로 띄운다",
    "새 사용자 결정이나 허락 밖의 real 쓰기와 배포만 묻는다",
    "승인을 더 기다리거나 Draft 로 두지 않고 머지한다",
  ])
    assert.ok(loop.includes(word), word)
  const auto = noticeNext("STEP-READY", "item auto 2. [auto] 구현") ?? ""
  for (const word of ["orch board auto-check item", "AUTO-REJECT", "다음 단계 자동 진행", "board.id", "board.step"]) assert.ok(auto.includes(word), word)
  const ask = noticeNext("STEP-READY", "item ask 2. [ask] 배포") ?? ""
  for (const word of ["orch board approval add step-item-2", "--keep-open", "승인받은 뒤에만", "plain"]) assert.ok(ask.includes(word), word)
  assert.equal(read("templates", "spec-common.md").split("orch-rule: remaining-prs").length - 1, 1)
})

test("단계 도움말은 머지 뒤 할 일과 머지로 끝낼 단계, 처음 보는 사람도 아는 글의 예를 담는다", () => {
  for (const command of ["board step", "board add-step"]) {
    const help = renderHelp(HELP[command])
    assert.match(help, /\[wait: PR #N 머지\] 확인.*확인만 남고.*표시뿐이면 끝난다/, command)
    assert.match(help, /#N 참조만으로는 끝나지 않는다/, command)
    assert.ok(help.includes('--on "<PR> merge"'), command)
    assert.ok(help.includes('"로컬 확인용 자리" 대신 "확인용 서버로 다시 확인한다"'), command)
  }
})

test("보드 안내는 파일 직접 수정 대신 등록된 상태·단계 명령과 남는 board.ts 동작을 가리킨다", () => {
  const guide = GROUP_GUIDE.board
  assert.ok(guide.includes("board.json 은 직접 고치지 않는다"))
  for (const verb of ["set", "step", "add-step", "show", "get", "list", "del", "clear-done"]) {
    assert.ok(COMMANDS.some((row) => row.group === "board" && row.verb === verb))
  }
  for (const word of ["extensions/work-board/bin/board.ts", "set", "mark", "detail-edit", "--file"]) assert.ok(guide.includes(word), word)
})

// 공용 스킬은 팀 저장소로 내보내므로 orch 이름을 쓰지 않는다. 보드 승인은 orch 가 소유하고 공용 스킬은 외부 승인 도구와 채팅만 안내한다.
test("보드 승인은 orch 가 소유하고 content-preview 와 spec 은 orch 를 부르지 않는다", () => {
  assert.ok(read("SKILL.md").includes("`orch board approval add`"), "orch SKILL.md 가 보드 승인을 먼저 올리게 하지 않는다")
  for (const word of ["(post)", "(spec)"]) assert.ok(GROUP_GUIDE["board approval"].includes(word), `orch 의 승인 안내가 ${word} 를 소유하지 않는다`)
  const callers: [string, string, string][] = [
    ["content-preview", join(ORCH, "..", "..", "export-only-skills", "content-preview", "SKILL.md"), "`--kind post`"],
    ["spec", join(ORCH, "..", "spec", "SKILL.md"), "`--kind spec`"],
  ]
  for (const [name, file, kind] of callers) {
    const doc = readFileSync(file, "utf8")
    assert.ok(doc.includes(kind), `${name} SKILL.md 에 승인 종류를 나타내는 ${kind} 가 없다`)
    assert.ok(doc.includes("환경변수가 없으면 지금처럼 채팅으로 확인받는다"), `${name} SKILL.md 에 도구가 없는 환경의 채팅 확인 갈래가 없다`)
    assert.ok(!/\borch\b/.test(doc), `${name} SKILL.md 가 orch 이름을 쓴다`)
  }
})

// `## 제목` 줄 아래부터 다음 같은 단계 제목 전까지
function section(text: string, heading: string): string[] {
  const lines = text.split("\n")
  const start = lines.indexOf(heading)
  assert.notEqual(start, -1, `${heading} 절이 없다`)
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => /^#{1,2} /.test(line))
  return end === -1 ? rest : rest.slice(0, end)
}

// 스크립트가 보내는 알림 이름. 이름을 글자 그대로 적은 호출만 찾는다. 줄에서 이름을 떼어 보내는 ISSUE-*, HANDOFF-*, RELAY-* 는 찾지 못한다
function sentKinds(): Set<string> {
  const scripts = join(ORCH, "scripts")
  const files = readdirSync(scripts, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts") && !file.endsWith(".spec.ts"))
  const kinds = new Set<string>()
  for (const file of files) {
    const text = readFileSync(join(scripts, file), "utf8")
    for (const pattern of [/\b(?:sendNotice|notifyRun|notifyAutoMerge|queueDigest|requestNotice)\(\s*(?:[\w.!]+,\s*){0,2}"([A-Z][A-Z-]+)"/g, /\bkind: "([A-Z][A-Z-]+)"/g])
      for (const found of text.matchAll(pattern)) kinds.add(found[1])
  }
  return kinds
}

test("스크립트가 보내는 알림은 이름마다 할 일 규칙이 있다", () => {
  const sent = sentKinds()
  assert.ok(sent.has("CI-FAILED") && sent.has("AUTO-MERGE-NO-REVIEW"), "알림을 보내는 호출을 찾지 못했다. 찾는 규칙을 고친다")
  assert.deepEqual(
    [...sent, ...DIGEST_KINDS].filter((kind) => !hasNotice(kind)),
    [],
    "scripts/lib/help/notices.ts 에 없는 알림이 있다. 받은 코디네이터가 할 일을 한 줄 더한다",
  )
})

test("모델 비교 기록 틀은 그대로 복사해도 한국어 검사에 실패하지 않는다", () => {
  const failures = check(join(ORCH, "templates", "model-compare-record.md")).filter((found) => !found.warn)
  assert.deepEqual(failures, [])
})

const comment = (name: string) => /<!--([\s\S]*?)-->/.exec(read("templates", name))?.[1] ?? ""
// 틀의 안내 주석에서 `제목` 이나 `제목:` 으로 시작하는 줄부터 빈 줄 앞까지
const part = (text: string, title: string) => text.split(/\n\n/).find((block) => block.trimStart().startsWith(title)) ?? ""

test("모델 비교의 두 틀과 evidence 비교 절은 서로 가리키고 결정값을 담는다", () => {
  const procedure = comment("model-compare-record.md")
  for (const link of ["templates/spec-compare-review.md", "docs/features/routing/model-measurement/spec.md", "docs/features/routing/model-measurement/evidence.md", "scripts/core/model-table.ts"]) {
    assert.ok(procedure.includes(link), `model-compare-record.md 가 ${link} 를 가리키지 않는다`)
  }
  // 사용자 결정값(스펙 DECISION21, 22, 24)이 절차에서 빠지면 비교가 다른 기준으로 돈다
  for (const word of ["5건", "1.5배", "2배", "3건 이상", "5건 중 1건 이하", "무승부", "나쁜 건", "orch board approval add", "--lint-ack"]) {
    assert.ok(procedure.includes(word), `model-compare-record.md 에 "${word}" 가 없다`)
  }
  assert.ok(comment("spec-compare-review.md").includes("templates/model-compare-record.md"), "숨긴 리뷰 틀이 비교 절차를 가리키지 않는다")
  const evidence = section(readFileSync(join(ORCH, "..", "..", "docs", "features", "routing", "model-measurement", "evidence.md"), "utf8"), "## 같은 일 두 모델 비교").join("\n")
  assert.ok(evidence.includes("skills/orch/templates/model-compare-record.md"))
  for (const name of ["model-compare-record.md", "spec-compare-review.md"]) assert.ok(GROUP_GUIDE.routing.includes(`templates/${name}`), `orch routing --help 가 ${name} 를 가리키지 않는다`)
})

test("모델 비교 절차는 두 worker 칸, 숨긴 리뷰, 머지, 판단 순서를 스펙 결정대로 적는다", () => {
  const procedure = comment("model-compare-record.md")
  // 지금 모델 쪽도 후보 밖 이유를 적는다. 없으면 띄우기가 세대를 바꾼다
  const launch = part(procedure, "두 worker 띄우기")
  assert.ok(launch.includes("`비교, <지금 모델> 대조(사용자 결정 2026-11-20)`"), "후보 쪽의 outside 이유가 없다")
  assert.ok(launch.includes("`비교 기준, <후보 모델> 대조(사용자 결정 2026-11-20)`"), "지금 모델 쪽의 outside 이유가 없다")
  // 표가 옛 세대일 때 지금 모델 쪽 worker 가 MODEL-OUTDATED 로 막히지 않게 새 세대를 적는다
  for (const word of ["MODEL-TABLE-STALE", "MODEL-OUTDATED", "새 세대를 적는다"]) assert.ok(launch.includes(word), `두 worker 띄우기에 "${word}" 가 없다`)
  const start = part(procedure, "비교 시작")
  assert.ok(start.includes("`compare-<행>-<시작 날짜>-<번호>`") && !start.includes("compare-<모델>"), "비교 id 에 모델 이름이 들어간다")
  // 숨긴 리뷰: 순서 파일의 뜻과 모델 칸을 뺀 지시서 사본을 적고, 리뷰어가 읽는 본문에는 모델이 드러나는 말이 없다
  const review = part(procedure, "숨긴 리뷰")
  assert.ok(review.includes("`base=A` 는 A.diff 가 지금 모델의 PR"), "순서 파일의 뜻이 없다")
  assert.ok(review.includes("spec.md"), "리뷰어에게 모델 칸을 뺀 지시서 사본을 넘기지 않는다")
  assert.ok(comment("spec-compare-review.md").includes("{{채울 것:"), "안내 주석을 지우지 않은 지시서를 lint 가 알리지 못한다")
  const template = read("templates", "spec-compare-review.md").replace(/<!--[\s\S]*?-->/g, "")
  // 안내 주석을 지우지 않고 띄워도 리뷰어가 순서를 알 수 없게, 순서 파일은 비교 기록 틀에만 적는다
  for (const leak of ["compare-keys", "base=A"]) assert.ok(!read("templates", "spec-compare-review.md").includes(leak), `숨긴 리뷰 틀에 "${leak}" 가 있다`)
  for (const leak of ["모델 이름", "후보 모델", "지금 모델", "원래 지시서 경로", "compare-keys"]) assert.ok(!template.includes(leak), `숨긴 리뷰 틀 본문에 "${leak}" 가 있다`)
  // 머지: 갈리면 P1, P2, 같으면 준비까지 분(스펙 DECISION24). 머지 전에는 routing-log 가 없어 띄우기 기록과 준비됨 status 에서 읽는다
  const merge = part(procedure, "머지")
  for (const word of ["launch-history.jsonl", "`준비됨 #<PR>`"]) assert.ok(merge.includes(word), `머지 절에 "${word}" 가 없다`)
  // 판단은 문제, 시간, 비용 순서다(스펙 DECISION21)
  const judge = part(procedure, "5건 뒤 판단")
    .split("\n")
    .filter((line) => /^\d\. /.test(line))
    .map((line) => line.slice(3, 5))
  assert.deepEqual(judge, ["문제", "시간", "비용"])
})

test("공통 지시서는 worker 가 이유 없이 기준 브랜치를 합치지 않게 한다", () => {
  const common = read("templates", "spec-common.md")
  // 준비됨 뒤에 기준 브랜치 변경을 worker 가 처리하라는 반대 문장이 없다
  for (const doc of [common, read("SKILL.md")]) assert.ok(!doc.includes("기준 브랜치 변경"))
})

test("공통 지시서의 스킬 문서 경로에 설치본을 찾을 스킬 이름이 있다", () => {
  const common = read("templates", "spec-common.md")
  assert.doesNotMatch(common, /`(?:\.\.\/)?references\/|\]\(\.\.\/references\//)
  for (const name of ["templates/independent-review"]) {
    assert.ok(common.includes(`\`skills/orch/${name}.md\``), name)
  }
  const paths = common.matchAll(/`(skills\/[\w-]+\/(?:references|templates)\/[\w-]+\.md)`/g)
  for (const [, ref] of paths) {
    assert.ok(read("..", "..", ref).trim(), ref)
  }
})

test("지시서 예시가 쓰는 선택 행은 모델 표에 있는 행이다", () => {
  const known = new Set(MODEL_ROWS.map(({ id }) => id))
  const files = readdirSync(join(ORCH, "templates"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => join("templates", name))
  const used = files.flatMap((file) => [...read(file).matchAll(/\brow: "?([a-z][a-z-]*)/g)].map((m) => ({ file, row: m[1] })))
  assert.ok(used.length > 0, "예시에서 행을 찾지 못했다")
  assert.deepEqual(
    used.filter(({ row }) => !known.has(row)),
    [],
  )
})
