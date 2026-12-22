// verify_task 의 명령 경계 테스트: 신규 파일을 포함한 PR 줄 수 추정, 레포 설정의 「PR 줄 수 상한」 과 「패키지 클래스 상한」.

import assert from "node:assert/strict"
import { test } from "node:test"
import { checkEstimatedSize, checkPlanSizeScript, type Entry } from "../scripts/verify_task.ts"
import { lineLimitFinding, MODIFIED_FILE_CAP, NEW_FILE_LINES } from "../scripts/pr_size.ts"
import { number } from "../scripts/overlay_values.ts"
import { useIo } from "../scripts/io.ts"
import { Repo, VERIFY, verify, writePlan } from "./fixtures.ts"

const set = (entries: Entry[]) => new Set(entries.map(([rel, action]) => `${rel}\0${action}`))

test("PR 크기 경고는 추정 줄 수가 큰 파일부터 보여 주고 운영 코드 상한 경고는 운영 코드 파일만 보여 준다", () => {
  const repo = new Repo()
  repo.file("src/big.ts", "x\n".repeat(1000))
  repo.file("docs/big.md", "x\n".repeat(1500))
  const entries: Entry[] = [
    ["src/small.ts", "신규"],
    ["src/big.ts", "수정"],
    ["docs/big.md", "수정"],
    ["tests/a.test.ts", "신규"],
  ]
  const warnings: string[] = []
  const estimate = checkEstimatedSize("plan", set(entries), repo.root, warnings)!
  assert.match(warnings[0], /추정 줄 수 상위 파일: docs\/big.md 300줄, src\/big.ts 200줄, tests\/a.test.ts 130줄\./)
  assert.doesNotMatch(warnings[0], /src\/small.ts/)
  for (const cap of [300, 250]) {
    const finding = lineLimitFinding("plan", estimate, cap, "설정")
    assert.match(finding?.[1] ?? "", /추정 줄 수 상위 파일: src\/big.ts 200줄, src\/small.ts 60줄\./)
    assert.doesNotMatch(finding?.[1] ?? "", /docs\/big.md|tests\/a.test.ts/)
  }
})

test("9000줄 파일을 수정하면 추정은 비율이 아니라 파일별 상한이다", () => {
  const repo = new Repo()
  repo.file("src/huge.yaml", "x\n".repeat(9000))
  const warnings: string[] = []
  const estimate = checkEstimatedSize("plan", set([["src/huge.yaml", "수정"]]), repo.root, warnings)
  assert.equal(estimate!.core, MODIFIED_FILE_CAP)
  assert.match(warnings[0], new RegExp(`운영 코드 ${MODIFIED_FILE_CAP}줄`))
})

test("50줄 파일 수정은 비율 그대로이고 상한에 잘리지 않는다", () => {
  const repo = new Repo()
  repo.file("src/small.ts", "x\n".repeat(50))
  const estimate = checkEstimatedSize("plan", set([["src/small.ts", "수정"]]), repo.root, [])
  assert.equal(estimate!.core, 10)
})

test("9000줄 운영 코드를 파일째 지우면 상한을 적용하지 않고 운영 코드 추정에서는 뺀다", () => {
  const repo = new Repo()
  repo.file("src/gone.ts", "x\n".repeat(9000))
  const warnings: string[] = []
  const estimate = checkEstimatedSize("plan", set([["src/gone.ts", "삭제"]]), repo.root, warnings)
  assert.equal(estimate!.core, 0)
  assert.match(warnings[0], /운영 코드 0줄, 테스트 0줄, 문서 0줄, 전체 9000줄/)
  assert.match(warnings[0], /파일째 지우는 운영 코드 9000줄은 운영 코드에서 뺐다/)
})

test("신규 파일은 미상이 아니라 운영 코드, 테스트, 문서의 평균 줄 수로 센다", () => {
  const repo = new Repo()
  repo.file("src/old.ts", "x\n".repeat(100))
  const entries: Entry[] = [
    ["src/a.ts", "신규"],
    ["src/V1__init.sql", "신규"],
    ["tests/a.test.ts", "신규"],
    ["docs/a.md", "신규"],
    ["src/old.ts", "수정"],
  ]
  const warnings: string[] = []
  const estimate = checkEstimatedSize("plan", set(entries), repo.root, warnings)
  const core = NEW_FILE_LINES.production + NEW_FILE_LINES.other + 20
  assert.match(warnings[0], new RegExp(`운영 코드 ${core}줄, 테스트 ${NEW_FILE_LINES.tests}줄, 문서 ${NEW_FILE_LINES.docs}줄`))
  assert.doesNotMatch(warnings[0], /미상/)
  assert.equal(estimate!.core, core)
  assert.equal(estimate!.unknown, 0)
})

test("lock 파일, 빌드 결과물, 스냅샷은 설정이 없어도 세지 않는다", () => {
  const repo = new Repo()
  repo.file("web/pnpm-lock.yaml", "x\n".repeat(9000))
  repo.file("web/__snapshots__/a.snap", "x\n".repeat(500))
  const entries: Entry[] = [
    ["web/pnpm-lock.yaml", "수정"],
    ["web/__snapshots__/a.snap", "수정"],
    ["web/dist/app.js", "신규"],
    ["web/app.min.js", "신규"],
    ["web/src/a.ts", "신규"],
  ]
  const warnings: string[] = []
  const estimate = checkEstimatedSize("plan", set(entries), repo.root, warnings)
  assert.equal(estimate!.core, NEW_FILE_LINES.production)
  assert.match(warnings[0], /1개 파일/)
})

test("파일째 지우는 운영 코드는 운영 코드에서 빼고, 같은 이름의 삭제와 신규는 이동으로 0줄이다", () => {
  const repo = new Repo()
  repo.file("src/old/Gone.java", "x\n".repeat(800))
  repo.file("src/old/Moved.java", "x\n".repeat(900))
  repo.file("tests/old.test.ts", "x\n".repeat(40))
  const entries: Entry[] = [
    ["src/old/Gone.java", "삭제"],
    ["src/old/Moved.java", "삭제"],
    ["src/new/Moved.java", "신규"],
    ["tests/old.test.ts", "삭제"],
  ]
  const warnings: string[] = []
  const estimate = checkEstimatedSize("plan", set(entries), repo.root, warnings)
  assert.equal(estimate!.core, 0)
  assert.match(warnings[0], /테스트 40줄, 문서 0줄, 전체 840줄/)
  assert.match(warnings[0], /이동 2개는 0줄로 셌다, 파일째 지우는 운영 코드 800줄은 운영 코드에서 뺐다/)
})

test("문서를 테스트보다 먼저 보고, 레포 설정의 운영 코드 경로는 Markdown 이어도 운영 코드로 센다", () => {
  const repo = new Repo()
  const entries: Entry[] = [
    ["tests/README.md", "신규"],
    ["hermes/connectors/shop/skills/buy/SKILL.md", "신규"],
    ["__tests__/a.ts", "신규"],
  ]
  const warnings: string[] = []
  const estimate = checkEstimatedSize("plan", set(entries), repo.root, warnings, [], ["hermes/connectors/*/skills/*/SKILL.md"])
  assert.equal(estimate!.core, NEW_FILE_LINES.docs)
  assert.match(warnings[0], new RegExp(`테스트 ${NEW_FILE_LINES.tests}줄, 문서 ${NEW_FILE_LINES.docs}줄`))
  const plain = checkEstimatedSize("plan", set(entries), repo.root, [])
  assert.equal(plain!.core, 0)
})

test("phase 별 추정은 운영 코드만 세고 여러 phase 에 나온 파일은 처음 phase 에 센다", () => {
  const repo = new Repo()
  const first: Entry[] = [
    ["src/a.ts", "신규"],
    ["tests/a.test.ts", "신규"],
  ]
  const second: Entry[] = [
    ["src/a.ts", "수정"],
    ["src/b.ts", "신규"],
    ["src/c.ts", "신규"],
  ]
  const estimate = checkEstimatedSize(
    "plan",
    set([...first, ...second]),
    repo.root,
    [],
    [
      ["tasks/p/phase-01.md", first],
      ["tasks/p/phase-02.md", second],
    ],
  )
  assert.deepEqual(estimate!.phases, [
    ["phase-01", NEW_FILE_LINES.production],
    ["phase-02", 2 * NEW_FILE_LINES.production],
  ])
})

function overlay(repo: Repo, value: string): void {
  repo.file(".claude/plan-overlay.md", `# plan 레포 설정\n\n| 값 | 값 |\n| --- | --- |\n| PR 줄 수 상한 | ${value} |\n`)
}

// 운영 코드 신규 파일을 phase 둘에 나눠 담은 계획을 만들어 구현 전 검사로 돌린다
function sized(repo: Repo, files: number, createdAt = "2026-11-20") {
  repo.file("docs/flow.md")
  const entries = (prefix: string, count: number) => Array.from({ length: count }, (_, n): Entry => [`src/${prefix}${n}.ts`, "신규"])
  const half = Math.ceil(files / 2)
  writePlan(repo, "plan1-a", [{ entries: entries("a", half) }, { entries: entries("b", files - half) }], { index: { created_at: createdAt, pr_scope: "파일을 더한다", deferred: [] } })
  return verify(repo, ["plan1-a"])
}

test("PR 줄 수 상한의 80% 를 넘으면 phase 별 추정과 함께 경고한다", () => {
  const repo = new Repo("size-", true)
  overlay(repo, `\`${NEW_FILE_LINES.production * 10}\``)
  const under = sized(repo, 8)
  assert.ok(!under.stdout.includes("PR 줄 수 상한"), under.stdout)
  const near = sized(repo, 9)
  const found = near.warnings.find((line) => line.includes("PR 줄 수 상한"))
  assert.ok(found, near.stdout)
  assert.match(found, /의 80%\(\d+줄\)를 넘는다/)
  assert.ok(found.includes(`phase-01 ${5 * NEW_FILE_LINES.production}줄, phase-02 ${4 * NEW_FILE_LINES.production}줄`), found)
  assert.ok(!near.violations.some((line) => line.includes("PR 줄 수 상한")), near.stdout)
})

test("PR 줄 수 상한을 넘으면 위반이고, 이전에 만든 계획은 경고로만 낸다", () => {
  const repo = new Repo("size-", true)
  overlay(repo, `\`${NEW_FILE_LINES.production * 10}\``)
  const over = sized(repo, 11)
  assert.equal(over.code, 1, over.stdout)
  assert.ok(
    over.violations.some((line) => line.includes("PR 줄 수 상한") && line.includes("plan 을 나누고")),
    over.stdout,
  )
  const legacy = sized(repo, 11, "2026-11-19")
  assert.ok(!legacy.violations.some((line) => line.includes("PR 줄 수 상한")), legacy.stdout)
  assert.ok(
    legacy.warnings.some((line) => line.includes("PR 줄 수 상한") && line.includes("을 넘는다")),
    legacy.stdout,
  )
})

test("레포 설정의 「PR 줄 수 운영 코드」 경로를 상한 비교에 넣는다", () => {
  const repo = new Repo("size-", true)
  repo.file(".claude/plan-overlay.md", `| 값 | 값 |\n| --- | --- |\n| PR 줄 수 상한 | \`${NEW_FILE_LINES.production * 10}\` |\n| PR 줄 수 운영 코드 | \`skills/*/SKILL.md\` |\n`)
  repo.file("docs/flow.md")
  const entries = Array.from({ length: 11 }, (_, n): Entry => [`skills/s${n}/SKILL.md`, "신규"])
  writePlan(repo, "plan1-a", [{ entries }], { index: { created_at: "2026-11-20", pr_scope: "스킬을 더한다", deferred: [] } })
  const r = verify(repo, ["plan1-a"])
  assert.ok(
    r.violations.some((line) => line.includes("PR 줄 수 상한")),
    r.stdout,
  )
})

test("size_exception 이 있으면 상한 초과를 경고로 낮추고, created_at 이 없는 계획도 경고다", () => {
  const repo = new Repo("size-", true)
  overlay(repo, `\`${NEW_FILE_LINES.production * 10}\``)
  repo.file("docs/flow.md")
  const entries = Array.from({ length: 11 }, (_, n): Entry => [`src/a${n}.ts`, "신규"])
  writePlan(repo, "plan1-a", [{ entries }], { index: { created_at: "2026-11-20", pr_scope: "파일을 더한다", deferred: [], size_exception: "신규 파일이 작은 DTO 라 추정보다 작다" } })
  const excepted = verify(repo, ["plan1-a"])
  assert.ok(!excepted.violations.some((line) => line.includes("PR 줄 수 상한")), excepted.stdout)
  assert.ok(
    excepted.warnings.some((line) => line.includes("size_exception 으로 경고로 낮췄다: 신규 파일이 작은 DTO 라")),
    excepted.stdout,
  )
  writePlan(repo, "plan1-a", [{ entries }], { index: { pr_scope: "파일을 더한다", deferred: [] } })
  const undated = verify(repo, ["plan1-a"])
  assert.ok(!undated.violations.some((line) => line.includes("PR 줄 수 상한")), undated.stdout)
  assert.ok(
    undated.warnings.some((line) => line.includes("PR 줄 수 상한")),
    undated.stdout,
  )
  const audit = verify(repo, ["plan1-a", "--audit"])
  assert.ok(!audit.stdout.includes("PR 줄 수 상한") && !audit.stdout.includes("PR 크기 추정"), audit.stdout)
})

test("PR 줄 수 상한은 JS 상수를 읽고, 읽지 못하면 경고하고 보지 않는다", () => {
  const repo = new Repo("size-", true)
  repo.file("scripts/pr-size.mjs", `export const LARGE = 400;\nexport const MAX_LINES = ${NEW_FILE_LINES.production * 10};\n`)
  overlay(repo, "`scripts/pr-size.mjs#MAX_LINES`")
  assert.equal(sized(repo, 11).code, 1)
  overlay(repo, "`scripts/pr-size.mjs#MISSING`")
  const broken = sized(repo, 11)
  assert.ok(
    broken.warnings.some((line) => line.includes("「PR 줄 수 상한」 을 읽지 못해") && line.includes("MISSING")),
    broken.stdout,
  )
  assert.ok(!broken.violations.some((line) => line.includes("PR 줄 수 상한")), broken.stdout)
})

test("JSON 중첩 키는 그 객체의 키만 읽고 프로토타입 키는 없는 키로 본다", () => {
  const repo = new Repo()
  repo.file("limits.json", '{"grades":{"B":{"files":15}},"constructor":{"files":1}}\n')
  assert.equal(number(repo.root, "`limits.json#grades.B.files`"), 15)
  assert.equal(number(repo.root, "`limits.json#constructor.files`"), 1)
  assert.throws(() => number(repo.root, "`limits.json#toString`"), /limits\.json 에 toString 가 없다/)
})

test("JS·TS 상수는 export, 타입 표기, 숫자 구분자를 받고 다른 상수와 섞지 않는다", () => {
  const repo = new Repo()
  repo.file("a.ts", "const MAX_LINES_OLD = 1\nexport const MAX_LINES: number = 1_500 // 상한\n")
  assert.equal(number(repo.root, "`a.ts#MAX_LINES`"), 1500)
  assert.throws(() => number(repo.root, "`a.ts#MAX`"), /정수 상수 MAX 이 없다/)
  assert.throws(() => number(repo.root, "`a.ts#a.b`"), /상수 이름이 아니다/)
  assert.throws(() => number(repo.root, "`../a.ts#MAX_LINES`"), /저장소 루트 아래 경로가 아니다/)
  assert.throws(() => number(repo.root, "`/etc/a.json#x`"), /저장소 루트 아래 경로가 아니다/)
})

function classRepo(rows: [string, string][]): Repo {
  const repo = new Repo()
  repo.file(".claude/plan-overlay.md", `# plan 레포 설정\n\n| 값 | 값 |\n| --- | --- |\n${rows.map(([k, v]) => `| ${k} | ${v} |`).join("\n")}\n`)
  repo.file("docs/flow.md")
  for (let n = 0; n < 3; n++) repo.file(`app/a/application/Old${n}.java`, "class X {}\n")
  repo.file("app/a/application/dto/Value.java", "record V() {}\n")
  return repo
}

const CLASS_ROWS: [string, string][] = [
  ["패키지 클래스 상한", "`4`"],
  ["패키지 클래스 대상", "`app/**/application/*.java`"],
]

test("신규 파일을 더한 패키지 바로 아래 클래스 수가 상한을 넘으면 경고한다", () => {
  const repo = classRepo(CLASS_ROWS)
  writePlan(repo, "plan1-a", [
    {
      entries: [
        ["app/a/application/New0.java", "신규"],
        ["app/a/application/New1.java", "신규"],
        ["app/a/application/dto/Other.java", "신규"],
      ],
    },
  ])
  const found = verify(repo, ["plan1-a"]).warnings.filter((w) => w.includes("패키지 클래스 상한"))
  assert.equal(found.length, 1, found.join("\n"))
  assert.match(found[0], /app\/a\/application 바로 아래 클래스 파일이 지금 3개에 계획의 신규 2개를 더하면 5개로 저장소의 패키지 클래스 상한\(4개, \.claude\/plan-overlay\.md\)을 넘는다/)
  // 구현 후 검사는 보지 않는다
  assert.ok(!verify(repo, ["plan1-a", "--audit"]).warnings.some((w) => w.includes("패키지 클래스 상한")))
})

test("상한 안이거나 삭제로 줄면 경고하지 않고, 대상 밖 폴더는 세지 않는다", () => {
  const repo = classRepo(CLASS_ROWS)
  writePlan(repo, "plan1-a", [
    {
      entries: [
        ["app/a/application/New0.java", "신규"],
        ["app/a/application/dto/A.java", "신규"],
        ["app/a/application/dto/B.java", "신규"],
        ["app/a/application/dto/C.java", "신규"],
        ["app/a/application/dto/D.java", "신규"],
      ],
    },
  ])
  assert.ok(!verify(repo, ["plan1-a"]).warnings.some((w) => w.includes("패키지 클래스 상한")))
  writePlan(repo, "plan1-a", [
    {
      entries: [
        ["app/a/application/New0.java", "신규"],
        ["app/a/application/New1.java", "신규"],
        ["app/a/application/Old0.java", "삭제"],
      ],
    },
  ])
  assert.ok(!verify(repo, ["plan1-a"]).warnings.some((w) => w.includes("패키지 클래스 상한")))
})

test("패키지 클래스 대상이 없거나 상한을 읽지 못하면 알리고 보지 않는다", () => {
  const missing = classRepo([["패키지 클래스 상한", "`1`"]])
  writePlan(missing, "plan1-a", [{ entries: [["app/a/application/New0.java", "신규"]] }])
  const r = verify(missing, ["plan1-a"])
  assert.ok(
    r.warnings.some((w) => w.includes("「패키지 클래스 대상」 이 없어")),
    r.warnings.join("\n"),
  )
  assert.ok(!r.warnings.some((w) => w.includes("패키지 클래스 상한(")))
  const broken = classRepo([["패키지 클래스 상한", "`abc`"], CLASS_ROWS[1]])
  writePlan(broken, "plan1-a", [{ entries: [["app/a/application/New0.java", "신규"]] }])
  assert.ok(verify(broken, ["plan1-a"]).warnings.some((w) => w.includes("「패키지 클래스 상한」 을 읽지 못해")))
})

type SpawnCall = { command: string; args: string[]; cwd?: string }

function sizeOverlay(repo: Repo, value: string): void {
  repo.file(".claude/plan-overlay.md", `| 값 | 값 |\n| --- | --- |\n| 크기 검사 스크립트 | ${value} |\n`)
}

function withSpawn(respond: (call: SpawnCall) => { status: number | null; stdout?: string; stderr?: string }, body: (calls: SpawnCall[]) => void): void {
  const calls: SpawnCall[] = []
  const previous = useIo({
    spawnSync: ((command: string, args: string[] = [], opts: { cwd?: string } = {}) => {
      const call = { command, args, cwd: opts.cwd }
      calls.push(call)
      const done = respond(call)
      return { pid: 0, output: [], signal: null, stdout: done.stdout ?? "", stderr: done.stderr ?? "", status: done.status }
    }) as never,
  })
  try {
    body(calls)
  } finally {
    useIo(previous)
  }
}

test("크기 검사 스크립트 행이 없으면 실행하지 않는다", () => {
  const repo = new Repo()
  withSpawn(
    () => ({ status: 0 }),
    (calls) => {
      const warnings: string[] = []
      checkPlanSizeScript(repo.root, "tasks/plan1-a", warnings)
      assert.deepEqual(warnings, [])
      assert.deepEqual(calls, [])
    },
  )
})

test("크기 검사 스크립트 경로가 저장소 밖이거나 파일이 없으면 실행하지 않고 경고한다", () => {
  const repo = new Repo()
  sizeOverlay(repo, "`../outside.sh` `/tmp/check.sh` `scripts/missing.sh`")
  withSpawn(
    () => ({ status: 0 }),
    (calls) => {
      const warnings: string[] = []
      checkPlanSizeScript(repo.root, "tasks/plan1-a", warnings)
      assert.deepEqual(calls, [])
      assert.ok(warnings.some((line) => line.includes("저장소 루트 아래 경로여야 한다: ../outside.sh")))
      assert.ok(warnings.some((line) => line.includes("저장소 루트 아래 경로여야 한다: /tmp/check.sh")))
      assert.ok(warnings.some((line) => line.includes("파일이 없다: scripts/missing.sh")))
    },
  )
})

test("크기 검사 스크립트는 js 를 node 로, 그 외를 bash 로 계획 폴더 인자 하나와 함께 부른다", () => {
  const repo = new Repo()
  repo.file("scripts/check.js", "")
  repo.file("scripts/check.sh", "")
  sizeOverlay(repo, "`scripts/check.js` `scripts/check.sh`")
  withSpawn(
    () => ({ status: 0, stdout: "메서드가 길다\n\n칸이 많다\n" }),
    (calls) => {
      const warnings: string[] = []
      checkPlanSizeScript(repo.root, "tasks/plan1-a", warnings)
      assert.deepEqual(
        calls.map((call) => [call.command, call.args, call.cwd]),
        [
          [process.execPath, [`${repo.root}/scripts/check.js`, "tasks/plan1-a"], repo.root],
          ["bash", [`${repo.root}/scripts/check.sh`, "tasks/plan1-a"], repo.root],
        ],
      )
      assert.deepEqual(warnings, ["메서드가 길다", "칸이 많다", "메서드가 길다", "칸이 많다"])
    },
  )
})

test("크기 검사 스크립트가 0 이 아닌 종료 코드면 표준 출력 경고를 남기고 마치지 못한 사실을 더한다", () => {
  const repo = new Repo()
  repo.file("scripts/check.sh", "")
  sizeOverlay(repo, "`scripts/check.sh`")
  withSpawn(
    () => ({ status: 2, stdout: "남은 경고\n", stderr: "첫 줄\n둘째\n" }),
    () => {
      const warnings: string[] = []
      checkPlanSizeScript(repo.root, "tasks/plan1-a", warnings)
      assert.deepEqual(warnings, ["남은 경고", "tasks/plan1-a — 크기 검사 스크립트 scripts/check.sh 가 종료 코드 2 이다: 첫 줄"])
    },
  )
  withSpawn(
    () => ({ status: null, stdout: "", stderr: "" }),
    () => {
      const warnings: string[] = []
      checkPlanSizeScript(repo.root, "tasks/plan1-a", warnings)
      assert.deepEqual(warnings, ["tasks/plan1-a — 크기 검사 스크립트 scripts/check.sh 가 실행하지 못함 이다"])
    },
  )
})

test("모노레포에서 계획 이름 접두사로 하위 프로젝트의 크기 검사 스크립트를 부른다", () => {
  const repo = new Repo()
  repo.file("frontend/.claude/plan-overlay.md", "| 값 | 값 |\n| --- | --- |\n| plan 접두사 | `fe-` |\n| 크기 검사 스크립트 | `frontend/scripts/check.sh` |\n")
  repo.file("frontend/scripts/check.sh", "")
  repo.file(".claude/plan-overlay.md", "| 값 | 값 |\n| --- | --- |\n| 크기 검사 스크립트 | `scripts/root.sh` |\n")
  repo.file("scripts/root.sh", "")
  withSpawn(
    () => ({ status: 0, stdout: "메서드가 길다\n" }),
    (calls) => {
      const warnings: string[] = []
      checkPlanSizeScript(repo.root, "tasks/fe-plan027-login", warnings)
      assert.deepEqual(
        calls.map((call) => [call.command, call.args]),
        [["bash", [`${repo.root}/frontend/scripts/check.sh`, "tasks/fe-plan027-login"]]],
      )
      assert.deepEqual(warnings, ["메서드가 길다"])
    },
  )
})

test("계획 폴더가 하위 프로젝트 안에 있으면 그 오버레이의 크기 검사 스크립트를 부른다", () => {
  const repo = new Repo()
  repo.file("frontend/.claude/plan-overlay.md", "| 값 | 값 |\n| --- | --- |\n| plan 접두사 | `fe-` |\n| 크기 검사 스크립트 | `frontend/scripts/check.sh` |\n")
  repo.file("frontend/scripts/check.sh", "")
  repo.file(".claude/plan-overlay.md", "| 값 | 값 |\n| --- | --- |\n| 크기 검사 스크립트 | `scripts/root.sh` |\n")
  repo.file("scripts/root.sh", "")
  withSpawn(
    () => ({ status: 0, stdout: "칸이 많다\n" }),
    (calls) => {
      const warnings: string[] = []
      checkPlanSizeScript(repo.root, "frontend/tasks/plan1-a", warnings)
      assert.deepEqual(
        calls.map((call) => call.args[0]),
        [`${repo.root}/frontend/scripts/check.sh`],
      )
      assert.deepEqual(warnings, ["칸이 많다"])
    },
  )
})

test("계획 검사는 크기 검사 스크립트의 표준 출력을 경고로 내고 구현 후 검사에서는 부르지 않는다", () => {
  const repo = new Repo()
  repo.file("docs/flow.md", "흐름\n")
  repo.file("scripts/check-plan-size.sh", "")
  sizeOverlay(repo, "`scripts/check-plan-size.sh`")
  writePlan(repo, "plan1-a", [{ entries: [["docs/flow.md", "수정"]] }], { index: { created_at: "2026-11-20", pr_scope: "문서를 고친다", deferred: [] } })
  const calls: string[][] = []
  const commands = {
    bash: (args: string[]) => {
      calls.push(args)
      return { status: 0, stdout: "메서드가 길다\n" }
    },
  }
  const seen = repo.run(VERIFY, ["plan1-a"], { commands })
  assert.ok(seen.stdout.includes("경고: 메서드가 길다"), seen.stdout)
  assert.ok(
    calls.some((args) => args[1] === "tasks/plan1-a"),
    calls.map((args) => args.join(" ")).join("\n"),
  )
  calls.length = 0
  const audit = repo.run(VERIFY, ["plan1-a", "--audit"], { commands })
  assert.equal(calls.length, 0, calls.map((args) => args.join(" ")).join("\n"))
  assert.ok(!audit.stdout.includes("메서드가 길다"), audit.stdout)
})
