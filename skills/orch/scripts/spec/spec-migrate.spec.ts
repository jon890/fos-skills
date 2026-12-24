// spec-migrate.ts 가 줄 형식 지시서를 같은 실행 값의 YAML 프론트매터 지시서로 바꾸는지 본다.
// 바꾼 결과는 공용 판독기로 다시 읽어 옛 판독과 같은 브랜치, 보드, 보류, 머지 담당을 내야 한다.
// 프로세스를 띄우지 않는다. CLI 는 main 을 inProcess 로 같은 프로세스에서 부르고,
// 진입점(bin/orch.ts)이 `orch spec migrate` 를 spec-migrate.ts 로 푸는지는 throughEntry 로 본다.

import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { guessPermissions, main, migrateSpec } from "./spec-migrate.ts"
import { readSpecFrontmatter } from "../lib/spec/spec-frontmatter.ts"
import { assignsMergeToHuman, boardIdOf, branchesOf, experimentOf, prRowLine, prRowOf, skipsPrReady } from "../lib/spec/spec.ts"
import { reserveRequestsOf } from "../lib/spec/spec-reserve.ts"
import { reviewPrOfSpec, verifyTargetOfSpec } from "../lib/review/review.ts"

const WORK = `기능 단계: implementation 2/3

# 지시서 전환

공통 지시서: /specs/spec-common.md 를 먼저 읽고 따른다.

보드 항목 id: spec-frontmatter
브랜치: \`feat/spec-migrate\`
담당: \`skills/orch/scripts/spec/**\`, \`docs/x.md\`
허락: push 와 PR 생성(base main)은 사용자가 허락했다.
worker 선택: \`claude\` \`claude-opus-5-5\` effort \`medium\`. 행: impl-explore. 이유: 전환 도구를 만든다.
머지 보류: 사용자 확인 대기

## 할 일

루프를 쓴다(스펙: docs/features/orch/spec-frontmatter/spec.md)

1. 도구를 만든다.

\`\`\`
브랜치: \`example/in-code\`
\`\`\`
`

test("pr-ready 추정은 Ready 전환 문장만 잡고 옛 draft 문장은 잡지 않는다", () => {
  assert.deepEqual(guessPermissions(["gh pr ready 로 Ready 전환한다"]), ["pr-ready"])
  assert.deepEqual(guessPermissions(["pr-ready 를 허락했다"]), ["pr-ready"])
  assert.deepEqual(guessPermissions(["draft 로 둔다. PR 을 연다"]), ["pr-create"])
  assert.deepEqual(guessPermissions(["처음부터 Ready 로 연다"]), [])
})

let tmp: string
before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "spec-migrate-")))
})
after(() => rmSync(tmp, { recursive: true, force: true }))

async function run(file: string, ...args: string[]) {
  const done = await inProcess(() => main([file, ...args]))
  assert.deepEqual(done.spawned, [])
  return done
}

describe("migrateSpec", () => {
  for (const [label, written] of [
    ["숫자로 적은", "2"],
    ["백틱으로 감싼", "`2`"],
  ]) {
    test(`${label} 옛 PR 줄을 YAML로 바꿔도 같은 줄에 배정한다`, () => {
      const old = WORK.replace("보드 항목 id: spec-frontmatter", `보드 항목 id: spec-frontmatter\nPR 줄: ${written}`)
      const migrated = migrateSpec(old)
      assert.deepEqual(migrated.problems, [])
      const result = readSpecFrontmatter(migrated.text!)
      assert.equal(result.format, "frontmatter")
      if (result.format !== "frontmatter") return
      assert.equal(result.meta.board.pr_row, 2)
      assert.doesNotMatch(result.body, /^PR 줄:/m)
      assert.equal(prRowOf(migrated.text!), prRowOf(old))
      assert.deepEqual(prRowLine(migrated.text!), { text: "2", line: result.line(["board", "pr_row"]) })
    })
  }

  test("옛 PR 줄의 번호가 잘못되면 배정 정보를 빼고 변환하는 대신 이유를 알린다", () => {
    const migrated = migrateSpec(WORK.replace("보드 항목 id: spec-frontmatter", "보드 항목 id: spec-frontmatter\nPR 줄: 화면"))
    assert.equal(migrated.text, null)
    assert.match(migrated.problems.join("\n"), /PR 줄 번호 하나를 적는다: 화면/)
  })

  test("일반 작업 지시서를 바꾸면 옛 보류 이유가 merge.draft 로 옮겨지고 다른 작업 정보는 유지된다", () => {
    const migrated = migrateSpec(WORK, { permissions: ["push", "pr-create"] })
    assert.deepEqual(migrated.problems, [])
    const read = readSpecFrontmatter(migrated.text!)
    assert.equal(read.format, "frontmatter")
    if (read.format !== "frontmatter") return
    assert.deepEqual(branchesOf(migrated.text!), branchesOf(WORK))
    assert.deepEqual(boardIdOf(migrated.text!), boardIdOf(WORK))
    assert.equal(read.meta.merge?.draft, "사용자 확인 대기")
    assert.doesNotMatch(read.body, /^머지 보류:/m)
    assert.equal(read.meta.common, "/specs/spec-common.md")
    assert.deepEqual(read.meta.paths, ["skills/orch/scripts/spec/**", "docs/x.md"])
    assert.deepEqual(read.meta.worker, { agent: "claude", model: "claude-opus-5-5", effort: "medium", row: "impl-explore", reason: "전환 도구를 만든다" })
    assert.deepEqual(read.meta.loop, { spec: "docs/features/orch/spec-frontmatter/spec.md", stages: "implementation 2/3" })
    assert.equal(read.meta.pr_base, "main")
    assert.equal(read.title, "지시서 전환")
  })

  test("본문에서 옛 실행 줄과 공통 지시서 줄은 지우고 코드 블록의 예시와 할 일은 남긴다", () => {
    const migrated = migrateSpec(WORK, { permissions: [] })
    const body = migrated.text!.split("---\n").slice(2).join("---\n")
    const prose = body.split("```")[0]
    assert.doesNotMatch(prose, /^(?:허락|브랜치|worker 선택|머지 보류|보드 항목 id|공통 지시서|기능 단계):/m)
    assert.doesNotMatch(body, /^루프를 쓴다/m)
    assert.match(body, /브랜치: `example\/in-code`/)
    assert.match(body, /1\. 도구를 만든다\./)
  })

  test("코드 블록 안의 담당 예시는 담당 경로로 옮기지 않고 본문에 남긴다", () => {
    const migrated = migrateSpec(WORK.replace("브랜치: `example/in-code`", "담당: `example/in-code.ts`"), { permissions: [] })
    assert.deepEqual(migrated.problems, [])
    assert.deepEqual(migrated.meta.paths, ["skills/orch/scripts/spec/**", "docs/x.md"])
    assert.match(migrated.text!, /^담당: `example\/in-code\.ts`$/m)
  })

  test("허락을 주지 않으면 원문에서 추정한 동작을 쓰고 원문과 추정을 함께 알린다", () => {
    const migrated = migrateSpec(WORK)
    assert.deepEqual(migrated.meta.permissions, ["push", "pr-create"])
    assert.ok(migrated.notes.some((note) => note.startsWith("허락 원문: push 와 PR 생성")))
  })

  test("PR 생성 허락이 빠지면 base 를 옮기지 않는다", () => {
    const migrated = migrateSpec(WORK, { permissions: ["push"] })
    assert.equal(migrated.meta.pr_base, undefined)
    assert.equal(readSpecFrontmatter(migrated.text!).format, "frontmatter")
  })

  test("중간 과정 지시서는 kind pr 과 PR 번호로 바뀐다", () => {
    const text = WORK.replace("보드 항목 id: spec-frontmatter", "보드 항목 id: spec-frontmatter\n중간 과정: #812 을 이어 맡는다")
    const read = readSpecFrontmatter(migrateSpec(text, { permissions: ["push"] }).text!)
    assert.equal(read.format === "frontmatter" && read.meta.kind, "pr")
    assert.equal(read.format === "frontmatter" && read.meta.pr, 812)
  })

  test("리뷰 PR 줄이 있는 리뷰 지시서는 보드 줄이 없어도 kind review 로 바뀌고 같은 PR 번호를 읽는다", () => {
    const text = `# 리뷰\n\n공통 지시서: /specs/spec-common.md\n리뷰 PR: #900\nworker 선택: \`codex\` \`gpt-6\` effort \`high\`. 행: review. 이유: 리뷰한다.\n\n## 할 일\n\n루프 없이: 리뷰만 한다\n`
    const migrated = migrateSpec(text, { permissions: ["review-comment"] })
    assert.deepEqual(migrated.problems, [])
    assert.equal(reviewPrOfSpec(migrated.text!), 900)
    const read = readSpecFrontmatter(migrated.text!)
    assert.equal(read.format === "frontmatter" && read.meta.kind, "review")
  })

  test("PR 전 검증 지시서는 kind verify 와 검증 대상 브랜치, 커밋으로 바뀐다", () => {
    const text = `# 검증\n\nworker 역할: 검증\n검증 대상: \`feat/x\` abc1234\n보드 항목 id: x\n공통 지시서: /specs/spec-common.md\nworker 선택: \`claude\` \`claude-opus-5-5\` effort \`high\`. 행: verify. 이유: 검증한다.\n\n## 할 일\n\n루프 없이: 검증만 한다\n`
    const migrated = migrateSpec(text, { permissions: [] })
    assert.deepEqual(migrated.problems, [])
    assert.deepEqual(verifyTargetOfSpec(migrated.text!), { branch: "feat/x", head: "abc1234" })
  })

  test("사람에게 머지를 맡긴 문장은 merge.by human 으로 옮긴다", () => {
    const text = WORK.replace("머지 보류: 사용자 확인 대기", "머지는 사람이 한다.")
    const migrated = migrateSpec(text, { permissions: [] })
    assert.equal(assignsMergeToHuman(migrated.text!), true)
    assert.equal(assignsMergeToHuman(text), true)
  })

  test("번호 예약 요청과 결과 블록은 reserve 로 옮기고 블록은 본문에서 지운다", () => {
    const text = WORK.replace(
      "머지 보류: 사용자 확인 대기",
      [
        "번호 예약: sql core add user table",
        "<!-- orch-reserved: launch-worker 가 잡은 번호다. 손으로 고치지 않는다 -->",
        "잡아 준 번호(이 경로로 만들고 스스로 고르지 않는다):",
        "- sql core add user table: V12 `db/V12__add_user_table.sql`",
        "<!-- /orch-reserved -->",
      ].join("\n"),
    )
    const migrated = migrateSpec(text, { permissions: [] })
    assert.deepEqual(migrated.problems, [])
    assert.deepEqual(reserveRequestsOf(migrated.text!).requests, [{ kind: "sql", module: "core", name: "add user table" }])
    const read = readSpecFrontmatter(migrated.text!)
    assert.deepEqual(read.format === "frontmatter" && read.meta.reserve?.results, [{ kind: "sql", module: "core", name: "add user table", label: "V12", path: "db/V12__add_user_table.sql" }])
    assert.doesNotMatch(migrated.text!, /orch-reserved/)
  })

  test("experiment 줄은 프론트매터 experiment 칸으로 옮기고 본문에서 지운다", () => {
    const text = WORK.replace("머지 보류: 사용자 확인 대기", "experiment: cmp. 후보: `claude` `a` effort `low` / `codex` `b` effort `low`.")
    const migrated = migrateSpec(text, { permissions: ["push", "pr-create"] })
    assert.deepEqual(migrated.problems, [])
    const read = readSpecFrontmatter(migrated.text!)
    assert.equal(read.format, "frontmatter")
    assert.deepEqual(read.format === "frontmatter" && read.meta.experiment, {
      name: "cmp",
      candidates: [
        { agent: "claude", model: "a", effort: "low" },
        { agent: "codex", model: "b", effort: "low" },
      ],
    })
    const before = experimentOf(text)!,
      after = experimentOf(migrated.text!)!
    assert.deepEqual([after.name, after.candidates, after.problems], [before.name, before.candidates, before.problems])
    assert.doesNotMatch(migrated.text!.split("---").slice(2).join("---"), /experiment/)
  })

  test("형식이 틀린 experiment 줄은 옮기지 않고 무엇이 틀렸는지 알린다", () => {
    const text = WORK.replace("머지 보류: 사용자 확인 대기", "experiment: cmp. 후보: `claude` `a` effort `low`.")
    const migrated = migrateSpec(text, { permissions: ["push", "pr-create"] })
    assert.equal(migrated.text, null)
    assert.ok(
      migrated.problems.some((problem) => /experiment 후보는 둘 이상/.test(problem)),
      migrated.problems.join("\n"),
    )
  })

  test("루프 선택이나 보드 줄이 없으면 무엇을 적을지 알려 주고 바꾸지 않는다", () => {
    const text = WORK.replace("보드 항목 id: spec-frontmatter\n", "").replace("루프를 쓴다(스펙: docs/features/orch/spec-frontmatter/spec.md)\n", "")
    const migrated = migrateSpec(text)
    assert.equal(migrated.text, null)
    assert.ok(migrated.problems.some((problem) => problem.includes("보드 항목 줄이 없다")))
    assert.ok(migrated.problems.some((problem) => problem.includes("루프 선택")))
  })
})

describe("migrateSpec 가 옛 판독과 같은 값을 지킨다", () => {
  test("「머지하지 않는다」 지시는 merge.by human 으로 옮겨 PR 준비 보고 없이 끝나는 판정을 지킨다", () => {
    const text = WORK.replace("머지 보류: 사용자 확인 대기", "머지하지 않는다.")
    const migrated = migrateSpec(text, { permissions: [] })
    assert.deepEqual(migrated.problems, [])
    assert.equal(skipsPrReady(text), true)
    assert.equal(skipsPrReady(migrated.text!), true)
  })

  test("담당 줄이 둘 이상이면 모든 줄의 경로를 합친다", () => {
    const text = WORK.replace("담당: `skills/orch/scripts/spec/**`, `docs/x.md`", "담당: `a/**`\n담당: `b/**`")
    const read = readSpecFrontmatter(migrateSpec(text, { permissions: [] }).text!)
    assert.deepEqual(read.format === "frontmatter" && read.meta.paths, ["a/**", "b/**"])
  })

  test("허락 줄의 조건과 제한은 실행 값과 별개로 본문에 원문으로 남긴다", () => {
    const text = WORK.replace("허락: push 와 PR 생성(base main)은 사용자가 허락했다.", "허락: push 와 PR 생성(base main). PR 은 draft 로 열고 force push 는 하지 않는다.")
    const migrated = migrateSpec(text, { permissions: ["push", "pr-create"] })
    assert.match(migrated.text!, /^허락 원문\(실행 값은 프론트매터 permissions\): push 와 PR 생성\(base main\)\. PR 은 draft 로 열고 force push 는 하지 않는다\.$/m)
    assert.equal(readSpecFrontmatter(migrated.text!).format, "frontmatter")
  })

  test("리뷰 행인데 리뷰 PR 이 없어 PR 준비 보고 판정이 달라지면 옮기지 않는다", () => {
    const text = WORK.replace("행: impl-explore", "행: review")
    const migrated = migrateSpec(text, { permissions: [] })
    assert.equal(migrated.text, null)
    assert.ok(migrated.problems.some((problem) => problem.includes("PR 준비 보고 없이 끝나는지")))
  })

  test("리뷰 지시서 이름(spec-review-pr-N.md)에서 리뷰 PR 을 읽는다", () => {
    const text = `# 리뷰\n\n공통 지시서: /specs/spec-common.md\nworker 선택: \`codex\` \`gpt-6\` effort \`high\`. 행: review. 이유: 리뷰한다.\n\n## 할 일\n\n루프 없이: 리뷰만 한다\n`
    const migrated = migrateSpec(text, { permissions: [], name: "spec-review-pr-901.md" })
    assert.deepEqual(migrated.problems, [])
    assert.equal(reviewPrOfSpec(migrated.text!), 901)
  })

  test("머리 밖 본문의 공통 지시서 언급은 지우지 않는다", () => {
    const text = WORK + "\n## 참고\n\n공통 지시서: 에 적힌 커밋 규칙은 여기서 덮는다.\n"
    assert.match(migrateSpec(text, { permissions: [] }).text!, /^공통 지시서: 에 적힌 커밋 규칙은 여기서 덮는다\.$/m)
  })
})

describe("spec-migrate CLI", () => {
  test("기본은 미리보기만 내고 파일을 바꾸지 않는다", async () => {
    const file = join(tmp, "preview.md")
    writeFileSync(file, WORK)
    const done = await run(file)
    assert.equal(done.code, 0, done.stderr)
    assert.match(done.stdout, /^MIGRATE-PREVIEW /)
    assert.match(done.stdout, /branch: feat\/spec-migrate/)
    assert.equal(readFileSync(file, "utf8"), WORK)
  })

  test("허락 줄이 있는 지시서를 --permissions 없이 쓰려 하면 1 로 멈추고 추정 목록을 예로 보인다", async () => {
    const file = join(tmp, "need-permissions.md")
    writeFileSync(file, WORK)
    const done = await run(file, "--write")
    assert.equal(done.code, 1)
    assert.match(done.stdout, /--permissions push,pr-create/)
    assert.equal(readFileSync(file, "utf8"), WORK)
  })

  test("--permissions 와 --write 를 주면 파일을 새 형식으로 바꾸고 다시 돌리면 이미 새 형식이라고 알린다", async () => {
    const file = join(tmp, "write.md")
    writeFileSync(file, WORK)
    const done = await run(file, "--write", "--permissions", "push,pr-create,ci-rerun")
    assert.equal(done.code, 0, done.stdout + done.stderr)
    const read = readSpecFrontmatter(readFileSync(file, "utf8"))
    assert.deepEqual(read.format === "frontmatter" && read.meta.permissions, ["push", "pr-create", "ci-rerun"])
    assert.match((await run(file)).stdout, /^MIGRATE-ALREADY /)
  })

  test("모르는 허락 이름은 사용법 오류 2 로 거절한다", async () => {
    const file = join(tmp, "bad.md")
    writeFileSync(file, WORK)
    assert.equal((await run(file, "--permissions", "merge")).code, 2)
  })

  test("진입점은 orch spec migrate 를 spec-migrate.ts 로 받은 인자 그대로 부른다", async () => {
    const file = join(tmp, "entry.md")
    const r = await throughEntry((start) => orch(["spec", "migrate", file, "--write", "--permissions", "push"], start), tmp)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(
      r.started.map((s) => [s.script, s.args]),
      [["spec/spec-migrate.ts", [file, "--write", "--permissions", "push"]]],
    )
  })
})

describe("migrateSpec 가 값을 잃거나 예시를 값으로 옮기지 않는다", () => {
  const migrate = (text: string) => {
    const migrated = migrateSpec(text, { permissions: ["push", "pr-create"] })
    assert.deepEqual(migrated.problems, [])
    const read = readSpecFrontmatter(migrated.text!)
    assert.equal(read.format, "frontmatter")
    if (read.format !== "frontmatter") throw new Error("새 형식이 아니다")
    return { ...migrated, read }
  }

  test("콜론을 굵은 글씨 밖에 적은 허락 줄도 원문을 남긴다", () => {
    const { text } = migrate(WORK.replace("허락: push", "**허락**: push"))
    assert.match(text!, /^허락 원문\(실행 값은 프론트매터 permissions\): push 와 PR 생성/m)
  })

  test("머리의 코드 블록에 든 제목 뒤에서도 공통 지시서를 찾는다", () => {
    const { read } = migrate(WORK.replace("공통 지시서:", "```md\n## 예시\n```\n\n공통 지시서:"))
    assert.equal(read.meta.common, "/specs/spec-common.md")
    assert.doesNotMatch(read.body, /^공통 지시서:/m)
  })

  test("코드 블록에 든 리뷰 PR 예시로 작업 유형을 바꾸지 않는다", () => {
    assert.equal(migrate(WORK.replace("브랜치: `example/in-code`", "리뷰 PR: #77")).read.meta.kind, "work")
  })

  test("머지 보류 줄이 여럿이면 이유를 모두 옮긴다", () => {
    const { read } = migrate(WORK.replace("머지 보류: 사용자 확인 대기", "머지 보류: 사용자 확인 대기\n머지 보류: 서버 배포 뒤"))
    assert.equal(read.meta.merge?.draft, "사용자 확인 대기 / 서버 배포 뒤")
  })

  test("base 뒤의 마침표는 브랜치 이름에 넣지 않는다", () => {
    assert.equal(migrate(WORK.replace("PR 생성(base main)은 사용자가 허락했다.", "PR 생성을 허락했다. base main.")).read.meta.pr_base, "main")
  })

  test("본문 코드 블록 안의 잇단 빈 줄은 줄이지 않는다", () => {
    const { read } = migrate(WORK.replace("브랜치: `example/in-code`", "a\n\n\nb"))
    assert.match(read.body, /```\na\n\n\nb\n```/)
    assert.doesNotMatch(read.body.split("```")[0], /\n\n\n/)
  })

  test("프론트매터로 옮기지 않고 지우는 글은 줄 번호와 함께 알린다", () => {
    const { notes } = migrate(
      WORK.replace("보드 항목 id: spec-frontmatter", "보드 항목 id: spec-frontmatter\n보드 항목 id: other\n검증 대상: `feat/x`\n리뷰 PR: 아직 없다")
        .replace("머지 보류: 사용자 확인 대기", "머지는 사람이 한다. 배포 창이 열린 뒤에 한다.")
        .replace("spec-frontmatter/spec.md)", "spec-frontmatter/spec.md). 스펙은 고치지 않는다."),
    )
    const lost = notes.filter((note) => /^\d+줄/.test(note))
    assert.deepEqual(lost, [
      "8줄은 옮기지 않고 지운다: 보드 항목 id: other",
      "9줄은 옮기지 않고 지운다: 검증 대상: `feat/x`",
      "10줄은 옮기지 않고 지운다: 리뷰 PR: 아직 없다",
      "15줄의 뒤 글은 옮기지 않는다: 배포 창이 열린 뒤에 한다.",
      "19줄의 뒤 글은 옮기지 않는다: 스펙은 고치지 않는다.",
    ])
    const unread = migrate(WORK.replace("머지 보류: 사용자 확인 대기", "머지는 사람이 한다 (배포 창을 봐야 한다)"))
    assert.ok(unread.notes.includes("12줄은 옮기지 않고 지운다: 머지는 사람이 한다 (배포 창을 봐야 한다)"), unread.notes.join("\n"))
    assert.deepEqual(
      migrate(WORK).notes.filter((note) => /^\d+줄/.test(note)),
      [],
    )
  })
})
