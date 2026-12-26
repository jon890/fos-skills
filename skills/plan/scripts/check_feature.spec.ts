// check_feature 가 틀린 문서를 통과시키거나 맞는 문서를 막던 입력을 본다.

import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import { DESIGN, FEATURE, git, memoryCommand, Repo, type Result, run, tempDir, VALID_REQ, write } from "../tests/helpers.ts"

// 스펙과 설계를 저장소 밖 임시 폴더에 두고 검사한다
function check(spec: string, design?: string): Result {
  const root = tempDir("check-feature-")
  write(join(root, "spec.md"), spec)
  if (design !== undefined) write(join(root, "design.md"), design)
  return run(FEATURE, { cwd: root, args: ["spec.md", ...(design === undefined ? [] : ["--design", "design.md"])] })
}

function edited(text: string, from: string | RegExp, to: string): string {
  const next = text.replace(from, () => to)
  assert.notEqual(next, text, String(from))
  return next
}

function refused(done: Result, message: RegExp): void {
  assert.equal(done.code, 1, done.stdout)
  assert.match(done.stdout, message)
}

test("바꾸지 않은 예는 통과한다", () => {
  assert.equal(check(VALID_REQ, DESIGN).code, 0)
})

test("주석뿐인 필수 절은 빈 절이다", () => {
  refused(check(edited(VALID_REQ, "작업 취소\n", "<!-- 나중에 쓴다 -->\n")), /비었다: 목표/)
  refused(check(VALID_REQ, edited(DESIGN, "작업 모듈이 상태를 소유한다.", "<!-- 나중에\n쓴다 -->")), /비었다: 책임과 경계/)
})

test("주석 안의 확인 줄과 요구사항 표는 세지 않는다", () => {
  refused(check(edited(VALID_REQ, "확인: 2026-11-02\n", "<!--\n확인: 2026-11-02\n-->\n")), /사용자 확인 줄/)
  const table = /\| ID \| 요구사항[\s\S]*?부작용 없음 \|\n/.exec(VALID_REQ)![0]
  refused(check(edited(VALID_REQ, table, `<!--\n${table}-->\n`)), /REQ1 같은 ID 와 인수 조건이 필요하다/)
})

test("양식의 안내 주석을 남기고 없음과 이유를 적은 결정 절은 통과한다", () => {
  const head = VALID_REQ.slice(0, VALID_REQ.indexOf("## 결정"))
  for (const body of ["<!-- 안내 -->\n없음: 새 결정이 없다\n", "없음: 새 결정이 없다\n\n<!-- 안내 -->\n"]) {
    const done = check(`${head}## 결정\n${body}`)
    assert.equal(done.code, 0, done.stdout)
  }
})

test("인라인 코드의 주석 여는 기호는 뒤의 절을 가리지 않는다", () => {
  const spec = `${edited(VALID_REQ, "작업 취소\n", "본문의 `<!--` 표시를 지운다.\n")}\n## 설계로 넘길 것\n- 동시에 오면 먼저 저장된 쪽\n\n<!-- 메모 -->\n`
  refused(check(spec, DESIGN), /설계로 넘길 것/)
})

test("앞 파이프를 빠뜨린 표 행을 건너뛰지 않고 알린다", () => {
  refused(check(edited(VALID_REQ, "| REQ2 |", "REQ2 |"), edited(DESIGN, /\| REQ2 .*\n/, "")), /REQ2: 표 행이 `\|` 로 시작하지 않는다/)
  refused(check(edited(VALID_REQ, "| DECISION2 | 반복 응답 | 200 |", "DECISION2 | 반복 응답 | 미정 |")), /DECISION2: 표 행이 `\|` 로 시작하지 않는다/)
  refused(check(VALID_REQ, edited(DESIGN, "## 책임과 경계", "REQ7 | 없는 요구 |\n## 책임과 경계")), /REQ7: 표 행이 `\|` 로 시작하지 않는다/)
})

test("표와 떨어진 문단은 ID 와 파이프가 있어도 표 행이 아니다", () => {
  const spec = edited(VALID_REQ, "## 설계", "\nREQ1 의 상태 값은 open|closed 중 하나다.\n\n## 설계")
  const done = check(`${spec}\nD-1 은 하루 전이고 답은 예|아니오 로 받는다.\n`)
  assert.equal(done.code, 0, done.stdout)
})

test("설계 분량은 주석을 빼고 센다", () => {
  const design = `${DESIGN}\n<!-- ${"가".repeat(5000)} -->\n`
  const done = check(VALID_REQ, design)
  assert.equal(done.code, 0, done.stdout)
  assert.doesNotMatch(done.stderr, /본문이 .*자로 기준/)
})

test("PR 나눔 표는 표를 나중에 읽는 쪽과 같이 주석 안의 요구사항까지 맞춰 본다", () => {
  const spec = edited(VALID_REQ, "## 설계", "\n<!--\n| REQ3 | 알림 | 보낸다 |\n-->\n## 설계")
  const table = "## PR 나눔\n\n| 번호 | 이름 | 맡는 요구사항 | 앞 PR |\n| --- | --- | --- | --- |\n| 1 | 취소 | REQ1, REQ2 | - |\n"
  assert.equal(check(VALID_REQ, DESIGN + table).code, 0)
  refused(check(spec, DESIGN + table), /REQ3/)
  assert.equal(check(spec, DESIGN).code, 0)
})

test("결정한 사용자 날짜는 달력에 있어야 한다", () => {
  refused(check(edited(VALID_REQ, "사용자 2026-11-02", "사용자 2026-13-45")), /DECISION1: 누가 칸/)
  assert.equal(check(edited(VALID_REQ, "사용자 2026-11-02", "사용자 2026-11-02 (구두)")).code, 0)
})

test("설계의 요구사항 연결 표도 틀린 ID 꼴을 막는다", () => {
  refused(check(VALID_REQ, edited(DESIGN, "## 책임과 경계", "| REQ1A | 덤 |\n## 책임과 경계")), /ID 꼴이 틀렸다: REQ1A/)
})

test("도메인 규칙 변경 없음은 이유가 있고 바꾸는 규칙이 없을 때만 받는다", () => {
  const none = "\n## 도메인 규칙 변경\n도메인 규칙 변경 없음:"
  const row = "| 규칙 | 바꿀 내용 | 결정 상태 | 제안자 | 확정 근거 | 외부 검토 |\n| --- | --- | --- | --- | --- | --- |\n| RULE3 | 바꾼다 | 확인 대기 | 기획 | 회의 | 해당 없음 |\n"
  refused(check(`${VALID_REQ}${none}\n`), /변경 없음: 이유/)
  refused(check(`${VALID_REQ}${none} 참조만 한다\n\n${row}`), /RULE3: 도메인 규칙이 확정되지 않았다/)
  assert.equal(check(`${VALID_REQ}${none} 참조만 한다\n`).code, 0)
})

test("기준 커밋에 있어도 추적하지 않는 스펙의 위반은 경고로 낮추지 않는다", () => {
  const repo = new Repo("check-feature-", true)
  repo.file("spec.md", VALID_REQ)
  repo.git("add", ".")
  repo.git("commit", "--quiet", "-m", "spec")
  repo.git("rm", "--quiet", "spec.md")
  repo.git("commit", "--quiet", "-m", "remove")
  repo.file("spec.md", edited(VALID_REQ, "| 200 | 작성자 |", "| 200 | 아무나 |"))
  refused(repo.run(FEATURE, ["spec.md", "--base", "HEAD^"]), /DECISION2: 누가 칸/)
})

test("줄 끝에 주석이 붙은 예전 행의 위반은 계속 경고이고, 주석에서 꺼낸 행은 새 행이다", () => {
  const legacy = "| DECISION3 | 재시도 | 하지 않는다 | 코디네이터 2026-12-01 | 예전 형식 | <!-- 메모 -->\n"
  const hidden = "<!--\n| DECISION4 | 알림 | 보낸다 | 아무나 | 숨긴 행 |\n-->\n"
  const repo = new Repo("check-feature-", true)
  repo.file("spec.md", VALID_REQ + legacy + hidden)
  repo.git("add", ".")
  repo.git("commit", "--quiet", "-m", "spec")
  const kept = repo.run(FEATURE, ["spec.md", "--base", "HEAD"])
  assert.equal(kept.code, 0, kept.stdout)
  assert.match(kept.stderr, /이미 있던 줄\): DECISION3/)
  repo.file("spec.md", VALID_REQ + legacy + hidden.replace("<!--\n", "").replace("-->\n", ""))
  refused(repo.run(FEATURE, ["spec.md", "--base", "HEAD"]), /DECISION4: 누가 칸/)
})

test("git 이 이력에 서명 확인 결과를 섞어 내도 확인 뒤 바뀐 요구사항을 막는다", () => {
  const repo = new Repo("check-feature-", true)
  repo.git("commit", "-qm", "init", "--allow-empty")
  repo.git("checkout", "-q", "-b", "work")
  repo.file("docs/spec.md", VALID_REQ)
  repo.git("add", "-A")
  repo.git("commit", "-qm", "spec")
  repo.file("docs/spec.md", edited(VALID_REQ, "타 사용자는 거부", "타 사용자는 404"))
  // log.showSignature 를 켠 사용자의 git. 서명한 커밋마다 해시 앞에 확인 결과 줄을 낸다
  const signed: typeof memoryCommand = (args, call) => {
    const done = memoryCommand(args, call)
    if (!args.includes("log") || args.includes("log.showSignature=false")) return done
    return { ...done, stdout: String(done.stdout).replace(/^(?=[0-9a-f]{40}$)/gm, "No signature\n") }
  }
  const check = (command: typeof memoryCommand) => repo.run(FEATURE, ["docs/spec.md", "--base", "main"], { commands: { git: command } })
  refused(check(memoryCommand), /REQ1: 사용자 확인 뒤 요구사항 행이 바뀌었다/)
  refused(check(signed), /REQ1: 사용자 확인 뒤 요구사항 행이 바뀌었다/)
})

const DECISION = "| DECISION2 | 반복 응답 | 200 | 작성자 | 기존 멱등 관례 |"
const LINKED = "| REQ2 | 조건부 상태 갱신을 사용한다 |"

test("스펙과 설계의 필수 절은 하나만 비어도 그 이름을 대고 막는다", () => {
  const without = (text: string, name: string) => edited(text, new RegExp(`(?<=\n## ${name}\n)[\\s\\S]*?(?=\n## |$)`), "")
  for (const name of ["목표", "범위", "요구사항과 인수 조건", "결정"]) refused(check(without(VALID_REQ, name)), new RegExp(`스펙의 필수 절이 없거나 비었다: ${name}\n`))
  for (const name of ["요구사항 연결", "책임과 경계", "인터페이스와 데이터", "실패와 일관성", "검증 전략", "결정"])
    refused(check(VALID_REQ, without(DESIGN, name)), new RegExp(`기술 설계의 필수 절이 없거나 비었다: ${name}\n`))
})

test("확인 날짜는 윤년까지 따져 달력에 있을 때만 받는다", () => {
  const confirmed = (date: string) => check(edited(VALID_REQ, "확인: 2026-11-02", `확인: ${date}`))
  for (const date of ["0000-01-01", "2026-00-10", "2026-13-01", "2026-01-00", "2026-04-31", "2026-02-29", "1900-02-29"]) refused(confirmed(date), /확인 줄의 날짜가 올바르지 않다/)
  for (const date of ["2024-02-29", "2000-02-29", "2026-01-31", "2026-12-01"]) assert.equal(confirmed(date).code, 0, date)
})

test("정하지 않은 답과 빈칸이 있는 결정 행은 막는다", () => {
  const row = (to: string) => check(edited(VALID_REQ, DECISION, to))
  for (const answer of ["", "미정", "TBD", "?", "-"]) refused(row(`| DECISION2 | 반복 응답 | ${answer} | 작성자 | 관례 |`), /DECISION2: 답이 닫히지 않았다/)
  refused(row("| DECISION2 | | 200 | 작성자 | 관례 |"), /DECISION2: 무엇을 정했는지 결정 칸이 비었다/)
  refused(row("| DECISION2 | 반복 응답 | 200 | 작성자 | |"), /DECISION2: 근거 칸이 비었다/)
  // 칸이 모자란 표는 머리 행과 칸 수가 맞아도 막는다
  const table = "## 결정\n| ID | 결정 | 답 |\n| --- | --- | --- |\n| DECISION1 | 반복 응답 | 200 |\n"
  refused(check(edited(VALID_REQ, /## 결정\n[\s\S]*$/, table)), /DECISION1: 결정, 답, 누가, 근거 칸이 필요하다/)
})

test("확정한 도메인 규칙은 모든 칸과 아는 상태와 근거가 있어야 한다", () => {
  const rule = (cells: string, ...args: string[]) => {
    const root = tempDir("check-feature-")
    const columns = cells.split("|").length - 2
    write(join(root, "spec.md"), `${VALID_REQ}\n## 도메인 규칙 변경\n${"| 칸 ".repeat(columns)}|\n${"| --- ".repeat(columns)}|\n${cells}\n`)
    return run(FEATURE, { cwd: root, args: ["spec.md", ...args] })
  }
  assert.equal(rule("| RULE3 | 바꾼다 | 확정 | 기획 | 회의록 | 해당 없음 |").code, 0)
  for (const cells of ["| RULE3 | 바꾼다 | 확정 | 기획 | 회의록 |", "| RULE3 | 바꾼다 | 확정 | | 회의록 | 해당 없음 |", "| RULE3 | 미정 | 확정 | 기획 | 회의록 | 해당 없음 |"])
    refused(rule(cells), /RULE3: 규칙, 변경 내용, 결정 상태, 제안자, 확정 근거, 외부 검토가 필요하다/)
  refused(rule("| RULE3 | 바꾼다 | 승인 | 기획 | 회의록 | 해당 없음 |"), /RULE3: 모르는 결정 상태 승인/)
  refused(rule("| RULE3 | 바꾼다 | 확정 | 기획 | 없음 | 해당 없음 |"), /RULE3: 확정 근거가 필요하다/)
  // 인터뷰 중인 제안은 확정 근거가 아직 없어도 된다
  const proposed = "| RULE3 | 바꾼다 | 제안 | 기획 | 없음 | 해당 없음 |"
  assert.equal(rule(proposed, "--draft").code, 0)
  refused(rule(proposed), /RULE3: 도메인 규칙이 확정되지 않았다\(제안\)/)
})

test("설계가 요구사항을 두 번 연결하거나 해결 방법을 비우거나 없는 요구사항을 연결하면 막는다", () => {
  refused(check(VALID_REQ, edited(DESIGN, LINKED, `${LINKED}\n| REQ1 | 다른 방법 |`)), /기술 설계 요구사항 ID 중복: REQ1/)
  refused(check(VALID_REQ, edited(DESIGN, LINKED, "| REQ2 | |")), /REQ2: 기술 설계의 해결 방법이 비었다/)
  refused(check(VALID_REQ, edited(DESIGN, LINKED, `${LINKED}\n| REQ3 | 없는 요구 |`)), /기술 설계에 스펙에 없는 요구사항 ID 가 있다/)
})

const HEAD = "| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n"
const CASE = "| REQ1, REQ2 | 예약 작업 | 취소를 두 번 부른다 | 이력 1건 | 격리 환경 | worker | 없음 | PR 전 |\n"
const ACCEPTANCE = `## 인수 검증 계획\n${HEAD}${CASE}`

// 요구사항 둘을 phase 하나가 맡고 인수 검증까지 연결한 계획에서 한 곳만 바꿔 검사한다
function planned(change: Record<string, unknown> = {}, acceptance = ACCEPTANCE, ...args: string[]): Result {
  const root = tempDir("check-feature-")
  const all = ["REQ1", "REQ2"]
  const plan = { spec: "spec.md", design: "design.md", requirements: all, phases: [{ requirements: all }], verification_plan: "verify.md", ...change }
  for (const [name, text] of Object.entries({ "spec.md": VALID_REQ, "design.md": DESIGN, "adr.md": "# 결정\n", "adr.txt": "결정\n", "verify.md": acceptance, "index.json": JSON.stringify(plan) }))
    write(join(root, name), text)
  return run(FEATURE, { cwd: root, args: ["spec.md", "--plan", "index.json", ...args] })
}

test("계획이 맡은 요구사항은 겹치지 않고 스펙에 있어야 하며 phase 는 그 밖의 요구사항을 맡지 못한다", () => {
  assert.equal(planned().code, 0, planned().stdout)
  for (const requirements of [
    ["REQ1", "REQ2", "REQ2"],
    ["REQ1", "REQ2", "REQ3"],
  ])
    refused(planned({ requirements, phases: [{ requirements }], verification_plan: undefined }), /계획 requirements 에 중복 또는 스펙에 없는 ID 가 있다/)
  for (const requirements of [[], ["REQ1", 2], "REQ1", undefined]) refused(planned({ requirements }), /계획 requirements 에 이번 PR 의 요구사항 ID 목록이 필요하다/)
  refused(planned({ requirements: ["REQ1"], verification_plan: undefined }), /phase 1: 이번 PR 범위 밖의 요구사항 ID 가 있다/)
  for (const phase of [{}, { requirements: [] }, { requirements: [1] }, null, "REQ1"])
    refused(planned({ phases: [{ requirements: ["REQ1", "REQ2"] }, phase] }), /phase 2: requirements ID 목록이 필요하다/)
  for (const phases of [[], {}, undefined]) refused(planned({ phases }), /요구사항을 구현할 phases 배열이 필요하다/)
})

test("계획 문서로 끝낸 요구사항은 이번 PR 의 요구사항과 내용 있는 Markdown 문서만 잇는다", () => {
  const documented = (plan_commit_requirements: unknown) => planned({ requirements: ["REQ1"], phases: [{ requirements: ["REQ1"] }], verification_plan: undefined, plan_commit_requirements })
  assert.equal(documented({ REQ1: "adr.md" }).code, 0)
  for (const value of [["adr.md"], "adr.md", null]) refused(documented(value), /plan_commit_requirements 는 요구사항 ID 와 문서 경로의 객체여야 한다/)
  refused(documented({ REQ2: "adr.md" }), /계획 문서에 이번 PR 범위 밖의 요구사항: REQ2/)
  for (const path of ["adr.txt", "none.md", "", 3]) refused(documented({ REQ1: path }), /REQ1: 계획 커밋의 문서를 읽을 수 없다/)
})

test("선행 PR 계획도 phase 가 있어야 하고 요구사항을 맡는 칸을 쓰지 못한다", () => {
  const ahead = (change: Record<string, unknown> = {}) => planned({ prerequisite_for: "런타임을 먼저 올린다", requirements: [], phases: [{}], verification_plan: undefined, ...change })
  assert.equal(ahead().code, 0, ahead().stdout)
  for (const phases of [[], undefined, "phase"]) refused(ahead({ phases }), /phases 배열이 필요하다/)
  for (const requirements of [["REQ1"], "REQ1"]) refused(ahead({ phases: [{}, { requirements }] }), /phase 2: 선행 PR 의 phase 는 requirements 를 비우거나 생략한다/)
  for (const extra of [{ verification_plan: "verify.md" }, { plan_commit_requirements: { REQ1: "adr.md" } }]) refused(ahead(extra), /선행 PR 은 맡은 요구사항이 없어/)
  for (const reason of [1, " "]) refused(ahead({ prerequisite_for: reason }), /prerequisite_for 는 선행 PR 인 이유를 적은 문장이어야 한다/)
  for (const requirements of [["REQ1"], "REQ1"]) refused(ahead({ requirements }), /prerequisite_for 는 requirements 가 빈 선행 PR 에만 쓴다/)
})

test("인수 검증 표의 열과 칸이 모자라거나 양식 자리표시자가 남으면 막는다", () => {
  refused(planned({}, "## 다른 절\n"), /인수 검증 계획 절이 없거나 비었다/)
  for (const body of ["표가 없다\n", ACCEPTANCE.replace("| 준비 조건 | 실행 절차 |", "| 실행 절차 | 준비 조건 |"), ACCEPTANCE.replace("시점 |", "시점 | 메모 |")])
    refused(planned({}, body.startsWith("##") ? body : `## 인수 검증 계획\n${body}`), /인수 검증 계획 표의 열은/)
  refused(planned({}, `${ACCEPTANCE}| REQ1 | 예약 작업 | 취소한다 |\n`), /인수 검증 사례에 준비 조건·절차·기대값·환경·담당·선행 조건·시점이 필요하다/)
  for (const cell of ["{{절차", "절차}}", "미정", ""]) refused(planned({}, ACCEPTANCE.replace("취소를 두 번 부른다", cell)), /빈칸·미정·양식 자리표시자를 채운다/)
})

test("인수 검증 계획의 경로가 없거나 폴더 기준 상대경로가 아니면 막는다", () => {
  assert.equal(planned({ verification_plan: null }).code, 0)
  for (const value of [undefined, null]) refused(planned({ verification_plan: value }, ACCEPTANCE, "--require-verification"), /새 기능 계획에 verification_plan 경로가 필요하다/)
  for (const value of [3, " ", "/verify.md"]) refused(planned({ verification_plan: value }), /verification_plan 은 계획 폴더 기준 상대경로여야 한다/)
  refused(planned({ verification_plan: "none.md" }), /인수 검증 계획을 읽을 수 없다/)
})

test("확인 줄과 비슷한 줄이나 다른 글에 섞인 없음은 확인이나 결정으로 세지 않는다", () => {
  for (const line of ["재확인: 2026-11-02", "미확인: 2026-11-02"]) refused(check(edited(VALID_REQ, "확인: 2026-11-02", line)), /사용자 확인 줄/)
  const decisions = (body: string) => check(edited(VALID_REQ, /(?<=## 결정\n)[\s\S]*$/, body))
  assert.equal(decisions("없음: 새 결정이 없다\n").code, 0)
  for (const body of ["반복 응답은 아직 묻지 않았다\n없음: 새 결정이 없다\n", "없음: 새 결정이 없다\n반복 응답은 아직 묻지 않았다\n"])
    refused(decisions(body), /결정 절에 DECISION1 같은 ID 의 결정 표나/)
  for (const decider of ["다른 작성자", "부 코디네이터 대리 2026-11-02"]) refused(check(edited(VALID_REQ, "| 200 | 작성자 |", `| 200 | ${decider} |`)), /DECISION2: 누가 칸/)
  for (const change of ["검토 전이다\n도메인 규칙 변경 없음: 참조만 한다", "| RULE3a | 바꾼다 | 확정 | 기획 | 회의 | 해당 없음 |"])
    refused(check(`${VALID_REQ}\n## 도메인 규칙 변경\n${change}\n`), /RULE ID 의 변경 표/)
})

test("요구사항이 비거나 표로 그려지지 않는 요구사항과 다른 절의 결정 행은 막는다", () => {
  refused(check(edited(VALID_REQ, "| REQ2 | 멱등성 |", "| REQ2 | |")), /REQ2: 요구사항과 인수 조건이 필요하다/)
  // 구분 줄의 칸 수가 머리 행과 다르면 Markdown 이 표로 그리지 않는다
  refused(check(edited(VALID_REQ, "| --- | --- | --- |\n| REQ1", "| --- | --- |\n| REQ1")), /REQ1: 표 행이 머리 행과 구분 줄에서 떨어졌다/)
  const elsewhere = (heading: string, header: string) => check(`${VALID_REQ}\n## ${heading}\n| 결정 | ${header} |\n| --- | --- |\n| DECISION2 | 새 ADR |\n`)
  assert.equal(elsewhere("결정 기록 연결 (필요할 때만)", "종류").code, 0)
  for (const [heading, header] of [
    ["배경", "종류"],
    ["지난 결정 기록 연결", "종류"],
    ["결정 기록 연결표", "종류"],
    ["결정 기록 연결", "답"],
  ])
    refused(elsewhere(heading, header), /DECISION2: 「결정」 절의 표에 이어 쓴다/)
})

test("계획이 가리킨 설계도 검사하고 설계 칸이 null 이면 없는 것으로 본다", () => {
  const root = tempDir("check-feature-")
  const all = ["REQ1", "REQ2"]
  const plan = (design: unknown) => {
    write(join(root, "index.json"), JSON.stringify({ spec: "spec.md", design, requirements: all, phases: [{ requirements: all }] }))
    return run(FEATURE, { cwd: root, args: ["spec.md", "--plan", "index.json"] })
  }
  write(join(root, "spec.md"), VALID_REQ)
  write(join(root, "design.md"), edited(DESIGN, `${LINKED}\n`, ""))
  refused(plan("design.md"), /기술 설계에 연결하지 않은 요구사항: REQ2/)
  refused(plan(null), /새 기능 계획에 design 경로가 필요하다/)
})

test("머지 뒤에 할 검증은 PR 전이 될 수 없고 담당 칸이 없는 옛 표도 열 순서를 지킨다", () => {
  for (const start of ["머지", "배포"]) refused(planned({}, ACCEPTANCE.replace("| 없음 | PR 전 |", `| ${start} 뒤 | PR 전 |`)), /머지·배포가 필요한 검증은 PR 뒤다/)
  const legacy = ACCEPTANCE.replace("| 실행 담당 ", "").replace("| --- |", "|").replace("| worker ", "")
  assert.equal(planned({}, legacy).code, 0, planned({}, legacy).stdout)
  refused(planned({}, legacy.replace("| 선행 조건 | 시점 |", "| 시점 | 선행 조건 |")), /인수 검증 계획 표의 열은/)
  for (const fake of ["모의 orca", "stub orca", "mock `orca` cli", "Orca 대역", "orca 모형", "orca mock", "orca stub"]) assert.equal(planned({}, ACCEPTANCE.replace("격리 환경", fake)).code, 0, fake)
})

test("--draft 여도 설계나 계획과 함께 검사하면 확인 뒤 바뀐 요구사항을 막는다", () => {
  const repo = new Repo("check-feature-", true)
  repo.git("commit", "-qm", "init", "--allow-empty")
  repo.git("checkout", "-q", "-b", "work")
  repo.file("spec.md", VALID_REQ)
  repo.file("design.md", DESIGN)
  repo.file("index.json", JSON.stringify({ spec: "spec.md", design: "design.md", requirements: ["REQ1", "REQ2"], phases: [{ requirements: ["REQ1", "REQ2"] }] }))
  repo.git("add", "-A")
  repo.git("commit", "-qm", "spec")
  repo.file("spec.md", edited(VALID_REQ, "타 사용자는 거부", "타 사용자는 404"))
  const draft = (...args: string[]) => repo.run(FEATURE, ["spec.md", "--base", "main", "--draft", ...args])
  assert.equal(draft().code, 0, draft().stdout)
  for (const args of [
    ["--design", "design.md"],
    ["--plan", "index.json"],
  ])
    refused(draft(...args), /REQ1: 사용자 확인 뒤 요구사항 행이 바뀌었다/)
})

test("다른 저장소의 스펙은 커밋 SHA 와 비슷한 브랜치 이름으로 고정하지 못한다", () => {
  const root = tempDir("check-feature-")
  for (const name of ["home", "other"]) write(join(root, name, "spec.md"), VALID_REQ)
  for (const args of [
    ["init", "--quiet", "-b", "main"],
    ["add", "."],
    ["commit", "--quiet", "-m", "spec"],
    ["branch", "v-abcdef1"],
    ["branch", "abcdef1-v"],
  ])
    git(join(root, "other"), ...args)
  git(join(root, "home"), "init", "--quiet", "-b", "main")
  const sha = git(join(root, "other"), "rev-parse", "HEAD").trim()
  const external = (commit: string) => run(FEATURE, { cwd: join(root, "home"), args: [`other:spec.md@${commit}`] })
  assert.equal(external(sha).code, 0, external(sha).stderr)
  for (const branch of ["v-abcdef1", "abcdef1-v"]) {
    assert.equal(external(branch).code, 2, branch)
    assert.match(external(branch).stderr, /커밋은 7~40자리 SHA 로 적는다/)
  }
})

test("기준 커밋에 있던 틀린 행도 자리를 옮기면 이번에 바꾼 줄이라 막는다", () => {
  const legacy = "| DECISION3 | 재시도 | 하지 않는다 | 코디네이터 2026-12-01 | 예전 형식 |\n"
  const repo = new Repo("check-feature-", true)
  repo.file("spec.md", VALID_REQ + legacy)
  repo.git("add", ".")
  repo.git("commit", "--quiet", "-m", "spec")
  const checked = () => repo.run(FEATURE, ["spec.md", "--base", "HEAD"])
  assert.equal(checked().code, 0, checked().stdout)
  repo.file("spec.md", edited(VALID_REQ, "| DECISION1 |", `${legacy}| DECISION1 |`))
  refused(checked(), /DECISION3: 누가 칸/)
})

test("요구사항 표와 결정 표에서 ID 로 읽히지 않는 행을 고칠 꼴과 함께 막는다", () => {
  const added = (row: string) => check(edited(VALID_REQ, /(?<=\| REQ2 .*\n)/, `${row}\n`), DESIGN)
  for (const id of ["req3", "REQ 3", "**REQ3**", "`REQ3`", "RQ3", "3"])
    refused(added(`| ${id} | 알림 | |`), /[0-9]+행: ID 로 읽을 수 없어 검사하지 못하는 행이다\(.*\)\. 첫 칸을 꾸밈 없이 `REQ3` 로 적는다/)
  for (const id of ["", "신규", "~~없앤 요구~~"]) refused(added(`| ${id} | 알림 | 보낸다 |`), /검사하지 못하는 행이다\(.*\)\. 첫 칸을 꾸밈 없이 `REQ3` 처럼 쓰지 않은 번호로 적는다/)
  // 이미 쓴 번호로 고치라고 하지 않는다
  refused(added("| req2 | 알림 | 보낸다 |"), /행이다\(req2\)\. 첫 칸을 꾸밈 없이 `REQ3` 처럼/)
  refused(added("req3 | 알림 | 보낸다 |"), /검사하지 못하는 행이다\(req3\)/)
  refused(added("\n| req3 | 알림 | 보낸다 |"), /검사하지 못하는 행이다\(req3\)/)
  const decided = (id: string) => `| ${id} | 알림 | 미정 | 작성자 | 관례 |\n`
  for (const id of ["decision3", "**DECISION3**", "DECISION 3"]) {
    refused(check(VALID_REQ + decided(id)), /행이다\(.*\)\. 첫 칸을 꾸밈 없이 `DECISION3` 로 적는다/)
    const table = `## 결정\n| ID | 결정 | 답 | 누가 | 근거 |\n| --- | --- | --- | --- | --- |\n| DECISION1 | 저장 | 한다 | 작성자 | 관례 |\n${decided(id)}`
    refused(check(VALID_REQ, edited(DESIGN, /## 결정\n[\s\S]*$/, table)), /첫 칸을 꾸밈 없이 `DECISION3` 로 적는다/)
  }
})

test("읽을 수 있는 ID 가 하나도 없는 두 번째 표도 요구사항 표나 결정 표의 열이 있으면 막는다", () => {
  refused(check(edited(VALID_REQ, "## 설계", "\n| 번호 | 요구사항 | 인수 조건 |\n| --- | --- | --- |\n| 3 | 알림 | |\n\n## 설계")), /행이다\(3\)/)
  refused(check(`${VALID_REQ}\n| ID | 결정 | 답 | 누가 | 근거 |\n| --- | --- | --- | --- | --- |\n| 셋째 | 알림 | 미정 | 작성자 | 관례 |\n`), /행이다\(셋째\)/)
})

test("머리 행, 구분 행, 빈 행과 ID 를 적는 표가 아닌 표는 ID 를 요구하지 않는다", () => {
  const requirements = (extra: string) => check(edited(VALID_REQ, "## 설계", `${extra}\n## 설계`))
  for (const extra of [
    "| | | |",
    "\n| 상태 | 뜻 | 화면 |\n| --- | --- | --- |\n| 대기 | 아직 | 회색 |",
    "\n| 번호 | 인수 조건을 확인할 화면 | 경로 |\n| --- | --- | --- |\n| 1 | 목록 | 첫 화면 |",
    "\n| ID | 이름 | 화면 |\n| --- | --- | --- |\n| a1 | 취소 | 회색 |",
    "\n### 화면\n| 번호 | 화면 | 상태 |\n| --- | --- | --- |\n| 1 | 목록 | 회색 |",
    "\n값은 open|closed|done 중 하나다.",
  ]) {
    const done = requirements(extra)
    assert.equal(done.code, 0, `${extra}\n${done.stdout}`)
  }
  for (const extra of [
    "| | | | | |",
    "\n| 고르지 않은 방법 | 이유 |\n| --- | --- |\n| 큐 | 느리다 |",
    "\n| 결정 | 답 | 누가 | 근거 | 날짜 |\n| --- | --- | --- | --- | --- |\n| 재시도 | 안 한다 | 작성자 | 관례 | 어제 |",
    "\n| 결정 | 종류 |\n| --- | --- |\n| 재시도 | 새 ADR |",
    "\n| 번호 | 질문 | 답 |\n| --- | --- | --- |\n| 1 | 언제? | 내일 |",
    "\n| 번호 | 결정하지 않은 방법 | 이유 |\n| --- | --- | --- |\n| 1 | 큐 | 느리다 |",
  ]) {
    const done = check(`${VALID_REQ}${extra}\n`)
    assert.equal(done.code, 0, `${extra}\n${done.stdout}`)
  }
})

test("기준 커밋에 있던 읽지 못하는 ID 행은 경고로 낮추고 새 행은 막는다", () => {
  const repo = new Repo("check-feature-", true)
  const legacy = "| DECISION 3 | 재시도 | 하지 않는다 | 작성자 | 예전 형식 |\n"
  repo.file("spec.md", VALID_REQ + legacy)
  repo.git("add", ".")
  repo.git("commit", "--quiet", "-m", "spec")
  const done = () => repo.run(FEATURE, ["spec.md", "--base", "HEAD"])
  assert.equal(done().code, 0, done().stdout)
  assert.match(done().stderr, /검사하지 못하는 행이다\(DECISION 3\)/)
  // 새 결정이 더해져 안내할 번호가 달라져도 예전 행은 계속 경고다
  repo.file("spec.md", edited(`${VALID_REQ}${legacy}`, DECISION, `${DECISION}\n| DECISION3 | 알림 | 보낸다 | 작성자 | 관례 |`))
  assert.equal(done().code, 0, done().stdout)
  repo.file("spec.md", `${VALID_REQ}${legacy}| decision4 | 알림 | 보낸다 | 작성자 | 관례 |\n`)
  refused(done(), /검사하지 못하는 행이다\(decision4\)/)
})

test("정하지 않았다는 말로 시작하고 다른 답이 없는 결정의 답은 막는다", () => {
  const answered = (answer: string) => check(edited(VALID_REQ, DECISION, `| DECISION2 | 반복 응답 | ${answer} | 작성자 | 관례 |`))
  for (const answer of [
    "미정(논의 중)",
    "미정.",
    "TBD.",
    "추후 결정",
    "미정 (논의 중)",
    "**미정**",
    "미정, 논의 중",
    "미정: 기획과 협의 중",
    "미정 - 확인 필요",
    "미정?",
    "미정이다.",
    "아직 미정",
    "tbd(확인 필요)",
    "추후 확정",
    "추후 논의",
    "나중에 정한다",
    "이후 결정 예정",
    "아직 정하지 않음",
    "아직 결정하지 못했다.",
    "미정(다음 회의에서 결정)",
    "미정(2026-12-30 결정 예정)",
    "미정(배포 후 결정)",
    "미정(사용자 확인 뒤 정함)",
    "미정(답변 대기)",
    "미정 [논의 중]",
    "*미정*",
    "미정 논의 중",
  ])
    refused(answered(answer), /DECISION2: 답이 닫히지 않았다/)
  for (const answer of [
    "미정이면 거부한다",
    "미정 상태로 둔다",
    "미정(기본 200)",
    "미정, 200 으로 시작",
    "미정. 지금은 200",
    "미정(논의 중) 200",
    "`미정`",
    "미정 표시를 지운다",
    "TBD 라벨을 붙인다",
    "추후 결정할 때까지 200",
    "추후 결정하지 않는다",
    "추후 논의 없이 200",
    "나중에 결제한다",
    "N/A",
    "정하지 않음",
    "순서를 정하지 않는다",
    "이후 버전에서 200",
    "200(추후 결정)",
    "미정(200 으로 시작하고 출시 후 확정)",
    "미정(기본값 200 으로 두고 출시 후 결정)",
    "미정(200 유지 결정 대기)",
    "미정 - 우선 200 을 쓰고 추후 확정",
    "추후 결정(출시 때는 200 으로 두고 검토 예정)",
    "미정 항목 확인 필요",
    "미정(알림 없이 출시 후 확정)",
    "미정(지금처럼 출시 후 확정)",
    "미정(관리자만 허용 후 확정)",
  ])
    assert.equal(answered(answer).code, 0, `${answer}\n${answered(answer).stdout}`)
})

test("칸 전체가 미정인 요구사항과 인수 조건만 막는다", () => {
  const row = (requirement: string, acceptance: string) => check(edited(VALID_REQ, /\| REQ2 .*\|/, `| REQ2 | ${requirement} | ${acceptance} |`))
  for (const open of ["미정", "TBD", "tbd"]) {
    refused(row(open, "두 번 불러도 같다"), /REQ2: 요구사항이나 인수 조건을 정하지 않았다/)
    refused(row("멱등성", open), /REQ2: 요구사항이나 인수 조건을 정하지 않았다/)
  }
  for (const cell of ["-", "N/A", "미정이면 거부한다", "미정 상태를 보인다", "TBD 라벨"]) {
    assert.equal(row("멱등성", cell).code, 0, cell)
    assert.equal(row(cell, "두 번 불러도 같다").code, 0, cell)
  }
  const table = (header: string, cells: string) => check(edited(VALID_REQ, /\| ID \| 요구사항[\s\S]*?부작용 없음 \|\n/, `${header}\n|${" --- |".repeat(header.split("|").length - 2)}\n${cells}\n`))
  refused(table("| ID | 요구사항 | 순서 | 인수 조건 |", "| REQ1 | 취소 | 1 | 미정 |"), /REQ1: 요구사항이나 인수 조건을 정하지 않았다/)
  assert.equal(table("| ID | 요구사항 | 순서 | 인수 조건 |", "| REQ1 | 취소 | 미정 | 멈춘다 |").code, 0)
  refused(table("| ID | 우선순위 | **기능 요구사항** | 인수 조건 |", "| REQ1 | 1 | 미정 | 멈춘다 |"), /REQ1: 요구사항이나 인수 조건을 정하지 않았다/)
  for (const header of ["| ID | 우선순위 | 기능 요구사항 | 인수 조건 |", "| ID | 우선순위 | **요구사항** | 인수 조건 |"]) assert.equal(table(header, "| REQ1 | 미정 | 취소 | 멈춘다 |").code, 0, header)
  assert.equal(table("| ID | 요구사항 | 우선순위 | 완료 조건 |", "| REQ1 | 취소 | 미정 | 멈춘다 |").code, 0)
  assert.equal(table("| ID | 요구사항 | 인수 조건 | 담당 |", "| REQ1 | 취소 | 멈춘다 | 미정 |").code, 0)
})

test("근거 칸과 설계의 해결 방법 칸은 정하지 않았다고 적어도 막지 않는다", () => {
  assert.equal(check(edited(VALID_REQ, DECISION, "| DECISION2 | 반복 응답 | 200 | 작성자 | 미정 |")).code, 0)
  assert.equal(check(VALID_REQ, edited(DESIGN, LINKED, "| REQ2 | 미정 |")).code, 0)
})
