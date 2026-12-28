// 지시서 프론트매터와 각 명령이 읽는 공용 값을 확인한다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe } from "node:test"
import { verifySpec, workSpec } from "../../../tests/fixtures/verification-specs.ts"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { allows, deleteSpecFrontmatter, MANAGED_PATH, readSpecFrontmatter, retargetReceivedSpec, specOutputPaths, verificationChoiceNotice } from "./spec-frontmatter.ts"

test("관리 경로 식은 두 폴더 이름의 data 를 맞춘다", () => {
  const expected =
    /^(?:pr[-_]?(?:body|description)[\w.-]*\.md|body\.md)$|(?:^|\/)\.(?:orch|foreman)\/data\/|\bpaths root\s*\)\/data\/|\bdocs\/features\/[^\s]+\/tasks\/|\$(?:\{TMPDIR\}|TMPDIR\b)|^scratchpad(?:\/|$)|^\$\(\s*orch paths tmp\s*\)/i
  assert.equal(MANAGED_PATH.source, expected.source)
  assert.equal(MANAGED_PATH.flags, expected.flags)
})
import { artifactInstruction, boardIdOf, branchesOf, experimentOf, featureSpecOf, featureStagesOf, launchBranch, prRowLine, selectionsOf, specInstruction } from "./spec.ts"
import { prDecisionOf } from "./completion.ts"
import { selectionVerdict } from "./selection.ts"
import { reserveRequestsOf, withReservedBlock } from "./spec-reserve.ts"
import { specTargets } from "../pr/spec-targets.ts"

const HEAD = [
  "---",
  "version: 1",
  "kind: work",
  "branch: feat/spec-frontmatter-reader",
  "common: .orch/specs/spec-common.md",
  "paths:",
  "  - skills/orch/scripts/lib/spec-frontmatter.ts",
  "worker:",
  "  agent: codex",
  "  model: gpt-6.2-sol",
  "  effort: low",
  "  row: impl-planned",
  "  reason: 계획서가 수정 위치와 검증 명령을 정했다",
  "board:",
  "  id: spec-frontmatter",
  "loop:",
  "  spec: docs/features/orch/spec-frontmatter/spec.md",
  "  stages: implementation 1/3 verify",
  "permissions: [push, pr-create]",
  "pr_base: main",
]
const BODY = ["# 공용 판독기를 둔다", "", "## 할 일", "", "1. 판독기를 만든다.", ""]

function doc(head: string[] = HEAD, body: string[] = BODY): string {
  return [...head, "---", ...body].join("\n")
}

function errorsOf(text: string) {
  const read = readSpecFrontmatter(text)
  assert.equal(read.format, "invalid", JSON.stringify(read))
  return read.format === "invalid" ? read.errors : []
}

function withLine(head: string[], at: number, ...lines: string[]): string[] {
  return [...head.slice(0, at), ...lines, ...head.slice(at)]
}

describe("명령에서 읽는 값", () => {
  const rowField = HEAD.indexOf("  id: spec-frontmatter") + 1
  test("YAML에 PR 줄 번호를 쓰면 해당 값과 지시서 줄 번호를 읽는다", () => {
    const input = doc(withLine(HEAD, rowField, "  pr_row: 2"))
    assert.deepEqual(prRowLine(input), { text: "2", line: rowField + 1 })
  })

  for (const [name, value] of [
    ["영", "0"],
    ["문자열", '"2"'],
    ["소수 표기", "2.0"],
    ["16진 표기", "0x2"],
  ]) {
    test(`YAML PR 줄 번호를 ${name}로 쓰면 해당 칸에서 거절한다`, () => {
      const input = doc(withLine(HEAD, rowField, `  pr_row: ${value}`))
      assert.ok(errorsOf(input).some((error) => error.line === rowField + 1 && error.message.includes("board.pr_row")))
    })
  }

  test("공개용 칸은 글과 끝나는 조건을 함께 적은 것만 읽고, 하나가 빠지거나 비면 그 칸에서 거절한다", () => {
    const read = readSpecFrontmatter(doc([...HEAD, "public:", "  summary: 저장이 멈추지 않는다.", "  done: [큰 파일도 저장된다]"]))
    assert.deepEqual(read.format === "frontmatter" && read.meta.public, { summary: "저장이 멈추지 않는다.", done: ["큰 파일도 저장된다"] })
    for (const lines of [
      [],
      ["  summary:", "  done:"],
      ['  summary: "  "', '  done: [""]'],
      ["  summary: 글"],
      ["  done: [조건]"],
      ['  summary: ""', "  done: [조건]"],
      ["  summary: 글", "  done: []"],
      ["  summary: 글", "  done: [조건]", "  note: 메모"],
    ])
      assert.ok(
        errorsOf(doc([...HEAD, "public:", ...lines])).some((error) => error.line > HEAD.length && error.message.includes("public")),
        lines.join(" "),
      )
  })

  test("옛 변환기가 YAML 본문에 남긴 PR 줄도 계속 읽는다", () => {
    const body = [BODY[0], "PR 줄: 2", ...BODY.slice(1)]
    assert.deepEqual(prRowLine(doc(HEAD, body)), { text: "2", line: HEAD.length + 3 })
  })

  test("시작과 보드는 같은 YAML 브랜치, 에이전트, 기능 단계를 읽는다", () => {
    const input = doc()
    const branch = "feat/spec-frontmatter-reader"
    assert.deepEqual(branchesOf(input), [branch])
    assert.deepEqual(launchBranch(input), { branch })
    assert.equal(selectionsOf(input)[0]?.agent, "codex")
    assert.equal(boardIdOf(input)?.id, "spec-frontmatter")
    assert.equal(featureSpecOf(input), "docs/features/orch/spec-frontmatter/spec.md")
    assert.deepEqual(featureStagesOf(input), [{ name: "implementation", part: 1, total: 3 }, { name: "verify" }])
  })

  test("push만 허락하면 시작 메시지에도 push만 싣고 PR 없는 일로 판정한다", () => {
    const input = doc(HEAD.filter((line) => !line.startsWith("pr_base")).map((line) => (line.startsWith("permissions:") ? "permissions: [push]" : line)))
    const instruction = specInstruction("/spec.md", input, true)
    assert.match(instruction, /사용자가 다음 동작을 허락했다\. 이 작업 브랜치의 push/)
    assert.doesNotMatch(instruction, /PR 생성|재실행|댓글/)
    assert.equal(prDecisionOf(input).decision, "no-pr")
  })

  test("옛 보류 칸이 있는 지시서는 브랜치를 연결하고 손상된 지시서는 건너뛴다", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "spec-targets-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const old = doc([...HEAD, "merge: { hold: 배포 확인 중 }"])
    writeFileSync(join(dir, "spec-hold.md"), old)
    writeFileSync(join(dir, "spec-mixed.md"), doc(HEAD, [...BODY, "허락: PR 생성 허락"]))
    const { targets } = specTargets(dir, [{ run: "run-1", specsDir: dir }])
    assert.deepEqual([...targets], [["feat/spec-frontmatter-reader", { run: "run-1", text: old }]])
  })

  test("번호 예약 결과를 기록해도 BOM과 CRLF가 있는 Markdown 본문이 그대로 남는다", () => {
    const request = { kind: "adr", module: "docs", name: "지시서 예약" } as const
    const input = "\uFEFF" + doc([...HEAD, "reserve:", "  requests: [{kind: adr, module: docs, name: 지시서 예약}]"]).replaceAll("\n", "\r\n")
    const reserved = { ...request, label: "ADR-042", path: "docs/adr/042-reserve.md" }
    assert.deepEqual(reserveRequestsOf(input), { requests: [request], problems: [] })
    const updated = withReservedBlock(input, [reserved])
    assert.ok(updated.startsWith("\uFEFF---\r\n"))
    assert.ok(updated.endsWith(BODY.join("\r\n")))
    const checked = readSpecFrontmatter(updated)
    assert.equal(checked.format, "frontmatter")
    if (checked.format === "frontmatter") assert.deepEqual(checked.meta.reserve?.results, [reserved])
    assert.equal(withReservedBlock(updated, [reserved]), updated)
    assert.equal(withReservedBlock(updated, []), updated)
  })
})

describe("작업에 배정하는 파일 위치", () => {
  test("같은 PR의 계획과 넘길 계획에 각각 저장 위치를 안내한다", () => {
    const same = artifactInstruction(doc(), "/repo", "/worker/worktree-a", "my-board")
    assert.match(same, /orch paths tmp.*pr-body-worktree-a\.md/)
    assert.match(same, /data\/my-board\//)
    assert.match(same, /docs\/features\/orch\/spec-frontmatter\/tasks\/spec-frontmatter-reader\/\x60/)
    assert.match(same, /PR을 열기 전에 이 계획 폴더를 지우고 plan 스킬의 \x60scripts\/plan_folders\.ts --base <기준 브랜치>\x60/)
    const planOnly = withLine(HEAD, HEAD.indexOf("  stages: implementation 1/3 verify"), "  plan_handoff: true")
    const shared = artifactInstruction(doc(planOnly), "/repo", "/other/worktree-b", "my-board")
    assert.match(shared, /orch paths tmp.*pr-body-worktree-b\.md/)
    assert.match(shared, /data\/my-board\/.*다음 작업에 넘길 계획.*plan\/spec-frontmatter-reader\//)
    assert.doesNotMatch(shared, /tasks\//)
    assert.doesNotMatch(shared, /plan_folders/)
    const withoutBoard = HEAD.map((line) => (line.startsWith("  id:") ? "  none: 잠깐 확인" : line))
    assert.doesNotMatch(artifactInstruction(doc(withoutBoard), "/repo", "/other/worktree-b", null), /data\//)
  })

  test("넘겨받은 계획 폴더가 없으면 그 폴더를 안내하지 않는다", () => {
    const repo = mkdtempSync(join(tmpdir(), "artifact-plan-"))
    const saved = process.env.ORCH_DIR
    delete process.env.ORCH_DIR
    try {
      assert.doesNotMatch(artifactInstruction(doc(), repo, "/worker/worktree-a", "my-board"), /넘겨받은 계획/)
      mkdirSync(join(repo, ".orch", "data", "my-board", "plan"), { recursive: true })
      assert.match(artifactInstruction(doc(), repo, "/worker/worktree-a", "my-board"), /넘겨받은 계획은 \x60orch paths root\x60 아래 \x60data\/my-board\/plan\/\x60에서 읽는다/)
    } finally {
      if (saved === undefined) delete process.env.ORCH_DIR
      else process.env.ORCH_DIR = saved
      rmSync(repo, { recursive: true, force: true })
    }
  })

  test("출력 위치를 직접 정하면 새 지시서만 막고 읽기와 예시는 허용한다", () => {
    const readOnly = [
      ...BODY,
      "- `.orch/data/old/plan/a.md`를 읽는다.",
      "- `docs/features/x/tasks/plan1/`은 그대로 두고 결과를 검증한다.",
      "- 기존 계획은 `docs/features/x/tasks/p/` 에 둔 것을 읽는다.",
      "- 계획을 따라 재시도 코드를 `src/net/client.ts` 에 넣는다.",
      "- 계획은 phase 순서로 진행하고 새 함수는 `lib/util.ts` 에 둔다.",
      "- PR 본문에 적을 요약은 짧게 하고, 테스트는 `tests/a.spec.ts` 에 쓴다.",
      "- PR 본문 요약을 쓰고 변경 내역은 `CHANGELOG.md` 에 기록한다.",
      "- `PR 본문은 $TMPDIR/body.md 에 쓴다`처럼 적지 않는다.",
      "- “PR 본문은 $TMPDIR/body.md 에 쓴다”처럼 적지 않는다.",
      "- PR 본문에 쓴다: 변경 요약과 `README.md` 링크.",
      "- PR 본문은 `pr-body-now.md`에 쓰지 않는다.",
      "> PR 본문을 `pr-body-ex.md`에 쓴다.",
      "```md",
      "PR 본문은 `pr-body-ex.md`에 쓴다.",
      "```",
    ]
    assert.doesNotThrow(() => specInstruction("/spec.md", doc(HEAD, readOnly), true))
    const output = "- PR 본문은 `pr-body-new.md`에 쓴다."
    for (const line of [
      output,
      "- 계획을 tasks/next/에 둔다.",
      "- 계획은 tasks/next/ 에 둔다.",
      "- 계획 폴더 경로: docs/features/a/tasks/p/",
      "- PR 본문은 `pr-body-new.md`에 쓴다.",
      "- PR 본문은 `$TMPDIR/pr.md`에 쓴다.",
      "- 자료 폴더는 `.orch/data/project/`에 남긴다.",
    ]) {
      const input = doc(HEAD, [...readOnly, line])
      assert.throws(() => specInstruction("/spec.md", input, true), new RegExp(`/spec.md:${input.split("\n").length}: 작업 경로`))
    }
    const legacy = `허락: 없음.\n${output}`
    const document = readSpecFrontmatter(legacy)
    assert.notEqual(document.format, "invalid")
    if (document.format !== "invalid")
      assert.deepEqual(
        specOutputPaths(document).map((finding) => finding.line),
        [2],
      )
    assert.doesNotThrow(() => specInstruction("/legacy.md", legacy, true))
  })

  test("출력 위치에 쓰지 않는다는 부정문은 막지 않고 부정이 빠진 같은 문장은 막는다", () => {
    const cases = [
      ["- PR 본문은 pr-body-x.md 에 쓰지 않는다.", "- PR 본문은 pr-body-x.md 에 쓴다."],
      ["- 계획은 `.orch/data/foo/plan` 에 두지 않는다.", "- 계획은 `.orch/data/foo/plan` 에 둔다."],
      ["- PR 본문은 pr-body-x.md 에 쓰지 말라.", "- PR 본문은 pr-body-x.md 에 써라."],
      ["- 결과는 --output pr-body.md 로 쓰지 않는다.", "- 결과는 --output pr-body.md 로 쓴다."],
      ["- 임시 파일은 $TMPDIR 에 두지 않는다.", "- 임시 파일은 $TMPDIR 에 둔다."],
      ["- PR 본문 경로: pr-body-x.md 에 쓰지 않는다.", "- PR 본문 경로: pr-body-x.md"],
      ["- PR 본문은 pr-body-x.md 에 쓰지 않는다. 대신 요약만 남긴다.", "- PR 본문은 pr-body-x.md 에 쓰지 않고 out.md 에 쓴다."],
      ["- 계획은 `.orch/data/a/plan` 에 두지 말고 그대로 읽는다.", "- PR 본문은 pr-body-x.md 에 쓰지 말고 notes/out.md 로 남긴다."],
    ]
    for (const [negated, positive] of cases) {
      assert.doesNotThrow(() => specInstruction("/spec.md", doc(HEAD, [...BODY, negated]), true), negated)
      const input = doc(HEAD, [...BODY, positive])
      assert.throws(() => specInstruction("/spec.md", input, true), new RegExp(`/spec.md:${input.split("\n").length}: 작업 경로`), positive)
    }
  })
})

describe("형식 구분", () => {
  test("유효한 YAML 은 값과 본문을 나누고 제목을 읽는다", () => {
    const read = readSpecFrontmatter(doc())
    assert.equal(read.format, "frontmatter")
    if (read.format !== "frontmatter") return
    assert.equal(read.meta.branch, "feat/spec-frontmatter-reader")
    assert.deepEqual(read.meta.permissions, ["push", "pr-create"])
    assert.equal(read.meta.loop.stages, "implementation 1/3 verify")
    assert.equal(read.title, "공용 판독기를 둔다")
    assert.equal(read.body, BODY.join("\n"))
    assert.equal(read.bodyLine, HEAD.length + 2)
  })

  test("시작 구분자가 없으면 기존 형식이고 원문을 그대로 돌려준다", () => {
    const legacy = "# 제목\n\n브랜치: `feat/x`\n허락: push 까지만 한다.\n"
    assert.deepEqual(readSpecFrontmatter(legacy), { format: "legacy", text: legacy })
  })

  test("BOM 과 CRLF 를 받고 마지막 줄 값에 \\r 이 붙지 않는다", () => {
    for (const last of ["permissions: [push]", "permissions:\n  - push"]) {
      const head = HEAD.filter((line) => !line.startsWith("pr_base") && !line.startsWith("permissions"))
      const read = readSpecFrontmatter("﻿" + doc([...head, last]).replaceAll("\n", "\r\n"))
      assert.equal(read.format, "frontmatter", JSON.stringify(read))
      if (read.format !== "frontmatter") continue
      assert.deepEqual(read.meta.permissions, ["push"])
      assert.equal(read.title, "공용 판독기를 둔다")
    }
  })

  test("CRLF 문서의 오류도 원본 줄을 가리킨다", () => {
    const errors = errorsOf(doc(withLine(HEAD, 3, "brnach: feat/x")).replaceAll("\n", "\r\n"))
    assert.deepEqual(errors, [{ line: 4, message: "알 수 없는 키 `brnach`" }])
  })

  test("BOM 뒤에 YAML 이 없으면 기존 형식이다", () => {
    assert.equal(readSpecFrontmatter("﻿# 제목\n").format, "legacy")
  })
})

describe("허락 목록", () => {
  test("빈 목록은 어떤 외부 쓰기도 허락하지 않는다", () => {
    const head = HEAD.filter((line) => !line.startsWith("pr_base")).map((line) => (line.startsWith("permissions") ? "permissions: []" : line))
    const read = readSpecFrontmatter(doc(head))
    assert.equal(read.format, "frontmatter")
    if (read.format !== "frontmatter") return
    for (const action of ["push", "pr-create", "pr-ready", "ci-rerun", "review-comment", "pr-comment"] as const) assert.equal(allows(read.meta, action), false)
  })

  test("PR 생성만 허락하면 push 와 재실행은 허락하지 않는다", () => {
    const head = HEAD.map((line) => (line.startsWith("permissions") ? "permissions: [pr-create]" : line))
    const read = readSpecFrontmatter(doc(head))
    assert.equal(read.format, "frontmatter")
    if (read.format !== "frontmatter") return
    assert.equal(allows(read.meta, "pr-create"), true)
    assert.equal(allows(read.meta, "push"), false)
    assert.equal(allows(read.meta, "ci-rerun"), false)
  })

  test("허락 목록이 빠지면 오류다", () => {
    const head = HEAD.filter((line) => !line.startsWith("permissions") && !line.startsWith("pr_base"))
    assert.match(errorsOf(doc(head))[0].message, /permissions/)
  })

  test("겹친 허락은 그 줄을 가리킨다", () => {
    const head = HEAD.filter((line) => !line.startsWith("pr_base")).map((line) => (line.startsWith("permissions") ? "permissions:\n  - push\n  - push" : line))
    const errors = errorsOf(doc(head.join("\n").split("\n")))
    assert.deepEqual(
      errors.map((e) => e.line),
      [HEAD.indexOf("permissions: [push, pr-create]") + 3],
    )
    assert.match(errors[0].message, /겹친다/)
  })

  test("모르는 허락 값은 오류다", () => {
    const head = HEAD.map((line) => (line.startsWith("permissions") ? "permissions: [push, merge]" : line))
    const errors = errorsOf(doc(head))
    assert.equal(errors[0].line, HEAD.findIndex((line) => line.startsWith("permissions")) + 1)
    assert.match(errors[0].message, /permissions\.1/)
  })
})

describe("Draft 보류와 Ready 전환", () => {
  function withoutBase(head: string[]): string[] {
    return head.filter((line) => !line.startsWith("pr_base"))
  }

  test("merge.hold 가 남은 프론트매터도 읽을 수 있다", () => {
    const head = withoutBase(HEAD).map((line) => (line.startsWith("permissions") ? "permissions: [push]" : line))
    const draft = doc([...head, "merge: {draft: 배포 확인, hold: 옛 이유}"])
    const legacy = doc([...head, "merge: {hold: 옛 이유}"])
    assert.equal(readSpecFrontmatter(draft).format, "frontmatter")
    assert.equal(readSpecFrontmatter(legacy).format, "frontmatter")
  })

  test("pr-ready 허락은 시작 메시지에 Ready 전환을 싣는다", () => {
    const head = HEAD.map((line) => (line.startsWith("permissions") ? "permissions: [push, pr-create, pr-ready]" : line))
    const input = doc([...head, "merge:", "  draft: 배포 확인", "  ready_when: 배포 댓글"])
    const instruction = specInstruction("/spec.md", input, true)
    assert.match(instruction, /이 작업의 PR 생성\(base main\)과 그 PR 본문 수정/)
    assert.match(instruction, /이 작업의 PR Ready 전환/)
    assert.doesNotMatch(instruction, /재실행|댓글/)
  })

  test("merge.ready_when 만 있으면 merge.draft 칸에서 거절한다", () => {
    const head = withoutBase(HEAD).map((line) => (line.startsWith("permissions") ? "permissions: [push]" : line))
    const input = doc([...head, "merge:", "  ready_when: 배포 댓글"])
    const errors = errorsOf(input)
    assert.equal(errors.length, 1)
    assert.equal(errors[0].line, input.split("\n").findIndex((line) => line.includes("ready_when")) + 1)
    assert.match(errors[0].message, /`merge\.ready_when` 은 `merge\.draft` 가 있을 때만 적는다/)
  })

  test("독립 검증이 필요한 이유는 work 와 pr 지시서에서만 받고, 빈 이유는 거절한다", () => {
    assert.equal(readSpecFrontmatter(workSpec("feat/x", "권한을 바꾼다")).format, "frontmatter")
    assert.equal(readSpecFrontmatter(workSpec("feat/x", "권한을 바꾼다", "pr: 7")).format, "frontmatter")
    assert.match(errorsOf(workSpec("feat/x", '""'))[0].message, /merge\.verification/)
    for (const kind of ["verify", "review"]) {
      const input = verifySpec("pr: 7").replace("kind: verify", `kind: ${kind}`).replace("permissions: []", "merge: {verification: 이유}\npermissions: []")
      assert.match(errorsOf(input)[0].message, /work 와 pr 지시서에만/, kind)
    }
  })

  // 클라우드 작업의 지시서. merge 칸은 그대로 적는다
  const cloudWork = (cloud: string | null, merge: string | null) =>
    workSpec("feat/x", null).replace("permissions: []", [...(cloud ? [`cloud: ${cloud}`] : []), ...(merge ? [`merge: ${merge}`] : []), "permissions: []"].join("\n"))

  test("독립 검증이 필요 없는 이유는 클라우드에서만 시작하는 지시서에서만 받는다", () => {
    const read = readSpecFrontmatter(cloudWork("only", "{no_verification: 문서만 고친다}"))
    assert.equal(read.format === "frontmatter" && read.meta.merge?.no_verification, "문서만 고친다")
    for (const cloud of ["true", null]) {
      const input = cloudWork(cloud, "{no_verification: 문서만 고친다}")
      const [error, ...rest] = errorsOf(input)
      assert.deepEqual(rest, [])
      assert.match(error.message, /`cloud: only` 인 지시서에만/)
      assert.equal(error.line, input.split("\n").findIndex((line) => line.startsWith("merge:")) + 1)
    }
  })

  test("독립 검증이 필요한 이유와 필요 없는 이유를 함께 적거나 이유가 비면 거절한다", () => {
    const both = errorsOf(cloudWork("only", "{verification: 권한을 바꾼다, no_verification: 문서만 고친다}"))
    assert.equal(both.length, 1)
    assert.match(both[0].message, /함께 적지 않는다/)
    for (const empty of ['""', '"  "', ""]) assert.match(errorsOf(cloudWork("only", `{no_verification: ${empty}}`))[0].message, /merge\.no_verification/)
  })

  test("두 칸이 모두 없는 클라우드 지시서에만 자동 머지되지 않는다는 것과 적는 방법을 한 줄로 알린다", () => {
    const notice = (cloud: string | null, merge: string | null) => {
      const read = readSpecFrontmatter(cloudWork(cloud, merge))
      assert.equal(read.format, "frontmatter", "막지 않는다")
      return read.format === "frontmatter" ? verificationChoiceNotice(read.meta) : null
    }
    for (const merge of [null, "{draft: 배포 확인}"])
      assert.match(notice("only", merge) ?? "", /자동 머지되지 않는다.*`merge\.no_verification` 에 이유를.*필요하면 `merge\.verification` 에 이유를[^\n]*$/)
    assert.match(notice("true", null) ?? "", /클라우드에서 시작하면.*`cloud: only` 로 바꾸고 `merge\.no_verification`/)
    assert.deepEqual([notice("only", "{no_verification: 문서만 고친다}"), notice("only", "{verification: 권한을 바꾼다}"), notice(null, null)], [null, null, null])
  })

  test("pr-ready 만 있으면 그 허락 줄에서 거절한다", () => {
    const head = withoutBase(HEAD).map((line) => (line.startsWith("permissions") ? "permissions: [push, pr-ready]" : line))
    const input = doc(head)
    const errors = errorsOf(input)
    assert.equal(errors.length, 1)
    assert.equal(errors[0].line, input.split("\n").findIndex((line) => line.startsWith("permissions")) + 1)
    assert.match(errors[0].message, /`pr-ready` 는 `merge\.ready_when` 이 있을 때만 적는다/)
  })
})

describe("YAML 오류와 줄 번호", () => {
  test("닫는 줄이 없으면 기존 형식으로 읽지 않고 오류다", () => {
    assert.deepEqual(errorsOf(HEAD.join("\n") + "\n# 제목\n"), [{ line: 1, message: "프론트매터를 닫는 `---` 줄이 없다" }])
  })

  test("중복 키는 원본 줄을 가리킨다", () => {
    const errors = errorsOf(doc(withLine(HEAD, 4, "branch: other")))
    assert.equal(errors[0].line, 5)
    assert.match(errors[0].message, /DUPLICATE_KEY/)
  })

  test("알 수 없는 키는 그 키의 줄을 가리킨다", () => {
    const errors = errorsOf(doc(withLine(HEAD, 3, "brnach: feat/x")))
    assert.deepEqual(errors, [{ line: 4, message: "알 수 없는 키 `brnach`" }])
  })

  test("중첩된 알 수 없는 키와 잘못된 값도 줄을 가리킨다", () => {
    const at = HEAD.indexOf("  effort: low")
    const errors = errorsOf(
      doc(
        withLine(
          HEAD.map((line) => (line === "  effort: low" ? "  effort: 3" : line)),
          at + 1,
          "  efort: low",
        ),
      ),
    )
    assert.deepEqual(
      errors.map((e) => e.line),
      [at + 1, at + 2],
    )
    assert.match(errors[0].message, /worker\.effort/)
    assert.equal(errors[1].message, "알 수 없는 키 `worker.efort`")
  })

  test("깨진 YAML 은 오류이고 원본 줄을 붙인다", () => {
    const errors = errorsOf(doc(withLine(HEAD, 3, "paths: [a,")))
    assert.ok(errors.every((e) => e.line >= 4 && e.line <= HEAD.length))
    assert.match(errors[0].message, /^YAML /)
    // 닫히지 않은 따옴표처럼 판독기가 문서 끝에서 알아채는 오류는 끝 줄을 가리킨다. 그래도 프론트매터 안의 줄이다
    assert.ok(errorsOf(doc(withLine(HEAD, 3, 'paths: "a'))).every((e) => e.line >= 4 && e.line <= HEAD.length + 1))
  })

  test("정수 칸은 10진 표기만 받는다", () => {
    const version = errorsOf(doc(HEAD.map((line) => (line === "version: 1" ? "version: 1.0" : line))))
    assert.deepEqual(
      version.map((e) => e.line),
      [2],
    )
    const pr = errorsOf(doc([...HEAD.map((line) => (line === "kind: work" ? "kind: pr" : line)), "pr: 0x10"]))
    assert.deepEqual(
      pr.map((e) => e.line),
      [HEAD.length + 1],
    )
  })

  test("git 이 받지 않는 브랜치 이름은 오류다", () => {
    for (const name of ["feat/../x", "feat/x.lock", '"-x"', "feat/x/", "a@{b", "a/.b", "feat/x.", "feat//x", "feat/x.lock/child", "/feat/x", '"@"']) {
      const errors = errorsOf(doc(HEAD.map((line) => (line.startsWith("branch") ? `branch: ${name}` : line))))
      assert.equal(errors[0].line, 4, name)
    }
  })

  test("값 오류와 옛 실행 줄을 한 번에 낸다", () => {
    const errors = errorsOf(doc(withLine(HEAD, 3, "brnach: feat/x"), [...BODY, "허락: push 까지만 한다."]))
    assert.deepEqual(
      errors.map((e) => e.line),
      [4, HEAD.length + 2 + BODY.length + 1],
    )
  })

  test("앵커, 별칭, 태그, 버전 지시문을 받지 않는다", () => {
    const anchor = errorsOf(doc(HEAD.map((line) => (line === "version: 1" ? "version: &v 1" : line))))
    assert.match(anchor[0].message, /앵커/)
    const alias = errorsOf(doc([...HEAD.map((line) => (line === "version: 1" ? "version: &v 1" : line)), "pr: *v"]))
    assert.ok(alias.some((e) => /별칭/.test(e.message) && e.line === HEAD.length + 1))
    const custom = errorsOf(doc(HEAD.map((line) => (line === "kind: work" ? "kind: !kind work" : line))))
    assert.ok(custom.some((e) => /태그/.test(e.message) && e.line === 3))
    const standard = errorsOf(doc(HEAD.map((line) => (line === "kind: work" ? "kind: !!str work" : line))))
    assert.ok(standard.some((e) => /태그/.test(e.message)))
    const directive = errorsOf(doc(withLine(HEAD, 1, "%YAML 1.1")))
    assert.equal(directive[0].line, 2)
  })

  test("매핑이 아니면 오류다", () => {
    assert.match(errorsOf("---\n- a\n---\n# 제목\n")[0].message, /매핑/)
    assert.match(errorsOf("---\n---\n# 제목\n")[0].message, /매핑/)
  })
})

describe("유형별 값", () => {
  test("work 지시서에 브랜치가 없으면 오류다", () => {
    const errors = errorsOf(doc(HEAD.filter((line) => !line.startsWith("branch"))))
    assert.match(errors[0].message, /`branch`/)
  })

  test("review 지시서는 PR 번호가 필요하다", () => {
    const head = HEAD.map((line) => (line === "kind: work" ? "kind: review" : line))
    assert.match(errorsOf(doc(head))[0].message, /`pr`/)
    assert.equal(readSpecFrontmatter(doc([...head, "pr: 812"])).format, "frontmatter")
  })

  test("보드 연결은 셋 가운데 하나만 받고 자동 단계는 기존 항목이 필요하다", () => {
    const both = errorsOf(doc(withLine(HEAD, HEAD.indexOf("  id: spec-frontmatter") + 1, "  new: true")))
    assert.match(both[0].message, /하나만/)
    const step = HEAD.map((line) => (line === "  id: spec-frontmatter" ? "  none: 보드에 올리지 않는다\n  step: 2" : line))
    assert.ok(errorsOf(doc(step.join("\n").split("\n"))).some((e) => /board\.id/.test(e.message)))
  })

  test("기능 단계 값은 기존 단계 판독으로 검사한다", () => {
    const head = HEAD.map((line) => (line.includes("stages:") ? "  stages: verify implementation" : line))
    const errors = errorsOf(doc(head))
    assert.equal(errors[0].line, HEAD.findIndex((line) => line.includes("stages:")) + 1)
    assert.match(errors[0].message, /기능 단계/)
  })

  test("PR 생성 허락 없이 pr_base 를 적으면 오류다", () => {
    const head = HEAD.map((line) => (line.startsWith("permissions") ? "permissions: [push]" : line))
    assert.match(errorsOf(doc(head))[0].message, /pr_base/)
  })

  test("push 나 PR 생성 허락이 없는 work 지시서는 paths 없이 읽고, 허락이 있으면 paths 가 필요하다", () => {
    const noPaths = HEAD.filter((line) => !line.startsWith("paths") && !line.startsWith("  - skills/"))
    const readOnly = noPaths.filter((line) => !line.startsWith("pr_base")).map((line) => (line.startsWith("permissions") ? "permissions: []" : line))
    assert.equal(readSpecFrontmatter(doc(readOnly)).format, "frontmatter", "파일을 고치지 않는 리뷰 지시서는 담당 경로가 없다")
    assert.match(errorsOf(doc(noPaths))[0].message, /`paths`/)
    const pushOnly = readOnly.map((line) => (line.startsWith("permissions") ? "permissions: [push]" : line))
    assert.match(errorsOf(doc(pushOnly))[0].message, /`paths`/)
  })

  test("번호 예약 결과는 요청과 맞아야 한다", () => {
    const reserve = ["reserve:", "  requests:", "    - { kind: adr, module: docs, name: spec frontmatter }", "  results:"]
    const ok = readSpecFrontmatter(doc([...HEAD, ...reserve, "    - { kind: adr, module: docs, name: spec frontmatter, label: ADR-050, path: docs/adr/050.md }"]))
    assert.equal(ok.format, "frontmatter")
    const bad = errorsOf(doc([...HEAD, ...reserve, "    - { kind: sql, module: docs, name: other, label: V3, path: db/V3.sql }"]))
    assert.equal(bad[0].line, HEAD.length + reserve.length + 1)
  })
})

describe("experiment 칸", () => {
  const LEGACY = "experiment: compare-design-1. 후보: `claude` `claude-opus-5-5` effort `high` / `codex` `gpt-6.2-sol` effort `medium`."
  const FIELD = [
    "experiment:",
    "  name: compare-design-1",
    "  candidates:",
    "    - { agent: claude, model: claude-opus-5-5, effort: high }",
    "    - { agent: codex, model: gpt-6.2-sol, effort: medium }",
  ]

  test("새 형식의 experiment 칸은 줄 형식 experiment 줄과 같은 이름과 후보로 읽힌다", () => {
    const legacy = experimentOf(`# 비교\n${LEGACY}\n`)
    const read = experimentOf(doc([...HEAD, ...FIELD]))
    assert.ok(legacy && read, "두 형식 모두 실험으로 읽혀야 한다")
    assert.deepEqual({ ...read, no: 0 }, { ...legacy, no: 0 })
    assert.deepEqual(read.problems, [])
    assert.equal(read.no, HEAD.length + 2, "줄 번호는 원본 파일에서 experiment 값이 시작하는 줄이다")
    assert.equal(experimentOf(doc()), null, "칸이 없으면 실험이 아니다")
  })

  test("experiment 이름 형식, 후보 수, 겹친 후보는 그 줄 번호와 함께 오류다", () => {
    const name = errorsOf(doc([...HEAD, ...FIELD.map((line) => line.replace("compare-design-1", "-bad name"))]))
    assert.equal(name[0].line, HEAD.length + 2)
    const one = errorsOf(doc([...HEAD, ...FIELD.slice(0, 4)]))
    assert.ok(
      one.some((e) => /candidates/.test(e.message)),
      JSON.stringify(one),
    )
    const twice = errorsOf(doc([...HEAD, ...FIELD.slice(0, 4), FIELD[3]]))
    assert.ok(
      twice.some((e) => /겹친다/.test(e.message) && e.line === HEAD.length + 5),
      JSON.stringify(twice),
    )
    const stray = errorsOf(doc([...HEAD, ...FIELD, "  note: x"]))
    assert.match(stray[0].message, /experiment\.note/)
  })

  test("새로 띄우는 지시서의 experiment 칸은 줄 형식처럼 거절하고 이어 띄우기에서는 받는다", () => {
    const text = doc([...HEAD, ...FIELD])
    assert.ok(
      selectionVerdict(text, ".").some((e) => /experiment/.test(e)),
      "새 지시서는 비교 실험을 쓰지 않는다",
    )
    assert.ok(!selectionVerdict(text, ".", { continuation: true }).some((e) => /experiment/.test(e)), "옮긴 옛 실험 지시서는 이어 띄운다")
    assert.ok(!selectionVerdict(doc(), ".").some((e) => /experiment/.test(e)))
  })
})

describe("옛 실행 줄", () => {
  test("본문의 옛 실행 줄은 줄마다 오류다", () => {
    const body = ["# 제목", "", "허락: push 까지만 한다.", "- **브랜치:** `feat/x`", "머지 보류: #1 배포 뒤", "", "## 할 일", "", "루프 없이: 작은 수정", ""]
    const errors = errorsOf(doc(HEAD, body))
    const start = HEAD.length + 2
    assert.deepEqual(
      errors.map((e) => e.line),
      [start + 2, start + 3, start + 8],
    )
  })

  // 기존 판독기가 실행 값으로 읽는 꼴을 하나씩 둔다. 기존 판독기의 인식 범위가 바뀌면 이 표도 함께 고친다
  const ANYWHERE = [
    "브랜치: `feat/x`",
    "- **허락:** push 까지만 한다.",
    "worker 선택: `codex` `m` effort `low`. 행: impl. 이유: x.",
    "담당: 아래 경로 `src/a/**`",
    "번호 예약: adr docs name",
    "experiment: x. 후보: `a` `b` effort `c` / `d` `e` effort `f`",
    "- **experiment:** old",
    "리뷰 PR: #812",
    "검증 대상: `feat/x`",
    "보드 항목 id: other",
    "머지는 사람이 한다.",
    "- 머지하지 않는다.",
  ]
  const HEAD_ONLY = ["보드 항목: 새로", "보드 항목 없음: 이유", "worker 역할: 검증", "자동 진행 단계: 2", "중간 과정: #12", "기능 단계: verify"]

  test("본문 전체에서 읽는 옛 줄은 할 일 절 아래에서도 잡는다", () => {
    for (const line of ANYWHERE) {
      const errors = errorsOf(doc(HEAD, ["# 제목", "", "## 할 일", "", "1. x", line]))
      assert.deepEqual(
        errors.map((e) => e.line),
        [HEAD.length + 7],
        line,
      )
    }
  })

  test("머리 전용 옛 줄은 첫 절 앞에서 잡고 뒤에서는 두지 않는다", () => {
    for (const line of HEAD_ONLY) {
      assert.deepEqual(
        errorsOf(doc(HEAD, ["# 제목", line, "## 배경", ""])).map((e) => e.line),
        [HEAD.length + 3],
        line,
      )
      assert.equal(readSpecFrontmatter(doc(HEAD, ["# 제목", "## 배경", line, ""])).format, "frontmatter", line)
    }
  })

  test("머리 전용 줄은 첫 절 앞에서만 본다", () => {
    const head = doc(HEAD, ["# 제목", "보드 항목 id: x", "## 배경", "기능 단계: verify", ""])
    assert.deepEqual(
      errorsOf(head).map((e) => e.line),
      [HEAD.length + 3],
    )
  })

  test("코드 블록, 인용, 일반 문장 속 낱말은 실행 값으로 읽지 않는다", () => {
    const body = [
      "# 제목",
      "",
      "> 허락: push 와 PR 생성은 사용자가 허락했다.",
      "",
      "```md",
      "브랜치: `feat/x`",
      "머지 보류: 예시",
      "```",
      "",
      "예전에는 허락: 줄과 머지 보류: 줄을 본문에 적었다.",
      "",
      "## 할 일",
      "",
      "1. 판독기를 만든다.",
    ]
    assert.equal(readSpecFrontmatter(doc(HEAD, body)).format, "frontmatter")
  })
})

describe("받은 지시서 경로", () => {
  const commonFile = "/tmp/receiver/.orch/specs/spec-common.md"
  const repoRoot = "/tmp/receiver-repo"
  const minimal = (board: string, common: string, body = "본문이다.\n") =>
    [
      "---",
      "version: 1",
      "kind: work",
      "branch: fix/small",
      `common: ${common}`,
      "worker: {agent: claude, model: claude-opus-5-5, effort: medium, row: impl-explore, reason: 테스트}",
      board,
      "loop: {none: 테스트}",
      "permissions: []",
      "---",
      body,
    ].join("\n")
  const quoted = (value: string) => JSON.stringify(value)

  test("보드 항목과 절대 경로 공통 지시서를 받는 쪽에 맞추고 본문은 둔다", () => {
    const sender = "/Users/sender/repo/.orch/specs/spec-common.md"
    const text = minimal("board: {id: feat-a, step: 2}", sender, "본문에 구분 줄은 없다.\n")
    const saved = retargetReceivedSpec(text, "issue-7", commonFile, repoRoot)
    const read = readSpecFrontmatter(saved)
    assert.equal(read.format, "frontmatter", saved)
    if (read.format !== "frontmatter") return
    assert.equal(read.meta.board.id, "issue-7")
    assert.equal(read.meta.board.step, 2)
    assert.equal(read.meta.board.new, undefined)
    assert.equal(read.meta.common, commonFile)
    assert.match(read.body, /본문에 구분 줄은 없다/)
    assert.equal(saved.includes(sender), false)
    assert.equal(saved.includes("feat-a"), false)
  })

  test("board.new 는 받은 항목 id 로 바꾸고 홈 경로 공통 지시서도 바꾼다", () => {
    const saved = retargetReceivedSpec(minimal("board: {new: true}", "~/sender/.orch/specs/spec-common.md"), "issue-7", commonFile, repoRoot)
    const read = readSpecFrontmatter(saved)
    assert.equal(read.format, "frontmatter", saved)
    if (read.format !== "frontmatter") return
    assert.equal(read.meta.board.id, "issue-7")
    assert.equal(read.meta.board.new, undefined)
    assert.equal(read.meta.common, commonFile)
  })

  test("PR 줄만 지워도 보드 항목과 본문은 남는다", () => {
    const text = minimal("board: {id: issue-7, pr_row: 1}", "spec-common.md", "본문이다.\n")
    const saved = deleteSpecFrontmatter(text, ["board", "pr_row"])
    const read = readSpecFrontmatter(saved)
    assert.equal(read.format, "frontmatter", saved)
    if (read.format !== "frontmatter") return
    assert.equal(read.meta.board.id, "issue-7")
    assert.equal(read.meta.board.pr_row, undefined)
    assert.match(read.body, /본문이다/)
  })

  test("보드 없음과 상대 경로 공통 지시서, 옛 형식은 고치지 않는다", () => {
    const none = minimal("board: {none: 테스트}", "spec-common.md")
    assert.equal(retargetReceivedSpec(none, "issue-7", commonFile, repoRoot), none)
    const same = minimal("board: {id: issue-7}", commonFile)
    assert.equal(retargetReceivedSpec(same, "issue-7", commonFile, repoRoot), same)
    const legacy = "# 옛 형식\n\n보드 항목 id: feat-a\n"
    assert.equal(retargetReceivedSpec(legacy, "issue-7", commonFile, repoRoot), legacy)
  })

  test("저장소 안 기능 스펙과 담당 경로는 상대 경로로 바꾸고 저장소 밖 파일은 둔다", (t) => {
    const repo = mkdtempSync(join(tmpdir(), "retarget-repo-"))
    const outside = mkdtempSync(join(tmpdir(), "retarget-out-"))
    t.after(() => {
      rmSync(repo, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    })
    const rel = `docs/features/${repo.split("/").at(-1)}/spec.md`
    mkdirSync(join(repo, rel, ".."), { recursive: true })
    writeFileSync(join(repo, rel), "# 스펙\n")
    mkdirSync(join(repo, "docs/not-a-file"), { recursive: true })
    const outsideFile = join(outside, rel)
    mkdirSync(join(outside, rel, ".."), { recursive: true })
    writeFileSync(outsideFile, "# 다른 파일\n")
    const missing = `/Users/nobody/missing-${repo.split("/").at(-1)}/${rel}`
    const directory = `/Users/nobody/docs/not-a-file`
    const text = [
      "---",
      "version: 1",
      "kind: work",
      "branch: fix/small",
      `common: ${quoted(commonFile)}`,
      "paths:",
      `  - ${quoted(join(repo, rel))}`,
      `  - ${quoted(outsideFile)}`,
      "  - skills/orch/scripts/lib/spec-frontmatter.ts",
      "worker: {agent: claude, model: claude-opus-5-5, effort: medium, row: impl-explore, reason: 테스트}",
      "board: {id: issue-7, step: 2}",
      `loop: {spec: ${quoted(missing)}}`,
      "permissions: []",
      "---",
      "본문이다.\n",
    ].join("\n")
    const saved = retargetReceivedSpec(text, "issue-7", commonFile, repo)
    const read = readSpecFrontmatter(saved)
    assert.equal(read.format, "frontmatter", saved)
    if (read.format !== "frontmatter") return
    assert.equal(read.meta.loop.spec, rel)
    assert.deepEqual(read.meta.paths, [rel, outsideFile, "skills/orch/scripts/lib/spec-frontmatter.ts"])
    assert.equal(read.meta.board.step, 2)
    const home = retargetReceivedSpec(text.replace(quoted(missing), quoted(`~/${rel}`)), "issue-7", commonFile, repo)
    const homeRead = readSpecFrontmatter(home)
    assert.equal(homeRead.format, "frontmatter", home)
    if (homeRead.format === "frontmatter") assert.equal(homeRead.meta.loop.spec, rel)
    const named = `/Users/nobody/missing-${repo.split("/").at(-1)}/spec.md`
    const kept = retargetReceivedSpec(text.replace(quoted(missing), quoted(named)), "issue-7", commonFile, repo)
    const keptRead = readSpecFrontmatter(kept)
    assert.equal(keptRead.format, "frontmatter", kept)
    if (keptRead.format === "frontmatter") assert.equal(keptRead.meta.loop.spec, named)
    const dirOnly = retargetReceivedSpec(text.replace(quoted(missing), quoted(directory)), "issue-7", commonFile, repo)
    const dirRead = readSpecFrontmatter(dirOnly)
    assert.equal(dirRead.format, "frontmatter", dirOnly)
    if (dirRead.format === "frontmatter") assert.equal(dirRead.meta.loop.spec, directory)
    const outsideSpec = retargetReceivedSpec(text.replace(quoted(missing), quoted(outsideFile)), "issue-7", commonFile, repo)
    const outsideRead = readSpecFrontmatter(outsideSpec)
    assert.equal(outsideRead.format, "frontmatter", outsideSpec)
    if (outsideRead.format === "frontmatter") assert.equal(outsideRead.meta.loop.spec, outsideFile)
  })
})

describe("맞는 지시서를 막지 않고 틀린 값을 받지 않는다", () => {
  const blocks = (line: string) => {
    const read = readSpecFrontmatter(doc(HEAD, [...BODY, line]))
    assert.equal(read.format, "frontmatter", line)
    return read.format === "frontmatter" && specOutputPaths(read).length > 0
  }

  test("이미 있는 계획과 자료를 읽거나 가리키는 줄은 출력 위치로 보지 않는다", () => {
    for (const line of [
      "- 계획은 `docs/features/a/b/tasks/p/` 를 따른다.",
      "- 계획은 `docs/features/a/b/tasks/p/` 의 phase 문서를 읽는다.",
      "- 계획은 `.orch/data/x/plan/a/` 에 있다.",
      "- 계획은 `docs/features/a/b/tasks/p/` 에 적힌 대로 한다.",
      "- `.orch/data/a/m.md` 에 기록된 값을 읽는다.",
      "- `.orch/data/a/m.md` 에 남긴 결과를 읽는다.",
      "- `.orch/data/a/m.md` 에 두 표가 있다.",
    ])
      assert.equal(blocks(line), false, line)
    for (const line of [
      "- `.orch/data/a/m.md` 에 기록된다.",
      "- 계획은 `docs/features/a/b/tasks/p/` 에 있어야 한다.",
      "- PR 본문은 `pr-body.md` 에 쓰고 있다가 올린다.",
      "- PR 본문은 `$TMPDIR/pr.md` 를 열어 쓴다.",
      "- PR 본문은 `pr-body.md` 를 열어 채운다.",
      "- `.orch/data/a/m.md` 에 작성한 표가 있어야 한다.",
      "- `.orch/data/a/m.md` 에 저장한 결과가 있으면 완료다.",
      "- 계획은 `docs/features/a/b/tasks/p/` 를 따라 만든다.",
      "- 계획은 `docs/features/a/b/tasks/p/` 의 아래에 쓰고 스펙을 읽는다.",
      "- 결과는 `.orch/data/a/m.md` 에 저장된 상태로 남긴다.",
      "- 계획을 docs/plan.md 에 두 단계로 나눠 쓴다.",
      "- 계획은 `docs/features/a/b/tasks/p/` 에 쓴 뒤 그것을 읽는다.",
      "- `.orch/data/a/old.md` 를 읽고 결과를 `.orch/data/a/new.md` 에 쓴다.",
      "- 계획은 `docs/features/a/b/tasks/p/` 를 읽고 PR 본문은 `pr-body-x.md` 에 쓴다.",
    ])
      assert.equal(blocks(line), true, line)
  })

  test("경로가 없는 문장은 출력 위치로 보지 않는다", () => {
    for (const line of ["- PR 본문은 한국어로 작성한다.", "- PR 본문을 파일에 쓰는 함수의 오류를 고친다.", "- 계획은 보드에 기록한다."]) assert.equal(blocks(line), false, line)
    for (const line of [
      "- PR 본문은 body.md 에 쓴다.",
      "- PR 본문은 `$TMPDIR/pr.md` 에 쓴다.",
      "- PR 본문은 **body.md** 에 쓴다.",
      "- PR 본문은 (body.md)에 쓴다.",
      "- PR 본문은 TMPDIR 에 쓴다.",
      "- 자료 폴더는 data 아래에 만든다.",
    ])
      assert.equal(blocks(line), true, line)
  })

  test("git 이 브랜치 이름으로 받지 않는 HEAD 를 거절한다", () => {
    const text = doc(HEAD.map((line) => (line.startsWith("branch:") ? "branch: HEAD" : line)))
    assert.match(
      errorsOf(text)
        .map(({ message }) => message)
        .join("\n"),
      /branch/,
    )
  })

  test("머지 담당을 인용한 문장은 옛 머지 지시로 막지 않고, 지시는 막는다", () => {
    assert.equal(readSpecFrontmatter(doc(HEAD, [...BODY, "- 사용자가 머지한다 는 답을 받으면 알린다."])).format, "frontmatter")
    for (const line of [
      "- 사용자가 머지한다.",
      "머지는 사람이 한다",
      "- 머지는 사람이 한다 (배포 창을 봐야 한다).",
      "머지는 사용자가 직접 한다 - 배포 창 때문이다",
      "- 머지하지 않는다. 결과만 남긴다.",
    ])
      assert.match(errorsOf(doc(HEAD, [...BODY, line]))[0].message, /머지 담당 문장/)
  })
})
