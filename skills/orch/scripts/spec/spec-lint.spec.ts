// spec-lint.ts 를 저장소와 지시서 파일로 본다. 프로세스를 띄우지 않는다.
//   main 과 lintSpecs 를 같은 프로세스에서 부른다. 제품 코드가 부르는 git 은 메모리 가짜(modules/testkit/git-memory.ts)가 답한다.
//     저장소 파일은 디스크에 쓰고 색인과 커밋, 참조는 가짜에 둔다. 다른 명령은 거절하고 기록해, 몰래 띄우지 않았는지 본다.
//   추천 1등은 고정값(없음)으로 둔다. 실제 조회는 머신 스냅샷 표본으로 검증한다.
//   짧은 출력(ORCH_OUTPUT=short)은 in-process.ts 의 inProcess 로 진입 신호를 다시 읽혀 본다.
//   진입점(bin/orch.ts)이 `orch spec lint` 를 spec-lint.ts 로 푸는지 함수로 본다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { withGitExec } from "../../../../modules/kit/git-exec.ts"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { orchDir } from "../lib/paths.ts"
import { withRun, type RunOptions, type RunResult } from "../lib/proc.ts"
import { branchesOf } from "../lib/spec/spec.ts"
import { ownMark } from "../lib/spec/common-document.ts"
import { ruleBodies } from "../lib/spec/common-rules.ts"
import { readSpecFrontmatter } from "../lib/spec/spec-frontmatter.ts"
import { prDecisionOf } from "../lib/spec/completion.ts"
import { FINISH_STAGE_HINT } from "../core/board-find.ts"
import { GROUPS } from "../lib/commands.ts"
import { CLOUD_LOCAL, DATA_PATH, fixedRecommend, INPUT_FOLDER, lintSpecs, main, liveRecommend, renderFinding, SCRIPT_BASE_DIRS, scriptFolderOutsideRule, type Recommend } from "./spec-lint.ts"

test("지시서의 작업 폴더 경로를 찾는 식은 두 폴더 이름을 맞춘다", () => {
  const input = /^(?:\.\/)?\.(?:orch|foreman)\/(?:data|specs)\//
  const data = /(?:\.(?:orch|foreman)|paths root\s*\)["']?)\/data\/((?:<[^>\n]*>|[^\s`'"()/<])+)/g
  const cloud = /(?:^|[\s`'"(])((?:~\/|\/Users\/|\.(?:orch|foreman)\/)[^\s`'")]*)/
  assert.equal(INPUT_FOLDER.source, input.source)
  assert.equal(INPUT_FOLDER.flags, input.flags)
  assert.equal(DATA_PATH.source, data.source)
  assert.equal(DATA_PATH.flags, data.flags)
  assert.equal(CLOUD_LOCAL.source, cloud.source)
  assert.equal(CLOUD_LOCAL.flags, cloud.flags)
})

const TEMPLATE = fileURLToPath(new URL("../../templates/spec-common.md", import.meta.url))
const ENV: NodeJS.ProcessEnv = { ...process.env }

let tmp: string
let repo: string
let specs: string
let fake: MemoryGit
// 제품 코드가 git 말고 띄우려 한 명령. 테스트마다 비어 있어야 한다
let spawned: string[][]
let livePlanSpecs: string[] | null

// 테스트의 git 준비. 메모리 가짜에 부르고 실패하면 멈춘다
function git(...args: string[]): string {
  const done = fake.run(args)
  assert.equal(done.code, 0, `git ${args.join(" ")} 실패: ${done.stderr}`)
  return done.stdout.trim()
}

// 제품 코드가 부르는 git 을 메모리 가짜로 돌린다. lib/proc.ts 의 run 과 보드 위치를 찾는 modules/kit/git-exec.ts 를 함께 바꾼다
function withFake<T>(action: () => T): T {
  return withGitExec(
    (args, opts) => fake.run(args, { cwd: opts.cwd }),
    () => withRun(runner, action),
  )
}

// 제품 코드의 run 을 대신한다. git 은 메모리 가짜가 답하고, 다른 명령은 거절하고 기록한다
function runner(argv: string[], opts: RunOptions = {}): RunResult {
  if (argv[0] === "fake-plan-orca") {
    if (livePlanSpecs === null) return { code: 1, stdout: "", stderr: "작업 목록을 읽지 못했다", timedOut: false }
    const scope = { source: "all" }
    const result = argv.includes("worker-list") ? { scope, workers: [] } : { scope, tasks: livePlanSpecs.map((file, id) => ({ id, status: "running", spec: file })) }
    return { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false }
  }
  if (argv[0] === "git") {
    const [, flag, root, command, recurse, names, zero, ref, end, path] = argv
    // 메모리 git 의 NUL 트리 목록을 이용해 지정 폴더 아래 파일 이름만 돌려준다.
    if (flag === "-C" && command === "ls-tree" && recurse === "-r" && names === "--name-only" && zero === "-z" && end === "--") {
      const tree = fake.run(["-C", root, "ls-tree", "-r", "-z", ref], { cwd: opts.cwd })
      const files = tree.stdout
        .split("\0")
        .map((entry) => entry.slice(entry.indexOf("\t") + 1))
        .filter((file) => file.startsWith(`${path}/`))
      return { ...tree, stdout: files.map((file) => `${file}\0`).join("") }
    }
    return fake.run(argv.slice(1), { cwd: opts.cwd })
  }
  spawned.push(argv)
  return { code: 127, stdout: "", stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}\n`, timedOut: false }
}

function write(file: string, body: string): string {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, body)
  return file
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "spec-lint-")))
  repo = join(tmp, "repo")
  const files: Record<string, string> = {
    "src/net/client.ts": "export function connect() {}\n",
    "src/net/retry.ts": "export const retry = 1\n",
    "src/ui/panel.ts": "export class Panel { render() {} }\n",
    "docs/adr/001.md": "# ADR\n",
    // 여러 테스트가 담당으로 적는 경로다. 없으면 담당 경로 경고가 섞인다
    "src/a/index.ts": "export const a = 1\n",
    "docs/ui.md": "# UI\n",
  }
  for (const [name, body] of Object.entries(files)) write(join(repo, name), body)
  fake = new MemoryGit()
  spawned = []
  livePlanSpecs = null
  git("init", "-q", repo)
  git("-C", repo, "add", "-A")
  specs = join(tmp, "specs")
  mkdirSync(specs)
  // 공통 지시서 발견이 다른 검사의 출력에 섞이지 않게 칸이 없는 틀과 정리한 파일을 기본으로 둔다
  ENV.SPEC_TEMPLATE = write(join(tmp, "small-template.md"), "- 공통 규칙이다. <!-- orch-rule: verify -->\n")
  write(join(specs, "spec-common.md"), `${ownMark()}\n`)
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
  assert.deepEqual(spawned, [], "검사는 git 말고 다른 명령을 띄우지 않는다")
})

// 제목 경고와 선택, 루프 발견이 다른 검사의 출력에 섞이지 않게 끝에 제목 줄과 선택 줄, 할 일 절을 둔다. 줄 번호는 그대로다
const SELECTED = "worker 선택: `codex` `gpt-6.1-sol` effort `medium`. 행: impl-planned. 이유: CI 리뷰가 Claude 다."
const NO_LOOP = "## 할 일\n루프 없이: 테스트 지시서다"

// 진입점 확인은 파일 앞쪽에 둔다. check-subcommand-tests.ts 의 문자열 판독이 뒤쪽의 백틱 든 정규식에서 길을 잃어 그 뒤의 호출을 세지 못한다
describe("진입점", () => {
  test("orch spec lint 는 spec-lint.ts 를 받은 인자로 부른다", async () => {
    const r = await throughEntry((start) => orch(["spec", "lint", "--repo", repo, "--check-overlay"], start), tmp)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(
      r.started.map((s) => [s.script, s.args]),
      [["spec/spec-lint.ts", ["--repo", repo, "--check-overlay"]]],
    )
  })
})

test("자동 진행 단계에서 항목 id가 빠졌거나 번호가 틀리면 실행 지시서를 거절한다", () => {
  for (const header of ["자동 진행 단계: 2", "보드 항목 id: a\n자동 진행 단계: zero"]) {
    const r = lint([spec("auto", header)])
    assert.equal(r.code, 1)
    assert.match(r.stdout, /보드 자동 단계:/)
  }
  assert.equal(lint([spec("valid-auto", "보드 항목 id: a\n자동 진행 단계: 2")]).code, 0)
})

const BRANCH = "브랜치: `feat/fake`"

function spec(name: string, text: string): string {
  return write(join(specs, `${name}.md`), `${text}\n# ${name}\n${SELECTED}\n${branchesOf(text).length ? "" : BRANCH}\n${NO_LOOP}\n`)
}

test("화면 비교 시안을 새로 만들 때는 시안 행이나 예외 이유가 필요하다", () => {
  const title = "# 화면 개선 준비"
  const body = `${title}\n## 배경\n앞에서는 시안을 작성했다.\n## 할 일\n1. 비교 시안 \`compare.html\`을 만든다.\n`
  const yaml = `---\nversion: 1\nkind: work\nbranch: feat/mockup\ncommon: spec-common.md\npaths: [src/ui/panel.ts]\nworker:\n  agent: codex\n  model: gpt-6.2-sol\n  effort: medium\n  row: impl-explore\n  reason: 비교 화면 준비\nboard: {none: 테스트}\nloop: {none: 테스트}\npermissions: []\n---\n${body}`
  const filename = join(specs, "mockup.md")
  const blocked = lint([write(filename, yaml)])
  assert.equal(blocked.code, 1, blocked.stdout)
  assert.match(blocked.stdout, /선택:.*ui-design.*worker\.outside/)
  assert.doesNotMatch(blocked.stdout, /후보 밖:/)
  for (const allowed of [
    yaml.replace("  reason:", "  outside: 사용자가 같은 모델로 비교를 요청했다.\n  reason:"),
    yaml.replace("agent: codex", "agent: claude").replace("model: gpt-6.2-sol", "model: claude-opus-5-5").replace("effort: medium", "effort: high").replace("row: impl-explore", "row: ui-design"),
    yaml.replace("비교 시안 `compare.html`을 만든다.", "기존 시안을 보고 문구를 고친다.\n```md\n새 mockup을 만든다.\n```"),
  ]) {
    const result = lint([write(filename, allowed)])
    assert.equal(result.code, 0, result.stdout)
  }
  const legacy = `${BRANCH}\n${SELECTED}\n${body.replace("## 할 일", NO_LOOP)}`
  assert.match(lint([write(filename, legacy)]).stdout, /ui-design.*worker 선택:.*후보 밖: <이유>/)
  assert.equal(lint([write(filename, legacy.replace(SELECTED, `${SELECTED} 후보 밖: 같은 모델로 비교한다.`))]).code, 0)
})

test("실행 지시서는 백틱으로 감싼 브랜치 줄이 하나 있어야 한다", () => {
  for (const [head, problem] of [
    ["", /브랜치:.*줄이 없다/],
    ["브랜치: feat/plain", /브랜치:.*백틱/],
    ["브랜치: `feat/one`\n브랜치: feat/two", /:2: 브랜치:.*둘 이상/],
    ["브랜치: `feat/one`\n브랜치: `feat/two`", /:2: 브랜치:.*둘 이상/],
    ["```md\n브랜치: `feat/example`\n```", /브랜치:.*줄이 없다/],
  ] as const) {
    const file = write(join(specs, "branch.md"), head + "\n# 제목\n" + SELECTED + "\n" + NO_LOOP)
    const result = lint([file])
    assert.equal(result.code, 1)
    assert.match(result.stdout, problem)
  }
  assert.equal(lint([spec("branch", "- **브랜치:** `feat/valid`")]).code, 0)
})

function overlay(text: string): string {
  return write(join(tmp, "overlay.md"), `# orch 오버레이\n\n## spec-lint\n\n${text}`)
}

// 줄 형식 지시서마다 나오는 전환 경고 줄. 그 경고를 보는 테스트만 raw 로 받고, 나머지는 이 줄을 빼고 비교한다
const TRANSITION = /^\S+:1: 전환: 줄 형식 지시서는 계속 읽는다\. 새 지시서는 YAML 프론트매터를 쓴다\n/gm

// 환경 변수를 ENV 와 extra 로 바꾼 채 fn 을 부르고 되돌린다. 검사가 띄우는 git 도 이 환경을 받는다
function withEnv<T>(extra: NodeJS.ProcessEnv | undefined, fn: () => T): T {
  const saved = { ...process.env }
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, ENV, extra)
  try {
    return fn()
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, saved)
  }
}

// 같은 프로세스에서 CLI 의 main 을 부르고 표준 출력과 오류를 받는다. --recommended 가 없으면 추천 1등은 없음이다
function runInProcess(args: string[], extra?: NodeJS.ProcessEnv, recommend: Recommend = fixedRecommend(null)): { code: number; stdout: string; stderr: string } {
  const write = { out: process.stdout.write, err: process.stderr.write }
  let stdout = ""
  let stderr = ""
  process.stdout.write = ((data: string | Uint8Array) => {
    stdout += String(data)
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((data: string | Uint8Array) => {
    stderr += String(data)
    return true
  }) as typeof process.stderr.write
  try {
    return { code: withEnv(extra, () => withFake(() => main(args, recommend))), stdout, stderr }
  } finally {
    process.stdout.write = write.out
    process.stderr.write = write.err
  }
}

function run(args: string[], extra?: NodeJS.ProcessEnv, raw = false): { code: number | null; stdout: string; stderr: string } {
  const done = runInProcess(args, args.includes("--plan") ? { ORCA: "fake-plan-orca", ...extra } : extra)
  return { code: done.code, stdout: raw ? done.stdout : done.stdout.replace(TRANSITION, ""), stderr: done.stderr }
}

function lint(files: string[], over?: string, extra?: NodeJS.ProcessEnv): { code: number | null; stdout: string } {
  const r = run(["--repo", repo, ...(over ? ["--overlay", over] : []), ...files], extra)
  return { code: r.code, stdout: r.stdout }
}

describe("작업 틀", () => {
  const template = readFileSync(new URL("../../templates/spec-work.md", import.meta.url), "utf8")
  // 작은 고침으로 채운다. 안내 주석은 그대로다
  function filled(fillGoal = true): string {
    write(join(specs, "spec-common.md"), readFileSync(TEMPLATE, "utf8"))
    const values: Record<string, string> = {
      브랜치: "retry",
      SPECS_DIR: specs,
      "담당 경로": "src/net/retry.ts",
      에이전트: "codex",
      모델: "gpt-6.2-sol",
      effort: "low",
      "선택 표의 행": "small-fix",
      "채울 것: 지금 값과 맞출 값": "재시도 테스트 실패 1건에서 0건",
      "채울 것: 재는 명령": "`node --test src/net/retry.spec.ts`",
      "채울 것: 그대로 있어야 하는 동작이나 조건": "재시도 횟수",
      "채울 것: 멈출 때의 시간 한도나 시도 횟수": "30분 또는 시도 3회",
    }
    return template
      .replace(/loop:\n {2}spec: .*\n {2}stages: .*\n/, "loop: {none: 작은 고침이다}\n")
      .replace(/board:\n {2}id: .*\n/, "board: {none: 별도 항목 없이 한다}\n")
      .replace(/\{\{([^}]+)\}\}/g, (placeholder, name: string) => {
        if (name.startsWith("채울 것") && (!fillGoal || !Object.hasOwn(values, name))) return placeholder
        return values[name] ?? "재시도 안내를 고친다"
      })
  }

  test("목표와 채점 절을 채우거나 지운 작업 틀은 spec-lint 를 통과한다", () => {
    const text = filled().replace(/<!--[\s\S]*?-->\n/, "")
    assert.ok(!text.includes("<!--"), "안내 주석은 한 덩어리여야 한 번에 지운다")
    const withoutGoal = text.replace(/^## 목표와 채점\n[\s\S]*?(?=^## 할 일\n)/m, "")
    assert.notEqual(withoutGoal, text, "작업 틀에 목표와 채점 절이 있어야 한다")
    for (const body of [text, withoutGoal]) {
      const result = lint([write(join(specs, "spec-retry-message.md"), body)])
      assert.equal(result.code, 0, result.stdout)
      assert.doesNotMatch(result.stdout, /채움/)
    }
  })

  test("안내 주석이 남으면 채움 경고가 나와 worker 에게 넘어가기 전에 알 수 있다", () => {
    const result = lint([write(join(specs, "spec-retry-message.md"), filled())])
    assert.equal(result.code, 0, result.stdout)
    assert.match(result.stdout, /spec-retry-message\.md:\d+: 채움: /)
  })

  test("안내 주석을 지워도 비어 있는 목표와 채점 칸은 채움 경고가 나온다", () => {
    const text = filled(false).replace(/<!--[\s\S]*?-->\n/, "")
    const line = text.split("\n").findIndex((row) => row.includes("{{채울 것: 지금 값과 맞출 값}}")) + 1
    assert.ok(line > 0, "목표 값 자리표시자가 남아 있어야 한다")
    const result = lint([write(join(specs, "spec-retry-message.md"), text)])
    assert.equal(result.code, 0, result.stdout)
    assert.ok(result.stdout.includes(`spec-retry-message.md:${line}: 채움: `), result.stdout)
  })

  function goalResult(body: string, extra: string[] = []) {
    const file = write(join(specs, "spec-measurable-goal.md"), body)
    const result = run(["--repo", repo, "--json", ...extra.map((part) => (part === "FILE" ? file : part)), file])
    return { code: result.code, goals: (JSON.parse(result.stdout).findings as ReturnType<typeof lintSpecs>).filter(({ kind }) => kind === "목표와 채점") }
  }

  function measuredTask(section = ""): string {
    return filled()
      .replace(/^## 목표와 채점\n[\s\S]*?(?=^## 할 일\n)/m, section)
      .replace(/(## 할 일\n\n- ).*/, "$1정확도를 높인다.")
  }

  test("제목이나 할 일에서 속도·용량·비용·정확도를 개선하는 작업은 목표 절을 안내하고 통과한다", () => {
    const tasks = [
      "테스트 속도를 높인다",
      "응답 시간을 단축한다",
      "디스크 용량을 줄인다",
      "검색 정확도를 올린다",
      "전체 테스트가 도는 시간을 줄인다",
      "CI 시간을 5분에서 3분으로 줄인다",
      "느린 테스트 파일을 빠르게 한다",
      "오래 걸리는 정리 명령을 1분 안에 끝나게 한다",
      "메인 세션의 토큰 사용량을 줄인다",
      "이미지 크기를 줄인다",
      "상주 루프의 CPU 사용을 낮춘다",
      "GitHub 조회 횟수를 줄인다",
      "처리속도를 개선한다",
      "응답시간을 단축한다",
      "실행 비용을 30% 줄인다",
    ]
    for (const task of tasks) {
      const title = `# ${task}`
      const item = `- ${task}.`
      for (const [body, line] of [
        [measuredTask().replace(/^# .*/m, title).replace("- 정확도를 높인다.", "- 코드를 고친다."), title],
        [measuredTask().replace("- 정확도를 높인다.", item), item],
      ]) {
        const { code, goals } = goalResult(body)
        assert.equal(code, 0, line)
        assert.equal(goals.length, 1, line)
        assert.equal(goals[0].line, body.split("\n").indexOf(line) + 1, line)
        assert.equal(goals[0].blocking, false, line)
      }
    }
  })

  test("빈 항목과 남겨 둔 자리표시의 이름을 한 줄에 알려 주고 검사는 통과한다", () => {
    const body = measuredTask("## 목표와 채점\n\n- 100ms에서 50ms\n- 재는 명령:\n- 기존 응답 형식 유지\n- {{채울 것: 멈출 때의 시간 한도나 시도 횟수}}\n\n")
    const { code, goals } = goalResult(body)
    assert.equal(code, 0)
    assert.equal(goals.length, 1)
    const [goal] = goals
    assert.equal(goal.line, body.split("\n").indexOf("## 목표와 채점") + 1)
    assert.match(renderFinding(goal), /재는 명령, 멈출 때의 시간 한도나 시도 횟수$/)
  })

  test("완성된 목표 절을 읽고 배경이나 주석과 코드 예시의 개선 문장은 건너뛴다", () => {
    const complete = "## 목표와 채점\n\n- 100ms에서 50ms\n- `npm run bench`\n- 기존 응답 유지\n- 30분\n\n"
    assert.deepEqual(goalResult(measuredTask(complete)).goals, [])
    const example = measuredTask().replace(/- 정확도를 높인다\./, "<!-- 정확도를 높인다. -->\n\n~~~\n## 목표와 채점\n정확도를 높인다.\n~~~\n\n- 비용을 표시한다.")
    assert.deepEqual(goalResult(example.replace("## 배경", "## 배경\n\n- 실행 비용을 줄인다.").replace("- 비용을 표시한다.", "- 가속도를 높인다.")).goals, [])
    assert.deepEqual(goalResult(example.replace("- 비용을 표시한다.", "- 비용을 표시한다. 중복 문구를 줄인다.")).goals, [])
    assert.deepEqual(goalResult(example.replace("- 비용을 표시한다.", "- 사용량을 줄인 것이 없어도 다음 느린 틱에서 상태를 읽는다.")).goals, [])
    assert.equal(goalResult(example.replace("- 비용을 표시한다.", "- 비용을 줄인다.")).goals.length, 1)
  })

  test("리뷰·검증·PR 마무리·활성 작업·옛 줄 형식에는 목표 절 경고를 내지 않는다", () => {
    const body = measuredTask()
    for (const kind of ["review", "verify", "pr"]) {
      const other = body.replace("kind: work", `kind: ${kind}\npr: 123`)
      assert.equal(readSpecFrontmatter(other).format, "frontmatter")
      assert.deepEqual(goalResult(other).goals, [], kind)
    }
    const blindReview = body.replace(/row: .*/, "row: review")
    assert.equal(readSpecFrontmatter(blindReview).format, "frontmatter")
    assert.deepEqual(goalResult(blindReview).goals, [])
    assert.deepEqual(goalResult(body, ["--active", "FILE"]).goals, [])
    assert.deepEqual(goalResult(body.replace(/^---\n[\s\S]+?\n---\n/, "- 브랜치: `feat/retry`\n")).goals, [])
  })
})

test("계획의 변경 파일 중 담당 범위 밖에 있는 신규 파일만 경고한다", () => {
  const plan = "docs/features/inbox/tasks/pr-1"
  write(
    join(repo, plan, "phase-1.md"),
    ["## 변경 파일", "| 파일 | 변경 |", "| --- | --- |", "| `src/inbox/new.ts` | 신규 |", "| `dist/inbox.js` | 신규 |", "## 검증", "| `docs/example.md` | 수정 |"].join("\n"),
  )
  write(join(repo, plan, "phase-2.md"), "## Critical Files\n| `docs/other.md` | 수정 |\n")
  const file = write(
    join(specs, "plan.md"),
    [
      "---",
      "version: 1",
      "kind: work",
      "branch: feat/inbox",
      `common: "${join(specs, "spec-common.md")}"`,
      'paths: ["src/inbox/**", "docs/**"]',
      "worker: {agent: codex, model: gpt-6.1-sol, effort: medium, row: impl-planned, reason: 테스트}",
      "board: {none: 테스트}",
      "loop: {none: 테스트}",
      "permissions: [push, pr-create, review-comment]",
      "---",
      "# 받은 편지함",
      `계획은 \`${plan}/\` 에서 읽는다.`,
    ].join("\n"),
  )
  const result = lint([file])
  assert.equal(result.code, 0, result.stdout)
  assert.deepEqual(
    result.stdout
      .split("\n")
      .filter((line) => line.includes("계획 경로:"))
      .map((line) => line.split(" 가 예상")[0]),
    [`plan.md:13: 계획 경로: \`${plan}/phase-1.md\` 의 변경 파일 \`dist/inbox.js\``],
  )
})

describe("계획을 쓴 뒤 예상 경로 대조(--plan)", () => {
  const plan = (rows: string) => write(join(repo, "tasks/plan1/phase-01.md"), `## 변경 파일\n| 파일 | 변경 |\n| --- | --- |\n${rows}`)
  const check = (body: string) => run(["--repo", repo, "--plan", join(repo, "tasks/plan1"), write(join(specs, "plan-check.md"), body)])

  test("도는 작업 목록을 읽지 못하면 예상 경로 밖 파일을 한 번에 모아 내고 종료 코드 1 이다", () => {
    plan("| `src/net/retry.ts` | 수정 |\n| `src/ui/panel.ts` | 수정 |\n| `src/new.ts` | 신규 |\n")
    const r = check("# 일\n담당: `src/net/**`\n")
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /PLAN-PATHS-MISSING `src\/ui\/panel\.ts`/)
    assert.match(r.stdout, /PLAN-PATHS-MISSING `src\/new\.ts`/)
    assert.match(r.stdout, /도는 작업 목록을 읽지 못했다/)
    assert.doesNotMatch(r.stdout, /retry\.ts/)
  })

  test("모두 담당 경로 안이면 통과한다", () => {
    plan("| `src/net/retry.ts` | 수정 |\n")
    const r = check("# 일\n담당: `src/net/**`\n")
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, /PLAN-PATHS-OK/)
  })

  test("담당 경로가 없는 지시서는 대조하지 않는다", () => {
    plan("| `src/net/retry.ts` | 수정 |\n")
    assert.equal(check("# 일\n").code, 0)
  })

  test("파일 칸에 설명이 붙은 행도 읽는다", () => {
    plan("| `src/ui/panel.ts` (패널) | 수정 |\n| `src/net/retry.ts` | 수정 |\n")
    const r = check("# 일\n담당: `src/net/**`\n")
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /PLAN-PATHS-MISSING `src\/ui\/panel\.ts`/)
  })

  test("경로에 백틱이 없는 행이 있으면 통과로 내지 않고, 표 머리는 세지 않는다", () => {
    plan("| `src/net/retry.ts` | 수정 |\n| src/ui/panel.ts | 수정 |\n")
    const r = check("# 일\n담당: `src/net/**`\n")
    assert.equal(r.code, 2, r.stdout)
    assert.equal(r.stdout.match(/PLAN-PATHS-UNREAD/g)?.length, 1, r.stdout)
    assert.match(r.stdout, /PLAN-PATHS-UNREAD .*src\/ui\/panel\.ts/)
  })

  test("경로를 하나로 읽지 못하는 행이 있으면 통과로 내지 않는다", () => {
    plan("| `src/net/client.ts`, `src/ui/panel.ts` | 수정 |\n| `src/net/retry.ts` | 수정 |\n")
    const r = check("# 일\n담당: `src/net/**`\n")
    assert.equal(r.code, 2, r.stdout)
    assert.match(r.stdout, /PLAN-PATHS-UNREAD/)
    assert.doesNotMatch(r.stdout, /PLAN-PATHS-OK/)
  })

  test("변경 파일 표를 읽지 못하면 대조하지 못했다고 알리고 종료 코드 2 다", () => {
    plan("")
    const r = check("# 일\n담당: `src/net/**`\n")
    assert.equal(r.code, 2, r.stdout)
    assert.match(r.stderr, /변경 파일 표/)
  })
})

test("인계 폴더의 index를 가리킨 지시서도 변경 파일의 담당 범위를 검사한다", () => {
  const plan = join(repo, ".orch", "data/inbox/plan/pr-1")
  write(join(plan, "index.json"), JSON.stringify({ phases: [{ file: "phase-01.md" }] }))
  write(join(plan, "phase-01.md"), "## 변경 파일\n| `dist/inbox.js` | 신규 |\n")
  const result = lint([spec("handoff-plan", `담당: \`src/\`\n계획은 \`${plan}/index.json\` 에서 읽는다.`)])
  assert.equal(result.code, 0, result.stdout)
  assert.match(result.stdout, /계획 경로:.*phase-01.*dist\/inbox\.js/)
})

test("작업 트리에 없는 계획도 기준 브랜치에서 읽어 각 phase 의 담당 범위를 검사한다", () => {
  const plan = "tasks/inbox"
  const first = write(join(repo, plan, "phase-1.md"), "## 변경 파일\n| `src/a/index.ts` | 수정 |\n")
  const second = write(join(repo, plan, "phase-2.md"), "## 변경 파일\n| `dist/inbox.js` | 신규 |\n")
  git("-C", repo, "add", "-A")
  git("-C", repo, "commit", "-q", "-m", "plan")
  git("-C", repo, "update-ref", "refs/remotes/origin/main", "HEAD")
  rmSync(dirname(first), { recursive: true })
  const result = lint([spec("plan-ref", `담당: \`src/a/\`\n[계획](${plan}/index.json)`)])
  assert.equal(result.code, 0, result.stdout)
  assert.match(result.stdout, new RegExp(`계획 경로: \`${plan}/${second.split("/").at(-1)}\`.*dist/inbox\\.js`))
  assert.doesNotMatch(result.stdout, /계획 경로:.*phase-1/)
})

test("이번 PR 의 실측 결과가 배경에 없거나 다른 회차의 결과만 있으면 경고한다", () => {
  const design = "docs/features/inbox/design.md"
  write(join(repo, design), ["## 검증 전략", "- PR 1 시작 전 실측: 기존 처리 시간", "- PR 2 시작 전 실측(2026-12-13): 새 처리 시간", "```md", "- PR 2 시작 전 실측: 예시", "```"].join("\n"))
  const instruction = ["브랜치: `feat/inbox-pr2`", `설계는 \`${design}\` 에서 읽는다.`, "## 배경", "- PR 1 시작 전 실측 결과: 3초"]
  const result = lint([spec("measure", [...instruction, "## 참고", "- PR 2 시작 전 실측 결과: 1초"].join("\n"))])
  assert.equal(result.code, 0, result.stdout)
  assert.match(result.stdout, /^measure\.md:2: 시작 전 실측:.*PR 2 시작 전 실측 결과가 배경 절에 없다/m)
  assert.doesNotMatch(result.stdout, /시작 전 실측:.*PR 1/)
  const complete = lint([spec("measure-complete", [...instruction, "- PR 2 시작 전 실측 결과: 1초"].join("\n"))])
  assert.doesNotMatch(complete.stdout, /시작 전 실측:/)
})

test("다른 경로 아래의 handoff 와 git이 추적하는 루트 handoff 파일은 소스로 읽는다", () => {
  write(join(repo, "handoff/인계.ts"), "export const handoff = true\n")
  git("-C", repo, "add", "-A")
  const source = "소스 `src/handoff/new.ts`, `orca-plugin/src/handoff/development-view.ts`, `handoff/인계.ts` 를 다룬다."
  write(join(specs, "spec-common.md"), source)
  const result = lint([spec("handoff-source", `${source}\n옛 \`.orch/handoff/pending/job/body.md\` 는 옮긴다.`)])
  assert.deepEqual(
    result.stdout
      .split("\n")
      .filter((line) => line.includes("인계:"))
      .map((line) => line.split(" 는 옛")[0]),
    ["handoff-source.md:2: 인계: `handoff/pending/job/body.md`"],
  )
})

test("같은 출력 경로 지시를 새 형식에서는 오류로, 옛 형식에서는 경고로 보여 준다", () => {
  const handWritten = "PR 본문을 `pr-body-manual.md`에 쓴다."
  const header = [
    "---",
    "version: 1",
    "kind: work",
    "branch: feat/path-check",
    `common: "${join(specs, "spec-common.md")}"`,
    "paths: [src/net/client.ts]",
    "worker: {agent: codex, model: gpt-6.1-sol, effort: medium, row: impl-planned, reason: 테스트}",
    "board: {none: 테스트}",
    "loop: {none: 테스트}",
    "permissions: [pr-create]",
    "---",
  ]
  const body = ["# 경로 검사", "## 할 일", "> PR 본문을 `pr-body-example.md`에 쓴다.", "이전 `pr-body-old.md`를 읽는다."]
  const fresh = write(join(specs, "new.md"), [...header, ...body, handWritten].join("\n"))
  const blocked = lint([fresh])
  assert.equal(blocked.code, 1, blocked.stdout)
  assert.match(blocked.stdout, new RegExp(`^new\\.md:${header.length + body.length + 1}: 작업 경로:`, "m"))

  const legacy = lint([spec("old", handWritten)])
  assert.equal(legacy.code, 0, legacy.stdout)
  assert.match(legacy.stdout, /^old\.md:1: 작업 경로:/m)
  const transition = run(["--repo", repo, join(specs, "old.md")], undefined, true)
  assert.equal(transition.code, 0, transition.stdout)
  assert.match(transition.stdout, /^old\.md:1: 전환: 줄 형식 지시서는 계속 읽는다/m, "검사 대상인 줄 형식 지시서에는 전환 경고가 붙어야 한다")
  assert.doesNotMatch(blocked.stdout, /전환:/, "새 형식 지시서에는 전환 경고가 붙지 않는다")
  const readOnly = lint([write(join(specs, "read.md"), [...header, ...body].join("\n"))])
  assert.equal(readOnly.code, 0, readOnly.stdout)
  assert.doesNotMatch(readOnly.stdout, /작업 경로:/)
})

test("설정 worker.require_frontmatter 를 켜면 처음 띄우는 줄 형식 지시서만 전환 오류이고 띄운 기록이나 활성 지시서는 경고로 남는다", () => {
  const old = spec("legacy", "")
  const off = run(["--repo", repo, old], undefined, true)
  assert.equal(off.code, 0, off.stdout)
  assert.match(off.stdout, /^legacy\.md:1: 전환: 줄 형식 지시서는 계속 읽는다/m, "설정을 켜지 않으면 경고만 낸다")

  write(join(repo, ".orch", "config.json"), JSON.stringify({ worker: { require_frontmatter: true } }))
  const fresh = run(["--repo", repo, old], undefined, true)
  assert.equal(fresh.code, 1, fresh.stdout)
  assert.match(fresh.stdout, /^legacy\.md:1: 전환: 저장소 설정 worker\.require_frontmatter 가 켜져 처음 띄우는 지시서는 YAML 프론트매터를 쓴다\. `orch spec migrate /m)

  const active = run(["--repo", repo, "--active", old, old], undefined, true)
  assert.doesNotMatch(active.stdout, /처음 띄우는 지시서/, "이어 띄우는 활성 지시서는 막지 않는다")

  write(join(repo, ".orch", "state", "launched-workers", "ctx_old.json"), JSON.stringify({ dispatch: "ctx_old", worktree: join(tmp, "wt"), terminal: null, run: null, spec: old }))
  const retried = run(["--repo", repo, old], undefined, true)
  assert.equal(retried.code, 0, retried.stdout)
  assert.match(retried.stdout, /^legacy\.md:1: 전환: 줄 형식 지시서는 계속 읽는다/m, "띄운 기록이 있는 지시서는 경고만 낸다")
})

test("설정 worker.require_frontmatter 를 켠 저장소에서도 비교 리뷰 틀로 쓴 숨긴 리뷰 지시서는 처음 띄울 때 막히지 않는다", () => {
  write(join(repo, ".orch", "config.json"), JSON.stringify({ worker: { require_frontmatter: true } }))
  write(join(specs, "spec-common.md"), readFileSync(TEMPLATE, "utf8"))
  const filled = readFileSync(fileURLToPath(new URL("../../templates/spec-compare-review.md", import.meta.url)), "utf8")
    // 틀이 시키는 대로 채운 뒤 안내 주석을 지운다
    .replace(/<!--[\s\S]*?-->\n\n/, "")
    .replaceAll("{{SPECS_DIR}}", specs)
    .replaceAll("{{비교 id}}", "compare-design-20261207-1")
    .replaceAll("{{건 번호}}", "1")
    .replaceAll("{{claude 또는 codex}}", "codex")
    .replaceAll("{{에이전트}}", "codex")
    .replaceAll("{{모델}}", "gpt-6.2-sol")
    .replaceAll("{{effort}}", "medium")
    .replaceAll("{{리뷰 폴더 절대경로}}", join(tmp, "review"))
  assert.doesNotMatch(filled, /\{\{/, "틀의 자리를 모두 채워야 한다")
  const file = write(join(specs, "spec-compare-review.md"), filled)
  const read = readSpecFrontmatter(filled)
  assert.equal(read.format, "frontmatter", JSON.stringify(read))
  assert.equal(prDecisionOf(filled).decision, "no-pr", "숨긴 리뷰는 PR 을 열지 않는다")
  const r = run(["--repo", repo, file], undefined, true)
  assert.equal(r.code, 0, r.stdout)
  assert.doesNotMatch(r.stdout, /전환:/)
})

test("설정을 켠 저장소에서 영구 띄우기 이력은 지금 지시서 파일이 생긴 뒤의 행만 띄운 기록으로 본다", () => {
  const old = spec("history", "")
  write(join(repo, ".orch", "config.json"), JSON.stringify({ worker: { require_frontmatter: true } }))
  const history = join(repo, ".orch", "state", "launch-history.jsonl")
  write(history, JSON.stringify({ dispatch: "ctx_old", at: "2020-01-01T00:00:00Z", worktree: join(tmp, "wt"), spec: old }) + "\n")
  const reused = run(["--repo", repo, old], undefined, true)
  assert.equal(reused.code, 1, "정리한 옛 작업과 이름만 같은 새 지시서는 막는다")
  assert.match(reused.stdout, /처음 띄우는 지시서/)

  write(history, JSON.stringify({ dispatch: "ctx_h", at: new Date(Date.now() + 1000).toISOString(), worktree: join(tmp, "wt"), spec: old }) + "\n")
  const r = run(["--repo", repo, old], undefined, true)
  assert.equal(r.code, 0, r.stdout)
  assert.doesNotMatch(r.stdout, /처음 띄우는 지시서/)
})

test("설정을 켠 저장소에서 다른 지시서를 띄운 기록과 이력만 있으면 처음 띄우는 줄 형식 지시서를 막는다", () => {
  const old = spec("mine", "")
  const other = spec("theirs", "")
  write(join(repo, ".orch", "config.json"), JSON.stringify({ worker: { require_frontmatter: true } }))
  write(join(repo, ".orch/state/launched-workers/ctx_a.json"), JSON.stringify({ dispatch: "ctx_a", worktree: join(tmp, "wt"), terminal: null, run: null, spec: other }))
  write(join(repo, ".orch/state/launch-history.jsonl"), `${JSON.stringify({ dispatch: "ctx_b", at: new Date(Date.now() + 1000).toISOString(), worktree: join(tmp, "wt"), spec: other })}\n`)
  const r = run(["--repo", repo, old], undefined, true)
  assert.equal(r.code, 1, r.stdout)
  assert.match(r.stdout, /^mine\.md:1: 전환: .*처음 띄우는 지시서/m)
})

function commitAsOrigin(): void {
  git("-C", repo, "add", "-A")
  git("-C", repo, "commit", "-q", "-m", "base")
  git("-C", repo, "update-ref", "refs/remotes/origin/main", "HEAD")
}

function checkOverlay(over: string): { code: number | null; stdout: string } {
  const r = run(["--repo", repo, "--overlay", over, "--check-overlay"])
  return { code: r.code, stdout: r.stdout }
}

function count(text: string, needle: string): number {
  return text.split(needle).length - 1
}

describe("지시서 검사", () => {
  test("겹치는 담당 경로를 잡는다", () => {
    const a = spec("spec-net", "담당: `src/net/retry.ts`\n")
    const b = spec("spec-retry", "- 담당: `src/net/retry.ts`\n")
    const r = lint([a, b])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /spec-net\.md:1: 겹침: `src\/net\/retry\.ts` 와 spec-retry\.md 의 `src\/net\/retry\.ts`/)
  })

  test("짧은 출력은 막을 발견에 SPEC-ERROR 를 붙인다", async () => {
    const a = spec("spec-net", "담당: `src/net/retry.ts`\n")
    const b = spec("spec-retry", "- 담당: `src/net/retry.ts`\n")
    // 진입 신호(ORCH_OUTPUT)는 모듈을 읽을 때 정해지므로 inProcess 가 호출마다 다시 읽힌다
    const done = await inProcess(() => withGitExec(fake.exec, () => main(["--repo", repo, a, b], fixedRecommend(null))), {
      env: { ORCH_OUTPUT: "short" },
      runner: (argv, opts, refuse) => (argv[0] === "git" ? fake.run(argv.slice(1), { cwd: opts.cwd }) : refuse(argv, opts)),
    })
    assert.deepEqual(done.spawned, [])
    assert.equal(done.code, 1, done.stdout)
    assert.match(done.stdout, /^SPEC-ERROR .*spec-net\.md:1: 겹침: /m)
    assert.ok(
      done.stdout
        .split("\n")
        .filter(Boolean)
        .every((l) => /^SPEC-(?:ERROR|WARN) /.test(l)),
      done.stdout,
    )
  })

  test("따로인 담당 경로는 통과한다", () => {
    const a = spec("spec-net", "담당: `src/net/**`\n")
    const b = spec("spec-ui", "담당: `src/ui/**`, `docs/ui.md`\n")
    assert.deepEqual(lint([a, b]), { code: 0, stdout: "" })
  })

  test("변경 조각 폴더는 겹침이 아니고 같은 조각 파일은 겹침이다", () => {
    write(join(repo, "skills/demo/changes/old.patch.md"), "- 옛 조각\n")
    git("-C", repo, "add", "-A")
    const folder = spec("spec-folder", "담당: `skills/demo/changes/`\n")
    const glob = spec("spec-glob", "담당: `skills/demo/changes/**`\n")
    const anySkill = spec("spec-any", "담당: `skills/*/changes/`\n")
    const passed = lint([folder, glob, anySkill])
    assert.equal(passed.code, 0, passed.stdout)
    assert.doesNotMatch(passed.stdout, /겹침/)

    const sameA = spec("spec-same-a", "담당: `skills/demo/changes/same.patch.md`\n")
    const sameB = spec("spec-same-b", "담당: `skills/demo/changes/same.patch.md`\n")
    const same = lint([sameA, sameB])
    assert.equal(same.code, 1, same.stdout)
    assert.match(same.stdout, /겹침: `skills\/demo\/changes\/same\.patch\.md` 와 spec-same-b\.md 의 `skills\/demo\/changes\/same\.patch\.md`/)

    const other = spec("spec-other-file", "담당: `skills/demo/changes/other.patch.md`\n")
    const different = lint([sameA, other])
    assert.equal(different.code, 0, different.stdout)

    const folderAndFile = lint([folder, sameA])
    assert.equal(folderAndFile.code, 0, folderAndFile.stdout)

    const broad = spec("spec-broad", "담당: `skills/demo/**`\n")
    const broadAndFile = lint([broad, sameA])
    assert.equal(broadAndFile.code, 0, broadAndFile.stdout)
    assert.match(broadAndFile.stdout, /겹침 경고: `skills\/demo\/\*\*` 와 spec-same-a\.md 의 `skills\/demo\/changes\/same\.patch\.md`/)
    const broadAndFolder = lint([broad, folder])
    assert.equal(broadAndFolder.code, 0, broadAndFolder.stdout)
  })

  test("오버레이의 추가 전용 폴더는 겹침과 경로 경고에서 빠지고 같은 파일 경로는 겹침이다", () => {
    const over = overlay("- 추가 전용 폴더: `.changelog/fragments/`\n")
    const folderA = spec("spec-frag-a", "담당: `.changelog/fragments/`\n")
    const folderB = spec("spec-frag-b", "담당: `.changelog/fragments/**`\n")
    const passed = lint([folderA, folderB], over)
    assert.equal(passed.code, 0, passed.stdout)
    assert.doesNotMatch(passed.stdout, /겹침|경로:/)

    const without = lint([folderA, folderB])
    assert.equal(without.code, 0, without.stdout)
    assert.match(without.stdout, /겹침 경고: `\.changelog\/fragments\/`/)

    const sameA = spec("spec-frag-same-a", "담당: `.changelog/fragments/same.md`\n")
    const sameB = spec("spec-frag-same-b", "담당: `.changelog/fragments/same.md`\n")
    const same = lint([sameA, sameB], over)
    assert.equal(same.code, 1, same.stdout)
    assert.match(same.stdout, /겹침: `\.changelog\/fragments\/same\.md`/)

    const broad = spec("spec-frag-broad", "담당: `.changelog/**`\n")
    const broadAndFolder = lint([broad, folderA], over)
    assert.equal(broadAndFolder.code, 0, broadAndFolder.stdout)
  })

  test("코디네이터 소유 경로를 잡는다", () => {
    const a = spec("spec-adr", "담당: `docs/adr/001.md`\n")
    const r = lint([a], overlay("- 코디네이터 소유: `docs/adr/**`\n"))
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /코디네이터: `docs\/adr\/001\.md`/)
  })

  test("`./` 로 시작하는 담당 경로도 겹침과 코디네이터 소유, 다른 지시서 소유를 검사한다", () => {
    const over = overlay("- 코디네이터 소유: `docs/adr/**`, `./docs/ui.md`\n- 소유: `./src/ui/**` spec-ui\n")
    const same = lint([spec("spec-a", "담당: `./src/net/retry.ts`\n"), spec("spec-b", "담당: `src/net/retry.ts`\n")])
    assert.equal(same.code, 1, same.stdout)
    assert.match(same.stdout, /겹침: `src\/net\/retry\.ts`/)
    const coordinator = lint([spec("spec-adr", "담당: `./docs/adr/001.md`, `docs/ui.md`\n")], over)
    assert.match(coordinator.stdout, /코디네이터: `docs\/adr\/001\.md`/)
    assert.match(coordinator.stdout, /코디네이터: `docs\/ui\.md`/)
    assert.match(lint([spec("spec-c", "담당: `././src/ui/panel.ts`\n")], over).stdout, /소유: `src\/ui\/panel\.ts` 는 spec-ui 소유/)
  })

  test("저장소 전체를 뜻하는 담당 `./` 도 겹침과 코디네이터 소유를 검사한다", () => {
    for (const whole of ["./", ".", "././"]) {
      const r = lint([spec("spec-all", `담당: \`${whole}\`\n`), spec("spec-b", "담당: `src/net/retry.ts`\n")], overlay("- 코디네이터 소유: `docs/adr/**`\n"))
      assert.equal(r.code, 1, r.stdout)
      assert.match(r.stdout, /겹침 경고: .*`src\/net\/retry\.ts`/)
      assert.match(r.stdout, /코디네이터: .*`docs\/adr\/\*\*`/)
    }
  })

  test("소유 줄에 경로를 쉼표로 여러 개 적어도 주인은 통과하고 다른 지시서는 막는다", () => {
    for (const line of ["`src/net/**`, `src/ui/**` spec-net", "`src/net/**`, `src/ui/**`, spec-net", "spec-net `src/net/**`, `src/ui/**`"]) {
      const over = overlay(`- 소유: ${line}\n`)
      const owned = "담당: `src/net/client.ts`, `src/ui/panel.ts`\n"
      const owner = lint([spec("spec-net", owned)], over)
      assert.equal(owner.code, 0, owner.stdout)
      const other = lint([spec("spec-other", owned)], over)
      assert.match(other.stdout, /소유: `src\/net\/client\.ts` 는 spec-net 소유/)
      assert.match(other.stdout, /소유: `src\/ui\/panel\.ts` 는 spec-net 소유/)
    }
  })

  test("소유 계약은 그 소유자만 담당으로 가질 수 있다", () => {
    const over = overlay("- 소유: `src/net/**` spec-net\n")
    const other = spec("spec-ui", "담당: `src/net/client.ts`\n")
    const owner = spec("spec-net", "담당: `src/net/client.ts`\n")
    const r = lint([other], over)
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /소유: `src\/net\/client\.ts` 는 spec-net 소유/)
    assert.equal(lint([owner], over).code, 0)
  })

  test("없는 함수를 잡고 있는 함수는 통과한다", () => {
    const bad = spec("spec-a", "`reconnect()` 를 고친다\n")
    const good = spec("spec-b", "`connect()` 와 `Panel.render()` 를 고친다\n")
    const r = lint([bad])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /없음: `reconnect\(\)`/)
    assert.equal(lint([good]).code, 0)
  })

  test("금지 명령을 잡고, 부정 표현이나 예외 줄이면 통과한다", () => {
    const bad = spec("spec-a", "끝나면 `pkill -f node` 로 호스트를 끈다\n")
    const negated = spec("spec-b", "`pkill` 은 쓰지 않는다. 자기 PID 만 끈다\n")
    const excepted = spec("spec-c", "예외: 이 작업은 `rm -rf work/tmp` 를 한다\n")
    const over = overlay("- 금지 문구: `rm -rf`\n")
    const r = lint([bad], over)
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /금지: `pkill`/)
    assert.equal(lint([negated, excepted], over).code, 0)
  })

  test("없는 경로는 경고뿐이다", () => {
    const a = spec("spec-a", "`src/net/new-file.ts` 를 만든다. `src/net/client.ts` 와 `panel.ts` 를 고친다\n브랜치: `fix/net-retry`. 접두는 `feature/` 를 쓴다\n")
    const r = lint([a])
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, /경로: `src\/net\/new-file\.ts`/)
    // 있는 경로, 폴더 없이 적은 있는 파일 이름, 브랜치 이름과 접두는 경고하지 않는다
    assert.equal(count(r.stdout, "경로:"), 1, r.stdout)
  })

  test("복사할 자료가 가리키는 옆 폴더와 없는 .orch/data 폴더는 막지 않고 경로 경고로 알린다", () => {
    const data = join(repo, ".orch", "data", "beside")
    try {
      write(join(data, "report.md"), "결과는 `eval/a.json` 이다.\n")
      write(join(data, "eval", "a.json"), "{}")
      const a = spec("spec-beside", `조사: \`${join(data, "report.md")}\`\n자료: \`.orch/data/beside/\` 와 \`.orch/data/gone/\`\n`)
      const r = run(["--repo", repo, a], {}, true)
      const found = r.stdout.split("\n").filter((line) => line.includes(": 경로: "))
      assert.equal(found.length, 1, r.stdout)
      assert.match(found[0], /spec-beside\.md:2: 경로: 폴더 `\.orch\/data\/gone\/` 가 저장소에 없다/)
      const b = spec("spec-beside-only", `조사: \`${join(data, "report.md")}\`\n`)
      const only = run(["--repo", repo, b], {}, true)
      assert.match(only.stdout, /spec-beside-only\.md:1: 경로: `report\.md` 옆의 `eval\/` /)
      assert.doesNotMatch(only.stdout, /SPEC-ERROR.*경로/)
    } finally {
      rmSync(data, { recursive: true, force: true })
    }
  })

  test("본문 백틱의 없는 절대경로, 홈 경로, 저장소 폴더는 경로 경고를 내고, 있는 경로와 새로 만든다는 줄, 코드 블록과 인계 자리는 조용하다", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "spec-lint-home-")))
    try {
      write(join(home, "tools", "check.ts"), "")
      const a = spec(
        "spec-a",
        [
          "측정 도구는 `src/net/experiments/` 의 것을 다시 쓴다.",
          "점검은 `node ~/tools/check.ts <파일>` 과 `node ~/tools/gone.ts` 로 한다.",
          "근거는 `/Users/nonexistent-orch-lint/gone/` 에 있다.",
          // 있는 폴더와 파일, 저장소 밖 첫 마디(접두, 로컬 폴더), 자리표시는 조용하다
          "`src/net/` 와 `docs/adr/` 를 본다. 브랜치 접두는 `feature/`, 화면은 `.orch/scratch/` 에 둔다. `docs/<기능>/` 도 있다.",
          `실행기는 \`${process.execPath}\` 이다.`,
          "`src/net/bench/` 를 새로 만든다.",
          "반환은 `/Users/nonexistent-orch-lint/.orch/from-workers/pending/a/` 에 둔다.",
          "```bash",
          "node ~/tools/fenced-gone.ts src/net/fenced/",
          "`node ~/tools/fenced-tick.ts`",
          "```",
        ].join("\n"),
      )
      const r = run(["--repo", repo, a], { HOME: home }, true)
      const found = r.stdout.split("\n").filter((line) => line.includes(": 경로: "))
      assert.deepEqual(
        found.map((line) => /경로: (?:폴더 )?`([^`]+)`/.exec(line)?.[1]),
        ["src/net/experiments/", "~/tools/gone.ts", "/Users/nonexistent-orch-lint/gone/"],
        r.stdout,
      )
      assert.match(found[0], /spec-a\.md:1: 경로: 폴더 `src\/net\/experiments\/` 가 저장소에 없다/)
      assert.match(found[1], /spec-a\.md:2: 경로: `~\/tools\/gone\.ts` 가 디스크에 없다/)
      // 경고라 띄우기를 막지 않는다. 반환 자리는 「인계」 가 따로 본다
      assert.doesNotMatch(r.stdout, /from-workers\/pending\/a\/` 가 디스크/, r.stdout)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("담당 경로에 맞는 파일이 없으면 경로 경고를 내고, 있는 파일과 glob, 조각 폴더, 자리표시는 조용하다", () => {
    const missingAbs = join(tmp, "nowhere", "gone.md")
    const a = spec(
      "spec-a",
      `담당: \`src/net/client.ts\`, \`src/ui/**\`, \`src/net/gone.ts\`, \`src/db/**\`\n담당: \`skills/x/changes/\`, \`<폴더>/a.ts\`, \`${missingAbs}\`, \`${join(repo, "src")}\`\n`,
    )
    const r = lint([a])
    assert.equal(r.code, 0, r.stdout)
    const found = r.stdout.split("\n").filter((line) => line.includes(": 경로: 담당"))
    assert.deepEqual(
      found.map((line) => /담당 `([^`]+)`/.exec(line)?.[1]),
      ["src/net/gone.ts", "src/db/**", missingAbs],
      r.stdout,
    )
    assert.match(found[0], /spec-a\.md:1: 경로: 담당 `src\/net\/gone\.ts` 에 맞는 파일이 저장소에 없다\(새 파일이면 무시\)/)
  })

  test("담당 경로가 orch scripts 폴더 규칙 밖 폴더면 허용 목록과 함께 경고하고, 묶음과 lib 는 조용하며 막지 않는다", () => {
    // 담당 `skills/orch/scripts/guard/**` 가 폴더 규칙을 어겨 전체 테스트에서야 실패한 사례(PR #833)를 띄우기 전에 알린다
    const a = spec(
      "spec-folder",
      "담당: `skills/orch/scripts/guard/**`, `skills/orch/scripts/spec/spec-lint.ts`, `skills/orch/scripts/lib/new.ts`\n담당: `skills/orch/scripts/*/x.ts`, `skills/orch/scripts/doctor/orch-doctor.ts`\n",
    )
    const r = run(["--repo", repo, a])
    assert.equal(r.code, 0, `폴더 경고는 막을 발견이 아니라 종료 코드 0 이어야 한다\n${r.stdout}`)
    const found = r.stdout.split("\n").filter((line) => line.includes(": 폴더: "))
    assert.equal(found.length, 1, `guard 폴더만 경고해야 한다\n${r.stdout}`)
    assert.match(found[0], /spec-folder\.md:1: 폴더: 담당 `skills\/orch\/scripts\/guard\/\*\*` 의 `guard` 는/)
    // 허용 목록은 명령 표의 묶음과 core, lib, handlers 를 함께 보여 준다
    assert.match(found[0], /허용: .*\bcore\b/)
    assert.match(found[0], /허용: .*\blib\b/)
    assert.match(found[0], /허용: .*\bspec\b/)
    assert.match(r.stderr, /막을 발견 0건/)
    assert.match(r.stderr, /폴더 경고 1건/)
  })

  test("폴더 규칙 판정은 묶음, core, lib, handlers 를 통과시키고 glob 폴더와 scripts 바로 아래 파일과 다른 경로는 보지 않는다", () => {
    assert.equal(scriptFolderOutsideRule("skills/orch/scripts/guard/**"), "guard")
    assert.equal(scriptFolderOutsideRule("./skills/orch/scripts/guard/a.ts"), "guard")
    for (const folder of [...GROUPS, ...SCRIPT_BASE_DIRS]) {
      assert.equal(scriptFolderOutsideRule(`skills/orch/scripts/${folder}/a.ts`), null, folder)
    }
    for (const glob of ["skills/orch/scripts/**", "skills/orch/scripts/*/a.ts", "skills/orch/scripts/doctor/orch-doctor.ts", "skills/plan/scripts/guard/a.ts", "src/guard/a.ts"]) {
      assert.equal(scriptFolderOutsideRule(glob), null, glob)
    }
  })

  test("프론트매터 paths 의 없는 경로도 그 줄 번호로 경고하고, 활성 지시서로만 넘긴 것은 보지 않는다", () => {
    const header = [
      "---",
      "version: 1",
      "kind: work",
      'branch: "fix/a"',
      `common: "${join(specs, "spec-common.md")}"`,
      "worker: {agent: codex, model: gpt-6.2-sol, effort: medium, row: impl-explore, reason: 테스트}",
      "board: {new: true}",
      "loop: {none: 테스트}",
      "permissions: []",
      'paths: ["src/net/client.ts", "src/net/missing.ts"]',
      "---",
    ]
    const file = write(join(specs, "new.md"), [...header, "# 담당 경로", "## 할 일", "- 고친다"].join("\n") + "\n")
    const r = run(["--repo", repo, file], undefined, true)
    assert.match(r.stdout, /new\.md:\d+: 경로: 담당 `src\/net\/missing\.ts`/, r.stdout)
    assert.equal(count(r.stdout, ": 경로: 담당"), 1, r.stdout)
    const other = spec("spec-b", "담당: `src/ui/**`\n")
    const active = run(["--repo", repo, "--active", file, other], undefined, true)
    assert.doesNotMatch(active.stdout, /경로: 담당/, active.stdout)
  })

  test("from-workers 의 두 꼴 밖 경로와 한 번 쓰는 파일은 오류다", () => {
    const a = spec(
      "spec-handoff",
      [
        "PR 답변을 `from-workers/review-reply.md` 에 둔다",
        "측정은 `from-workers/measure.tsv` 에 둔다",
        "미리보기는 `from-workers/pr-77/preview.html` 에 둔다",
        "PR 파일은 `from-workers/pr-77/review-reply.md` 에 둔다",
        "대신 게시할 본문은 `from-workers/pending/<워크트리 이름>/body.md` 와 `from-workers/pr-<PR 번호>/body.md` 에 둔다",
        "옛 자리 `.omc/handoffs/specs/` 는 옮긴다",
      ].join("\n") + "\n",
    )
    const r = lint([a])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /인계: `from-workers\/review-reply\.md` 는 `pr-<번호>\/` 나/)
    assert.match(r.stdout, /인계: `from-workers\/measure\.tsv`/)
    assert.match(r.stdout, /인계: `from-workers\/pr-77\/preview\.html` 는 한 번 쓰는 파일/)
    assert.equal(count(r.stdout, "인계:"), 3, r.stdout)
  })

  test("orch 루트 밖 from-workers 경로는 인계 오류이고 orch 루트 안은 꼴만 본다", () => {
    const bad = spec(
      "spec-root",
      [
        "보고는 `/Users/me/personal/fos-skills/from-workers/pending/review/report.md` 에 둔다",
        "워크트리는 `worktrees/foo/from-workers/pending/review/report.md` 에 둔다",
        "상대는 `../from-workers/pending/review/report.md` 와 `./from-workers/pending/review/report.md` 에 둔다",
        "홈은 `~/repo/from-workers/pending/review/report.md` 에 둔다",
      ].join("\n") + "\n",
    )
    const badRun = lint([bad])
    assert.equal(badRun.code, 1, badRun.stdout)
    for (const shown of [
      "/Users/me/personal/fos-skills/from-workers/pending/review/report.md",
      "worktrees/foo/from-workers/pending/review/report.md",
      "../from-workers/pending/review/report.md",
      "./from-workers/pending/review/report.md",
      "~/repo/from-workers/pending/review/report.md",
    ]) {
      assert.ok(badRun.stdout.includes(`인계: \`${shown}\` 는 orch 루트 밖에 있다`), badRun.stdout)
    }
    assert.ok(
      badRun.stdout.includes(
        `${join(
          withFake(() => orchDir(repo)),
          "from-workers",
        )}/`,
      ),
      badRun.stdout,
    )
    assert.equal(count(badRun.stdout, "인계:"), 5, badRun.stdout)

    const good = spec(
      "spec-ok",
      [
        "짧은 경로는 `from-workers/pending/<워크트리 이름>/body.md` 다",
        "orch 안은 `.orch/from-workers/pending/review/report.md` 다",
        "절대 orch 는 `/Users/me/personal/fos-skills/.orch/from-workers/pr-7/review-reply.md` 다",
        "명령 치환은 `$(orch paths root)/from-workers/pending/review/report.md` 와 `$( orch paths root )/from-workers/pending/review/report.md` 다",
        "한 번 쓰는 파일은 `.orch/from-workers/pr-7/preview.html` 이다",
        "다른 명령은 `$(not orch)/from-workers/pending/review/report.md` 다",
      ].join("\n") + "\n",
    )
    const goodRun = lint([good])
    assert.equal(goodRun.code, 1, goodRun.stdout)
    assert.match(goodRun.stdout, /인계: `from-workers\/pr-7\/preview\.html` 는 한 번 쓰는 파일/)
    assert.ok(goodRun.stdout.includes("인계: `$(not orch)/from-workers/pending/review/report.md` 는 orch 루트 밖에 있다"), goodRun.stdout)
    assert.equal(count(goodRun.stdout, "인계:"), 2, goodRun.stdout)
    assert.equal(count(goodRun.stdout, "루트 밖에"), 1, goodRun.stdout)
  })

  test("ORCH_DIR 로 옮긴 orch 루트의 절대 경로는 통과하고 그 밖은 인계 오류다", () => {
    const control = join(repo, "control")
    const inside = `${control}/from-workers/pending/worker/body.md`
    const outside = `${repo}/from-workers/pending/worker/body.md`
    const preview = `${control}/from-workers/pr-7/preview.html`
    const env = { ORCH_DIR: control }
    const ok = lint([spec("spec-moved-ok", `보고는 \`${inside}\` 에 둔다`)], undefined, env)
    assert.equal(ok.code, 0, ok.stdout)
    const bad = lint([spec("spec-moved-bad", `보고는 \`${outside}\` 에 둔다`)], undefined, env)
    assert.equal(bad.code, 1, bad.stdout)
    assert.ok(bad.stdout.includes(`인계: \`${outside}\` 는 orch 루트 밖에 있다`), bad.stdout)
    assert.ok(bad.stdout.includes(`${control}/from-workers/`), bad.stdout)
    assert.equal(count(bad.stdout, "루트 밖에"), 1, bad.stdout)
    const once = lint([spec("spec-moved-preview", `미리보기는 \`${preview}\` 이다`)], undefined, env)
    assert.equal(once.code, 1, once.stdout)
    assert.match(once.stdout, /인계: `from-workers\/pr-7\/preview\.html` 는 한 번 쓰는 파일/)
    assert.equal(count(once.stdout, "루트 밖에"), 0, once.stdout)
  })

  test("Markdown 링크와 문장 괄호는 from-workers 접두가 아니다", () => {
    const file = spec(
      "spec-md",
      [
        "링크는 [본문](.orch/from-workers/pending/worker/body.md) 다",
        "명령 링크는 [본문]($(orch paths root)/from-workers/pending/worker/body.md) 다",
        "괄호는 본문(from-workers/pending/worker/body.md) 다",
        "나쁜 링크는 [본문](/Users/me/personal/fos-skills/from-workers/pending/worker/body.md) 다",
      ].join("\n"),
    )
    const r = lint([file])
    assert.equal(r.code, 1, r.stdout)
    assert.ok(r.stdout.includes("인계: `/Users/me/personal/fos-skills/from-workers/pending/worker/body.md` 는 orch 루트 밖에 있다"), r.stdout)
    assert.equal(count(r.stdout, "루트 밖에"), 1, r.stdout)
    assert.equal(count(r.stdout, "인계:"), 1, r.stdout)
  })

  test("공백이 있는 orch 루트 절대 경로는 통과하고 다른 공백 경로는 인계 오류다", () => {
    const control = join(repo, "control files")
    const inside = `${control}/from-workers/pending/worker/body.md`
    const outside = `${join(repo, "other files")}/from-workers/pending/worker/body.md`
    const env = { ORCH_DIR: control }
    const ok = lint([spec("spec-space-ok", `보고는 \`${inside}\` 에 둔다`)], undefined, env)
    assert.equal(ok.code, 0, ok.stdout)
    const bad = lint([spec("spec-space-bad", `보고는 \`${outside}\` 에 둔다`)], undefined, env)
    assert.equal(bad.code, 1, bad.stdout)
    assert.ok(bad.stdout.includes("인계: `files/from-workers/pending/worker/body.md` 는 orch 루트 밖에 있다"), bad.stdout)
    assert.equal(count(bad.stdout, "루트 밖에"), 1, bad.stdout)
  })

  test("따옴표로 감싼 orch paths root 는 통과하고 다른 명령은 인계 오류다", () => {
    const ok = lint([
      spec(
        "spec-quote-ok",
        [
          '큰따옴표는 `"$(orch paths root)"/from-workers/pending/worker/report.md` 다',
          '공백은 `"$( orch paths root )"/from-workers/pending/worker/report.md` 다',
          "작은따옴표는 `'$(orch paths root)'/from-workers/pending/worker/report.md` 다",
        ].join("\n"),
      ),
    ])
    assert.equal(ok.code, 0, ok.stdout)
    const bad = lint([spec("spec-quote-bad", '다른 명령은 `"$(not orch)"/from-workers/pending/worker/report.md` 다')])
    assert.equal(bad.code, 1, bad.stdout)
    assert.equal(count(bad.stdout, "루트 밖에"), 1, bad.stdout)
    const once = lint([spec("spec-quote-once", '미리보기는 `"$(orch paths root)"/from-workers/pr-7/preview.html` 이다')])
    assert.equal(once.code, 1, once.stdout)
    assert.match(once.stdout, /인계: `from-workers\/pr-7\/preview\.html` 는 한 번 쓰는 파일/)
    assert.equal(count(once.stdout, "루트 밖에"), 0, once.stdout)
  })

  test("orch 루트나 접두 없는 옛 handoff 경로는 from-workers 로 옮기도록 안내한다", () => {
    const r = lint([spec("spec-old", "본문은 `$(orch paths root)/handoff/pending/old/body.md` 에 두고 짧게는 `handoff/pr-3/x.md` 다")])
    assert.equal(r.code, 1, r.stdout)
    const fromWorkers = join(
      withFake(() => orchDir(repo)),
      "from-workers",
    )
    assert.ok(r.stdout.includes(`인계: \`handoff/pending/old/body.md\` 는 옛 자리라 아무도 읽지 않는다. worker 가 돌려줄 파일은 \`${fromWorkers}/pending/old/body.md\` 에 둔다`), r.stdout)
    assert.equal(count(r.stdout, "옛 자리라"), 2, r.stdout)
  })

  test("옛 경로를 옮긴 대응이 있고 그 파일이 남아 있으면 코디네이터 입력으로 보고 지시서 첨부 자리를 안내한다", () => {
    const root = withFake(() => orchDir(repo))
    const moved = write(join(root, "from-workers", "pending", "other", "audit.md"), "감사 표")
    write(join(root, "state", "from-workers-moves.json"), JSON.stringify({ migratedAt: "x", moves: [{ from: join(root, "handoff", "pending", "other", "audit.md"), to: moved, at: "x" }] }))
    const r = lint([spec("spec-audit", "감사 표는 `.orch/handoff/pending/other/audit.md` 를 읽는다")])
    assert.equal(r.code, 1, r.stdout)
    assert.ok(r.stdout.includes(`옮긴 곳 \`${moved}\` 은 코디네이터 입력이라 \`${join(root, "specs", "audit")}/\` 에 둔다`), r.stdout)
  })

  test("이미 있는 from-workers/ 파일을 자기 반환 자리 밖에서 가리키면 코디네이터 입력이라 오류이고 자기 자리와 재개 절은 통과한다", () => {
    const root = withFake(() => orchDir(repo))
    write(join(root, "from-workers", "pending", "other", "audit.md"), "감사 표")
    write(join(root, "from-workers", "pending", "fake", "result.md"), "앞 worker 결과")
    const input = lint([spec("spec-input", "감사 표는 `.orch/from-workers/pending/other/audit.md` 를 읽는다")])
    assert.equal(input.code, 1, input.stdout)
    assert.ok(
      input.stdout.includes(`인계: \`from-workers/pending/other/audit.md\` 는 이미 있는 파일이라 코디네이터 입력으로 본다. worker 에게 줄 입력은 \`${join(root, "specs", "input")}/\` 에 두고`),
      input.stdout,
    )
    // 브랜치 feat/fake 의 워크트리 이름(fake)이 자기 반환 자리다
    const own = lint([spec("spec-own", "앞 결과는 `.orch/from-workers/pending/fake/result.md` 다")])
    assert.equal(own.code, 0, own.stdout)
    const resume = lint([spec("spec-resume", "## 재개\n앞 worker 의 감사 결과 `.orch/from-workers/pending/other/audit.md` 를 읽고 이어 간다")])
    assert.equal(resume.code, 0, resume.stdout)
    const unborn = lint([spec("spec-unborn", "결과는 `.orch/from-workers/pending/other/new.md` 에 둔다")])
    assert.equal(unborn.code, 0, "아직 없는 반환 파일은 꼴만 본다")
  })

  test("지시서 첨부를 orch paths root 셸 치환으로 적으면 오류이고 .orch/specs/ 는 통과한다", () => {
    const bad = lint([spec("spec-attach", "입력은 `$(orch paths root)/specs/attach/table.md` 다")])
    assert.equal(bad.code, 1, bad.stdout)
    assert.match(bad.stdout, /첨부: `\$\(orch paths root\)\/specs\/attach\/table\.md` 는 worker 사본 복사기가 풀지 못한다\. `\.orch\/specs\/attach\/` 나 절대경로로 적는다/)
    assert.equal(lint([spec("spec-attach", "입력은 `.orch/specs/attach/table.md` 다")]).code, 0)
  })

  test("data 경로는 지시서의 보드 항목 id 폴더여야 한다", () => {
    const a = spec(
      "spec-data",
      "보드 항목 id: `item-a`\n기준값은 `.orch/data/item-a/base.json` 에 둔다\n도구는 `.orch/data/tools/run.ts` 에 둔다\n자리는 `$(orch paths root)/data/<보드 항목 id>/` 다\n",
    )
    const r = lint([a])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /자료: `data\/tools` 는 `data\/item-a\/` 로 둔다/)
    assert.equal(count(r.stdout, "자료:"), 1, r.stdout)
  })

  test("첫 글자 뒤의 한글도 식별자 글자로 본다", () => {
    // 첫 글자는 ASCII 여야 하고 뒤는 Python 의 \w 처럼 유니코드 글자를 받는다
    write(join(repo, "src/kr.ts"), "export function get값() {}\n")
    git("-C", repo, "add", "-A")
    assert.equal(lint([spec("spec-kr", "`get값()` 을 고친다\n")]).code, 0)
    const r = lint([spec("spec-kr2", "`put값()` 을 고친다\n")])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /없음: `put값\(\)`/)
  })

  test("제목 줄도 보드 항목 id 도 없으면 고르는 순서와 첫 줄 예시를 경고한다", () => {
    const bare = write(join(specs, "spec-bare.md"), `공통 지시서를 먼저 읽는다.\n\n## 할 일\n루프 없이: 설정만 바꾼다\n- 고친다\n${SELECTED}\n${BRANCH}\n`)
    const r = run(["--repo", repo, bare])
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, /^spec-bare\.md:1: 제목: .*업무 연결 줄의 제목, `## 목표` 첫 문장, id 순으로 고른다\. 첫 줄 예: `# .+`$/m)
    assert.match(r.stderr, /제목 경고 1건/)
    const named = write(join(specs, "spec-named.md"), `공통 지시서를 먼저 읽는다.\n보드 항목 id: \`chart\`\n${SELECTED}\n${BRANCH}\n${NO_LOOP}\n`)
    assert.deepEqual(lint([named]), { code: 0, stdout: "" })
  })

  test("보드 항목 id 줄에 설명이 붙으면 보드 경고를 내고 종료 코드는 0 이다. id 만 있으면 조용하다", () => {
    const noted = write(join(specs, "spec-noted.md"), `# 제목\n보드 항목 id: 326-eval-resume (이 PR 은 5단계)\n${SELECTED}\n${BRANCH}\n${NO_LOOP}\n`)
    const r = run(["--repo", repo, noted])
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, /^spec-noted\.md:2: 보드: .*설명은 다른 줄로 옮긴다.*\(326-eval-resume\)$/m)
    assert.match(r.stderr, /보드 경고 1건/)
    assert.match(r.stderr, /경로 경고 0건/)
    const plain = write(join(specs, "spec-plain.md"), `# 제목\n보드 항목 id: \`326-eval-resume\`\n${SELECTED}\n${BRANCH}\n${NO_LOOP}\n`)
    assert.deepEqual(lint([plain]), { code: 0, stdout: "" })
  })

  test("공통 지시서의 백틱 명령 속 절대경로와 홈 경로가 없으면 경로 경고를 내고, 있는 경로와 자리표시는 조용하다", () => {
    const a = spec("spec-a", "담당: `src/a/**`")
    const home = realpathSync(mkdtempSync(join(tmpdir(), "spec-lint-home-")))
    try {
      write(join(home, "tools", "check.ts"), "")
      write(
        join(specs, "spec-common.md"),
        [
          "## 공통 규칙",
          "",
          "- 문서는 `python3 ~/tools/korean-style-check.py <파일>` 로 점검한다.",
          `- 검사는 \`node ~/tools/check.ts <파일>\` 와 \`${process.execPath} --version\` 로 한다.`,
          // 임시 폴더 아래 경로는 「임시」 몫이라 경로 검사에서 빼므로, 없는 절대경로는 임시 폴더 밖에서 고른다
          "- 옛 경로 `/Users/nonexistent-orch-lint/gone/old.ts` 도 적혀 있다.",
          "- `/orch` 명령, `{{ROOT}}/a/b.ts`, `$HOME/x/y.ts`, `/tmp/claude-1/a.md`, `<경로>/a.ts` 는 보지 않는다.",
          // API 주소, 줄 번호와 앵커가 붙은 있는 파일, 새로 만들 출력 파일, 들여쓴 코드 블록은 조용하다
          "- API 는 `/v1/runs` 와 `GET /api/agents/1` 이다.",
          "- 근거는 `~/tools/check.ts:12`, `~/tools/check.ts:12-20`, `~/tools/check.ts#L3` 이다.",
          "- 결과는 `node ~/tools/check.ts --out ~/reports/new-report.md` 와 `node ~/tools/check.ts > ~/logs/new.log` 로 남긴다.",
          "",
          "    node ~/tools/indented-missing.ts",
          "",
          "```bash",
          "node ~/tools/fenced-missing.ts",
          "```",
          "",
        ].join("\n"),
      )
      const r = run(["--repo", repo, a], { HOME: home }, true)
      assert.equal(r.code, 0, r.stdout)
      const found = r.stdout.split("\n").filter((line) => line.includes(": 경로: "))
      assert.deepEqual(
        found.map((line) => /경로: `([^`]+)`/.exec(line)?.[1]),
        ["~/tools/korean-style-check.py", "/Users/nonexistent-orch-lint/gone/old.ts"],
        r.stdout,
      )
      assert.match(found[0], /spec-common\.md:3: 경로: /)
      assert.match(r.stderr, /경로 경고 2건/)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("REQ2: Grok 을 고른 지시서 본문에 결제나 잠금 낱말이 있으면 첫 줄에 Grok 경고 한 줄을 내고 막지는 않는다", () => {
    const spec = (agent: string, body: string) =>
      [
        "# 작은 수정",
        "허락: push 와 PR 생성을 사용자가 허락했다.",
        agent === "grok"
          ? "worker 선택: `grok` `grok-4.7` effort `high`. 행: small-fix. 이유: 정해진 작은 수정. 후보 밖: 사용자 지정."
          : "worker 선택: `codex` `gpt-6.1-sol` effort `low`. 행: small-fix. 이유: 정해진 작은 수정.",
        BRANCH,
        NO_LOOP,
        body,
        "",
      ].join("\n")
    const risky = write(join(specs, "spec-grok.md"), spec("grok", "결제 취소 뒤 잠금 해제 순서를 고친다.\n환불도 본다."))
    const r = run(["--repo", repo, risky])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.stdout.match(/: Grok: /g)?.length, 1, r.stdout)
    assert.match(r.stdout, /spec-grok\.md:7: Grok: 본문의 `결제` 는 결제나 잠금 경로의 일로 보인다/)
    assert.match(r.stderr, /Grok 경고 1건/)
    // 낱말이 코드 블록 안에만 있거나 Grok 이 아니면 조용하다
    const fenced = write(join(specs, "spec-grok-fenced.md"), spec("grok", "```\npayment.lock()\n```"))
    const codex = write(join(specs, "spec-codex.md"), spec("codex", "결제 취소 뒤 잠금 해제 순서를 고친다."))
    for (const file of [fenced, codex]) assert.doesNotMatch(run(["--repo", repo, file]).stdout, /Grok:/, file)
  })

  test("Grok 을 고른 지시서가 스펙을 맡으면 단계 줄에 경고 한 줄을 내고 실행을 막지 않는다", () => {
    const runStage = (agent: "grok" | "codex", stages: string) => {
      const worker = agent === "grok" ? "agent: grok, model: grok-4.7, effort: high, outside: 사용자 지정" : "agent: codex, model: gpt-6.2-sol, effort: medium"
      const header = [
        "---",
        "version: 1",
        "kind: work",
        "branch: feat/write-spec",
        `common: "${join(specs, "spec-common.md")}"`,
        `worker: {${worker}, row: design, reason: 요구사항 확인}`,
        "board: {none: 테스트}",
      ]
      const lines = [...header, `loop: {new: true, stages: ${stages}}`, "permissions: []", "---", "# 요구사항 확인", "## 할 일", "요구사항을 정리한다.", ""]
      const file = write(join(specs, "write-spec.md"), lines.join("\n"))
      const result = run(["--repo", repo, file])
      assert.equal(result.code, 0, result.stdout + result.stderr)
      return { ...result, stageLine: header.length + 1 }
    }
    for (const stages of ["spec", "spec technical-design"]) {
      const result = runStage("grok", stages)
      assert.equal(result.stdout.match(/: Grok: /g)?.length, 1, result.stdout)
      assert.match(result.stdout, new RegExp(`^write-spec\\.md:${result.stageLine}: Grok: .*spec 단계`, "m"))
      assert.match(result.stderr, /Grok 경고 1건/)
    }
    assert.doesNotMatch(runStage("grok", "technical-design").stdout, /: Grok: /)
    assert.doesNotMatch(runStage("codex", "spec").stdout, /: Grok: /)
  })

  test("원격 조회를 허락하고 Codex 를 고른 지시서는 실행을 막고 Claude 선택을 안내한다", () => {
    const header = (permission: string, agent: string) =>
      [
        "# 원격",
        `허락: ${permission}`,
        agent === "codex"
          ? "worker 선택: `codex` `gpt-6.1-sol` effort `medium`. 행: impl-explore. 이유: 탐색."
          : "worker 선택: `claude` `claude-opus-5-5` effort `medium`. 행: impl-explore. 이유: 원격 조회. 후보 밖: ssh 가 필요하다.",
        BRANCH,
        NO_LOOP,
        "",
      ].join("\n")
    for (const permission of [
      "`ssh homeserver` 읽기 전용 조회를 허락했다.",
      "홈서버 조회를 허락했다.",
      "원격 조회와 PR 생성을 허락했다.",
      "홈서버 접속을 허락했다, 배포는 하지 않는다.",
      "홈서버 접속하고 배포는 하지 않는다.",
      "홈서버 접속, 다만 배포는 하지 않는다.",
      "홈서버 접속은 하지 않는다. 원격 조회를 허락했다.",
    ]) {
      const file = write(join(specs, "spec-remote.md"), header(permission, "codex"))
      const r = run(["--repo", repo, file])
      assert.equal(r.code, 1, r.stdout)
      assert.match(r.stdout, /spec-remote\.md:2: 원격: .*codex.*claude/, permission)
      assert.match(r.stdout, /이유: 후보 밖: 원격 조회/)
      assert.match(r.stderr, /막을 발견 1건/)
    }
    // claude 를 골랐거나, 허락 줄이 아닌 곳에서 ssh 를 말하거나, 이미 띄운 지시서면 조용하다
    const quiet = [
      write(join(specs, "spec-claude.md"), header("`ssh homeserver` 조회를 허락했다.", "claude")),
      write(join(specs, "spec-elsewhere.md"), header("PR 생성을 허락했다.", "codex").replace("## 할 일", "ssh 키는 건드리지 않는다.\n## 할 일")),
      // 원격 조회를 막거나, 원격 낱말이 있어도 조회·접속이 아닌 허락이다
      ...[
        "홈서버에는 접속하지 않는다.",
        "ssh 는 쓰지 않는다.",
        "원격 조회는 하지 않는다.",
        "홈서버 저장소 문서 수정을 허락했다.",
        "git push(SSH remote)를 허락했다.",
        "홈서버 접속, 배포는 하지 않는다.",
        "홈서버 접속, 로그 조회, 배포는 하지 않는다.",
        "홈서버 접속, 배포는 하지 않는다, PR 생성을 허락했다.",
        "원격 조회는 코디네이터가 하고 worker 는 하지 않는다.",
      ].map((permission, at) => write(join(specs, `spec-deny-${at}.md`), header(permission, "codex"))),
      write(join(specs, "spec-deny-object.md"), header("홈서버 접속, 로그 조회를 금지한다.", "codex")),
      write(join(specs, "spec-deny-no-particle.md"), header("홈서버 접속, 배포 금지.", "codex")),
    ]
    for (const file of quiet) {
      const r = run(["--repo", repo, file])
      assert.equal(r.code, 0, r.stdout)
      assert.doesNotMatch(r.stdout, /원격:/, file)
    }
    const active = write(join(specs, "spec-active.md"), header("`ssh homeserver` 조회를 허락했다.", "codex"))
    assert.doesNotMatch(run(["--repo", repo, "--active", active, quiet[0]]).stdout, /원격:/)
  })

  test("틀에 독립 검토와 하위 에이전트 규칙 표지가 있고, 독립 검토 규칙은 critic 을 다루지 않으며 옛 두 표지는 없다", () => {
    const template = readFileSync(TEMPLATE, "utf8")
    const rules = ruleBodies(template)
    // 표지 줄과 그 아래 하위 bullet 이 한 규칙이다
    const review = rules.get("review-in-worker")?.body
    assert.ok(review, "review-in-worker 줄이 있다")
    const parallel = rules.get("subagent-parallel-only")?.body
    assert.ok(parallel, "subagent-parallel-only 줄이 있다")
    assert.doesNotMatch(review, /critic/)
    // 옛 두 표지는 틀에서 빠졌다
    assert.ok(!rules.has("review-subagents") && !rules.has("wait-subagent"))
  })

  test("틀의 독립 리뷰 규칙은 켜는 설정, 기본값의 근거, 절차 문서를 적고 하위 에이전트 규칙이 그 리뷰를 허용한다", () => {
    const rules = ruleBodies(readFileSync(TEMPLATE, "utf8"))
    const rule = rules.get("independent-review")?.body
    assert.ok(rule, "independent-review 줄이 있다")
    for (const text of ["review.independent", "review_checks", "trusted_bots", "skills/orch/templates/independent-review.md"]) assert.ok(rule.includes(text), text)
    assert.match(rules.get("subagent-parallel-only")?.body ?? "", /준비됨 전의 독립 리뷰/)
  })

  test("임시 폴더 아래 경로를 가리키면 임시 경고를 내고 종료 코드는 0 이다", () => {
    const a = spec(
      "spec-temp",
      [
        "회신은 `/tmp/reply-1.md` 에 있다.",
        "목록: /private/tmp/list.txt, 결과는 $TMPDIR/out.json 과 ${TMPDIR}/a.log",
        "초안: `/Users/me/.claude/scratchpad/draft.md`, /var/folders/x/T/notes.md",
        "PR 본문 파일은 세션 임시 폴더(scratchpad, 없으면 `$TMPDIR`)에 쓴다.",
        "예외: 테스트는 `/tmp/fixture` 를 쓴다",
      ].join("\n"),
    )
    const r = run(["--repo", repo, a])
    assert.equal(r.code, 0, r.stdout)
    for (const [no, path] of [
      [1, "/tmp/reply-1.md"],
      [2, "/private/tmp/list.txt"],
      [2, "$TMPDIR/out.json"],
      [2, "${TMPDIR}/a.log"],
      [3, "/Users/me/.claude/scratchpad/draft.md"],
      [3, "/var/folders/x/T/notes.md"],
    ] as const) {
      assert.ok(r.stdout.includes(`spec-temp.md:${no}: 임시: \`${path}\` 는 임시 폴더라`), `${path}\n${r.stdout}`)
    }
    assert.equal(count(r.stdout, ": 임시: "), 6, r.stdout)
    assert.match(r.stderr, /임시 경고 6건/)
  })

  test("재개 절이 임시 경로를 가리키면 재개 절 안내가 붙은 임시 경고를 내고, 다른 절의 경고에는 붙지 않는다", () => {
    const a = spec(
      "spec-resume",
      [
        "## 할 일",
        "루프 없이: 작은 고침이다.",
        "측정은 `/tmp/measure.md` 를 본다.",
        "## 재개",
        "앞 worker 의 측정 보고서는 `/var/folders/ab/T/report.md` 와 $TMPDIR/mk-review.py 에 있다.",
        "- 커밋 abc123 까지 끝났다.",
        "## 완료 기준",
        "결과는 /tmp/after.md 에 쓴다.",
      ].join("\n"),
    )
    const r = run(["--repo", repo, a])
    assert.equal(r.code, 0, r.stdout)
    const lines = r.stdout.split("\n")
    const at = (no: number, path: string) => lines.find((line) => line.includes(`spec-resume.md:${no}: 임시: \`${path}\``)) ?? ""
    assert.match(at(5, "/var/folders/ab/T/report.md"), /재개 절에는 회신과 측정 결과를 본문에 옮겨 적고 임시 경로를 가리키지 않는다/)
    assert.match(at(5, "$TMPDIR/mk-review.py"), /재개 절에는 회신과 측정 결과를/)
    assert.doesNotMatch(at(3, "/tmp/measure.md"), /재개 절/)
    assert.match(at(3, "/tmp/measure.md"), /임시 폴더라/)
    assert.doesNotMatch(at(8, "/tmp/after.md"), /재개 절/)
    assert.equal(count(r.stdout, ": 임시: "), 4, r.stdout)
  })

  test("PR 본문 파일을 작업 이름 없는 고정 이름으로 적으면 본문 경고를 내고 종료 코드는 0 이다", () => {
    const a = spec(
      "spec-body",
      ["PR 본문은 `$TMPDIR/pr-body.md` 에 쓴다.", "본문 파일 body.md 를 만든다.", "PR 본문은 pr-body-fb1109-spec-sweep.md 로 쓴다.", "예외: 옛 이름 pr-body.md 는 안 쓴다"].join("\n"),
    )
    const r = run(["--repo", repo, a])
    assert.equal(r.code, 0, r.stdout)
    assert.ok(r.stdout.includes("spec-body.md:1: 본문: `pr-body.md` 는 고정된 공용 이름"), r.stdout)
    assert.ok(r.stdout.includes("spec-body.md:2: 본문: `body.md` 는 고정된 공용 이름"), r.stdout)
    assert.equal(count(r.stdout, ": 본문: "), 2, r.stdout)
    assert.match(r.stderr, /본문 경고 2건/)
  })

  test("완료 기준에 PR 이 둘 이상이면 한 PR 기준을 가리키며 경고하고 종료 코드는 0 이다", () => {
    const multi = spec("spec-multi", "## 완료 기준\n\n- PR1 과 PR2 가 MERGED 됐다.\n")
    const r = run(["--repo", repo, multi])
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, /^spec-multi\.md:3: 완료: .*PR 하나의 MERGED 다\. 이 지시서는 PR1 만 맡는다.*새 지시서로 띄운다.*\(PR1, PR2\)$/m)
    assert.match(r.stderr, /완료 경고 1건/)
    assert.match(r.stderr, /경로 경고 0건/)
    for (const [name, body] of [
      ["range", "- 완료 기준: PR1~PR3 이 MERGED 됐다"],
      ["range-short", "## 완료 기준\n- PR 1-3 이 MERGED 됐다"],
      ["count", "## 완료 기준\n- PR 두 개가 MERGED 됐다"],
    ]) {
      assert.match(run(["--repo", repo, spec(`spec-${name}`, body)]).stdout, /: 완료: /, name)
    }
  })

  test("완료 기준이 PR 하나이거나, 뒤 PR 이 완료 기준 밖 참고 절에만 있으면 경고하지 않는다", () => {
    const one = spec("spec-one", "## 완료 기준\n\n- PR #12 가 MERGED 됐다. 같은 PR #12 에서 CI 가 통과한다.\n")
    assert.deepEqual(lint([one]), { code: 0, stdout: "" })
    const later = spec("spec-later", "## 범위\n\n이 지시서는 PR1 만 맡는다. 뒤 PR(참고): PR2 문서, PR3 정리\n\n## 완료 기준\n\n- PR 하나가 MERGED 됐다.\n\n## 참고\n\nPR2, PR3")
    assert.deepEqual(lint([later]), { code: 0, stdout: "" })
  })

  test("선택 줄이 없거나 빠진 요소가 있거나 둘이면 막는다", () => {
    const none = write(join(specs, "spec-none.md"), "# 일\n")
    const partial = write(join(specs, "spec-partial.md"), "# 일\n- **worker 선택:** `claude` `claude-opus-5-5` 로 고른다\n")
    const twice = write(join(specs, "spec-twice.md"), `# 일\n${SELECTED}\n${SELECTED}\n`)
    const r = lint([none, partial, twice])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /spec-none\.md:1: 선택: `worker 선택:` 줄이 없다\. 형식: worker 선택: `<에이전트>`/)
    assert.match(r.stdout, /spec-partial\.md:1: 선택: 행 가 빠졌거나 형식이 틀렸다/)
    assert.match(r.stdout, /spec-twice\.md:1: 선택: `worker 선택:` 줄은 하나만 둔다/)
  })

  test("새 지시서의 행과 비교 칸, experiment 금지와 후보 밖 이유를 검사한다", () => {
    const source = (selection: string, experiment = "") => `# 선택\n${selection}\n${experiment}\n${BRANCH}\n${NO_LOOP}\n`
    const opus = "worker 선택: `claude` `claude-opus-5-5` effort `high`. 행: hard-design. 이유: 설계."
    const cases = [
      [SELECTED.replace("행: impl-planned.", ""), "", /행/],
      [SELECTED.replace("impl-planned", "missing-row"), "", /모델 표에 없다/],
      [opus, "", /후보 밖/],
      [SELECTED.replace("이유:", "비교: Sonnet. 이유:"), "", /비교:/],
      [SELECTED, "experiment: broken.", /experiment/],
      [SELECTED, "experiment: outside. 후보: `claude` `claude-sonnet-5-5` effort `medium` / `codex` `gpt-6-luna` effort `high`.", /experiment/],
    ] as const
    for (const [selection, experiment, expected] of cases) {
      const file = write(join(specs, "spec-selection.md"), source(selection, experiment))
      const r = lint([file])
      assert.equal(r.code, 1, r.stdout)
      assert.match(r.stdout, expected)
    }
    const valid = write(join(specs, "spec-valid.md"), source(opus + " 후보 밖: 사용자 지정."))
    assert.equal(lint([valid]).code, 0)
    const former = write(join(specs, "spec-former.md"), source(SELECTED.replace("`codex` `gpt-6.1-sol`", "`claude` `claude-opus-5-5`")))
    assert.equal(lint([former]).code, 1)
    assert.match(lint([former]).stdout, /후보 밖/)
  })

  test("행 없는 옛 선택 줄은 활성 지시서로만 호환한다", () => {
    const old = write(join(specs, "spec-old-selection.md"), `# 이전 일\n${SELECTED.replace("행: impl-planned.", "")} 비교: Sonnet.\nexperiment: old\n${NO_LOOP}`)
    assert.equal(lint([old]).code, 1)
    const r = run(["--repo", repo, "--active", old, spec("spec-fresh-selection", "")])
    assert.equal(r.code, 0, r.stdout)
  })

  test("--active 로 넘긴 이미 띄운 지시서는 선택 줄을 보지 않고 겹침은 본다", () => {
    const launched = write(join(specs, "spec-old.md"), "# 앞 일\n담당: `src/net/**`\n")
    const fresh = spec("spec-new", "담당: `src/net/retry.ts`\n")
    const r = run(["--repo", repo, "--active", launched, fresh])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /겹침/)
    assert.doesNotMatch(r.stdout, /선택:/)
    assert.equal(run(["--repo", repo, "--active", launched, spec("spec-ui", "담당: `src/ui/**`\n")]).code, 0)
  })

  test("--active 로 넘긴 이미 띄운 지시서는 할 일 첫 줄을 보지 않는다", () => {
    const launched = write(join(specs, "spec-old.md"), "# 앞 일\n## 할 일\n- 고친다\n")
    const r = run(["--repo", repo, "--active", launched, spec("spec-new", "담당: `src/ui/**`\n")])
    assert.equal(r.code, 0, r.stdout)
    assert.doesNotMatch(r.stdout, /루프:/)
  })

  test("없는 지시서는 사용법 오류다", () => {
    assert.equal(lint([join(specs, "nope.md")]).code, 2)
  })

  test("PR 을 열지 않는 지시서는 완료 기준에 완료: 보고 규칙을 요구한다", () => {
    const missing = spec("spec-no-pr-missing", "허락: PR 은 열지 않는다.\n## 완료 기준\n- 설계 결과를 전달한다.")
    const present = spec("spec-no-pr-present", "허락: PR 은 열지 않는다.\n## 완료 기준\n- worker_done 첫 줄을 `완료:`로 쓴다.\n- 설계 결과를 전달한다.")
    const hinted = spec("spec-no-pr-hinted", "허락: PR 은 열지 않는다.\n## 완료 기준\n- `worker_done` 첫 줄을 `완료:`로 쓴다.")
    const result = lint([missing, present, hinted])
    assert.equal(result.code, 0, result.stdout)
    assert.match(result.stdout, /^spec-no-pr-missing\.md:1: 완료 보고: PR 을 열지 않는 지시서는 완료 기준에 .*적는다$/m)
    assert.doesNotMatch(result.stdout, /^spec-no-pr-present\.md:.*완료 보고:/m)
    assert.doesNotMatch(result.stdout, /^spec-no-pr-hinted\.md:.*완료 보고:/m)
  })
  test("스펙만으로 PR 을 열지 않는 허락 줄도 완료 보고 규칙을 요구한다", () => {
    const spec1 = spec("spec-spec-only", "허락: push 와 draft PR 생성(base main)은 허락했다. 스펙만으로 PR 을 열지 않는다.\n## 완료 기준\n- 스펙을 확인받는다.")
    const result = lint([spec1])
    assert.equal(result.code, 0, result.stdout)
    assert.match(result.stdout, /^spec-spec-only\.md:1: 완료 보고:/m)
    assert.doesNotMatch(result.stdout, /PR 여부:/)
  })

  test("허락 줄이 PR 을 여는지 정하지 않으면 PR 여부 경고를 낸다", () => {
    const unknown = spec("spec-pr-unknown", "허락: push 는 사용자가 허락했다.\n## 완료 기준\n- 결과를 전달한다.")
    const decided = spec("spec-pr-decided", "허락: push 와 PR 생성(base main)은 사용자가 허락했다.\n## 완료 기준\n- PR 이 MERGED 다.")
    const review = spec("spec-pr-review", "리뷰 PR: #12\n허락: 리뷰 등록을 허락했다.\n## 완료 기준\n- 리뷰를 단다.")
    const result = lint([unknown, decided, review])
    assert.equal(result.code, 0, result.stdout)
    assert.match(result.stdout, /^spec-pr-unknown\.md:1: PR 여부: 허락 줄에서 PR 을 여는지 읽지 못했다/m)
    assert.doesNotMatch(result.stdout, /^spec-pr-(?:decided|review)\.md:.*PR 여부:/m)
  })

  // 프론트매터 work 의 PR 흐름 허락. permissions 줄은 이 배열에서 10번째다
  function workSpec(name: string, permissions: string, body: { stages?: string; done: string[]; fence?: boolean }): string {
    const lines = [
      "---",
      "version: 1",
      "kind: work",
      `branch: "fix/${name}"`,
      `common: "${join(specs, "spec-common.md")}"`,
      "paths: [src/net/client.ts]",
      "worker: {agent: codex, model: gpt-6.1-sol, effort: medium, row: impl-planned, reason: 테스트}",
      "board: {none: 조사}",
      body.stages ? `loop: {none: 테스트, stages: ${body.stages}}` : "loop: {none: 테스트}",
      `permissions: ${permissions}`,
      "---",
      `# ${name}`,
      "## 할 일",
      "- 고친다.",
      "## 완료 기준",
      ...body.done,
    ]
    if (body.fence) lines.push("```", "PR 을 연다", "```")
    return write(join(specs, `${name}.md`), `${lines.join("\n")}\n`)
  }

  test("완료 기준이 PR 을 연다고 적은 work 지시서는 빈 permissions 의 빠진 허락과 그 줄을 막는다", () => {
    const file = workSpec("opens-pr", "[]", { done: ["- main 대상 PR 을 하나 열고 준비됨을 보낸다."] })
    const result = lint([file])
    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, /^opens-pr\.md:10: 허락: 완료 기준이 PR 을 연다고 적었는데 `push`, `pr-create`, `review-comment` 가 없다\. 10줄 permissions 에 넣는다$/m)
    assert.doesNotMatch(result.stdout, /완료 보고:/, "PR 을 연다고 적은 지시서를 PR 없는 일로 경고하면 안 된다")
  })

  test("완료 기준이 PR 을 결과물로 적은 work 지시서도 PR 을 여는 일로 보고 빈 permissions 를 막는다", () => {
    // fos-blog 지시서 spec-reject-bad-server-action 의 완료 기준 문장 그대로다
    const done = [["- PR 하나에 고침과 테스트가 있고 CI 가 통과했다."], ["- PR 이 머지됐다."], ["- PR 이 열리고 CI 가 통과했다."], ["- PR 이 MERGED 다."]]
    // 같은 paths 를 쓰므로 겹침 검사를 피해 하나씩 검사한다
    for (const lines of done) {
      const file = workSpec("pr-result", "[]", { done: lines })
      const result = lint([file])
      assert.equal(result.code, 1, `${lines[0]}\n${result.stdout}`)
      assert.match(result.stdout, /^pr-result\.md:10: 허락: 완료 기준이 PR 을 연다고 적었는데 `push`, `pr-create`, `review-comment` 가 없다/m, lines[0])
      assert.doesNotMatch(result.stdout, /완료 보고:/, `PR 을 결과물로 적은 지시서를 PR 없는 일로 경고하면 안 된다: ${lines[0]}`)
    }
  })

  test("리뷰 PR, PR 없이 끝나거나 뒤에서 부정한 완료 기준은 지금처럼 PR 없는 일로 둔다", () => {
    const done = [
      ["- 리뷰 PR 이 머지됐는지 확인하고 리뷰를 단다."],
      ["- PR 없이 조사 결과를 전달한다."],
      ["- PR 이 없어 CI 통과를 보지 않는다."],
      ["- PR 이 머지되지 않았음을 확인하고 조사 결과만 전달한다."],
    ]
    for (const lines of done) {
      const file = workSpec("pr-none", "[]", { done: lines })
      const result = lint([file])
      assert.equal(result.code, 0, `${lines[0]}\n${result.stdout}`)
      assert.match(result.stdout, /^pr-none\.md:10: 완료 보고:/m, lines[0])
      assert.doesNotMatch(result.stdout, /: 허락:/, lines[0])
    }
  })

  test("완료 기준이 PR 을 연다거나 PR 을 결과물로 적은 다른 말투와 절 꼴도 빈 permissions 를 막는다", () => {
    for (const done of [
      ["- PR 를 연다."],
      ["- PR 하나를 연다."],
      ["- PR 을 준비 상태로 연다."],
      ["- PR 을 준비됨 상태로 연다."],
      ["- PR 을 엽니다."],
      ["- PR 을 연 뒤 보고한다."],
      ["- PR 하나가 머지된다."],
      ["- PR 하나로 끝난다."],
      ["- PR 하나만 남는다."],
      ["- PR 이 병합됐다."],
      ["- PR 이 열리고 CI 를 통과했다."],
      ["### 확인할 것", "- PR 을 연다."],
      ["## 완료 기준 (다음 회차)", "- PR 을 연다."],
      ["- 조사 결과를 전달한다.", "## 참고", "완료 기준: PR 을 연다."],
    ]) {
      const result = lint([workSpec("opens-variant", "[]", { done })])
      assert.equal(result.code, 1, `${done.join(" / ")}\n${result.stdout}`)
      assert.match(result.stdout, /: 허락: 완료 기준이 PR 을 연다고 적었는데/, done.join(" / "))
    }
  })

  test("열 일이나 열 수 없음을 적은 문장, 뒤에서 부정한 결과, 완료 기준 밖의 PR 은 PR 을 여는 일로 보지 않는다", () => {
    for (const done of [
      ["- PR 을 열 일이 없다."],
      ["- 권한이 없어 PR 을 열 수 없다."],
      ["- PR 하나로 끝나는 일이 아니다."],
      ["- PR 하나에 넣을 변경이 없다."],
      ["- 조사 결과를 전달한다.", "## 참고", "- 뒤 작업이 PR 을 연다."],
      ["- 조사 결과를 전달한다.", "# 부록", "- 뒤 작업이 PR 을 연다."],
    ]) {
      const result = lint([workSpec("not-open", "[]", { done })])
      assert.equal(result.code, 0, `${done.join(" / ")}\n${result.stdout}`)
      assert.match(result.stdout, /: 완료 보고:/, done.join(" / "))
    }
  })

  test("머지 확인을 다른 말투로 적은 완료 기준에는 완료 시점 경고를 내지 않는다", () => {
    const warned = (done: string) => /완료 시점:/.test(lint([workSpec("merged-variant", "[push, pr-create, review-comment]", { done: ["- PR 을 연다.", `- ${done}`] })]).stdout)
    for (const done of ["머지되면 보고한다", "머지될 때까지 맡는다", "머지 확인을 남긴다", "머지를 확인한다", "머지한 뒤 보고한다", "머지한 것을 본다", "merged 상태다"])
      assert.equal(warned(done), false, done)
    assert.equal(warned("리뷰를 받는다"), true)
  })

  test("구현 단계인데 PR 흐름 허락이 빠지면 빠진 값만 permissions 줄에서 막는다", () => {
    const partial = workSpec("impl-partial", "[push]", { stages: "implementation", done: ["- 화면이 기대와 같다."] })
    const one = workSpec("impl-one", "[push, pr-create]", { stages: "implementation", done: ["- 화면이 기대와 같다."] })
    // 두 지시서가 같은 paths 를 쓰므로 겹침 검사를 피해 하나씩 검사한다
    const first = lint([partial])
    assert.equal(first.code, 1, first.stdout)
    assert.match(first.stdout, /^impl-partial\.md:10: 허락: 구현 단계인데 `pr-create`, `review-comment` 가 없다\. 10줄 permissions 에 넣는다$/m)
    assert.doesNotMatch(first.stdout, /완료 보고:/)
    const second = lint([one])
    assert.equal(second.code, 1, second.stdout)
    assert.match(second.stdout, /^impl-one\.md:10: 허락: 구현 단계인데 `review-comment` 가 없다\. 10줄 permissions 에 넣는다$/m)
    assert.doesNotMatch(second.stdout, /완료 보고:/)
  })

  test("PR 흐름 허락이 있으면 통과하고, PR 을 연다고 적어도 완료 보고 경고를 내지 않는다", () => {
    const file = workSpec("opens-ready", "[push, pr-create, review-comment]", { done: ["- PR 을 연다.", "- PR 이 MERGED 인 것을 확인한다."] })
    const result = lint([file])
    assert.equal(result.code, 0, result.stdout)
    assert.equal(result.stdout, "")
  })

  test("완료 기준이 열린 PR 에서 끝나고 사람 머지 표시가 없으면 완료 시점 경고를 내고, MERGED 확인이나 사람 머지 표시가 있으면 조용하다", () => {
    const PERMS = "[push, pr-create, review-comment]"
    const open = workSpec("open-only", PERMS, { done: ["- PR 을 Ready 로 열고 merge_ready 를 보낸다."] })
    const opened = lint([open])
    assert.equal(opened.code, 0, opened.stdout)
    assert.match(opened.stdout, /^open-only\.md:16: 완료 시점: 완료 기준이 PR 을 여는 데서 끝나고 .*merge\.by: human.*MERGED 확인을 적는다$/m)
    assert.equal(count(opened.stdout, "완료 시점:"), 1, opened.stdout)
    // 머지 확인 문장, 줄 형식의 사람 머지 문장, 프론트매터 merge.by: human 은 조용하다
    for (const done of [["- PR 을 열고 머지된 것을 확인한다."], ["- PR 을 연다.", "- 머지까지 맡는다."]]) {
      const quiet = workSpec("merged-done", PERMS, { done })
      assert.doesNotMatch(lint([quiet]).stdout, /완료 시점:/, done.join(" "))
    }
    const legacy = spec("spec-human", "허락: push 와 PR 생성(base main)은 사용자가 허락했다.\n머지는 사람이 한다.\n## 완료 기준\n- PR 을 연다.")
    assert.doesNotMatch(lint([legacy]).stdout, /완료 시점:/)
    const human = write(join(specs, "human.md"), readFileSync(open, "utf8").replace("loop: {none: 테스트}", "loop: {none: 테스트}\nmerge: {by: human}"))
    rmSync(open)
    assert.doesNotMatch(lint([human]).stdout, /완료 시점:/)
  })

  test("PR 을 열지 않는 work 지시서는 빈 permissions 를 막지 않고 완료 보고 경고는 유지한다", () => {
    const quiet = workSpec("read-only", "[]", { done: ["- 조사 결과를 전달한다."] })
    const refused = workSpec("no-pr", "[]", { done: ["- 이 지시서는 PR 을 열지 않는다."] })
    const needless = workSpec("no-need", "[]", { done: ["- 문서만 확인하므로 PR 을 열 필요가 없다."] })
    // 세 지시서가 같은 paths 를 쓰므로 겹침 검사를 피해 하나씩 검사한다
    for (const [file, name] of [
      [quiet, "read-only"],
      [refused, "no-pr"],
      [needless, "no-need"],
    ]) {
      const result = lint([file])
      assert.equal(result.code, 0, result.stdout)
      assert.match(result.stdout, new RegExp(`^${name}\\.md:10: 완료 보고:`, "m"))
      assert.doesNotMatch(result.stdout, /: 허락:/)
    }
  })

  test("완료 기준의 코드 블록 안 PR 을 연다는 예시만으로는 막지 않는다", () => {
    const file = workSpec("fenced", "[]", { done: ["- 조사 결과를 전달한다."], fence: true })
    const result = lint([file])
    assert.equal(result.code, 0, result.stdout)
    assert.match(result.stdout, /^fenced\.md:10: 완료 보고:/m)
    assert.doesNotMatch(result.stdout, /: 허락:/)
  })

  test("이미 띄운 지시서로만 넘긴 구현 단계는 다른 지시서의 띄우기를 막지 않는다", () => {
    const launched = workSpec("launched-impl", "[]", { stages: "implementation", done: ["- 화면이 기대와 같다."] })
    const result = run(["--repo", repo, "--active", launched, spec("spec-fresh", "담당: `src/ui/**`\n")])
    assert.equal(result.code, 0, result.stdout)
    assert.doesNotMatch(result.stdout, /: 허락:/)
  })
})

describe("할 일 첫 줄의 루프 선택", () => {
  // 루프 검사만 보게 제목 줄과 선택 줄을 둔다. body 는 그 뒤에 붙는다
  function task(name: string, body: string): string {
    return write(join(specs, `${name}.md`), `# ${name}\n${SELECTED}\n${BRANCH}\n${body}\n`)
  }

  function confirmed(head = "확인: 2026-11-02"): string {
    return `# 기능\n${head}\n\n## 목표\n\n고친다\n\n## 결정\n\n확인: 2026-11-03 은 머리 밖이라 보지 않는다\n`
  }

  function loops(text: string): string[] {
    return text.split("\n").filter((line) => line.includes(": 루프: "))
  }

  test("`## 할 일` 제목이 없으면 1번 줄에 세 꼴을 알리며 막는다", () => {
    const r = lint([task("spec-none", "## 목표\n고친다")])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /^spec-none\.md:1: 루프: `## 할 일` 제목이 없다\. .*`루프를 쓴다\(스펙: <경로>\)`, `루프를 쓴다\(스펙: 새로 쓴다\)`, `루프 없이: <이유>`/m)
  })

  test("첫 줄이 세 꼴이 아니거나 비었으면 그 줄을 가리키며 막는다", () => {
    const r = lint([task("spec-plain", "## 할 일\n\n1. 문서를 고친다\n루프 없이: 뒤에 와도 첫 줄이 아니다"), task("spec-empty", "## 할 일\n\n## 완료 기준\n- 끝")])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /^spec-plain\.md:6: 루프: `## 할 일` 아래 첫 줄이 .* 가운데 하나가 아니다: 문서를 고친다$/m)
    assert.match(r.stdout, /^spec-empty\.md:4: 루프: .*\(첫 줄이 없다\)$/m)
    assert.equal(loops(r.stdout).length, 2, r.stdout)
  })

  test("`루프 없이:` 는 이유가 있으면 통과하고 비면 막는다", () => {
    assert.deepEqual(lint([task("spec-why", "## 할 일\n- **루프 없이:** 오타만 고친다\n- 고친다")]), { code: 0, stdout: "" })
    const r = lint([task("spec-blank", "## 할 일\n루프 없이:   ")])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /^spec-blank\.md:5: 루프: `루프 없이:` 뒤에 이유가 없다/m)
  })

  test("기능 단계가 없거나 순서와 구현 차수가 맞지 않으면 막는다", () => {
    for (const line of ["", "기능 단계: implementation 4/3", "기능 단계: verify implementation", "기능 단계: implementation 1/2 verify docs-consolidate", "기능 단계: spec implementation"]) {
      const r = lint([task("spec-stage", `${line}\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)`)])
      assert.equal(r.code, 1, r.stdout)
      assert.match(r.stdout, /: 단계: /)
    }
  })

  test("`스펙: 새로 쓴다` 는 스펙 파일 없이 통과한다", () => {
    assert.deepEqual(lint([task("spec-new", "기능 단계: spec\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다). spec 인터뷰부터 한다")]), { code: 0, stdout: "" })
  })

  test("절대경로 스펙은 디스크에서 읽고 확인 줄이 있어야 통과한다", () => {
    const good = write(join(tmp, "drafts/good.md"), confirmed())
    const draft = write(join(tmp, "drafts/draft.md"), confirmed("작성: 2026-11-02"))
    const badDate = write(join(tmp, "drafts/bad-date.md"), confirmed("확인: 2026-02-30"))
    // 테스트 스펙은 OS 임시 폴더에 있어 임시 경고가 붙는다. 그 밖의 발견이 없어야 한다
    const passed = lint([task("spec-good", `기능 단계: implementation\n## 할 일\n루프를 쓴다(스펙: \`${good}\`). plan 부터 한다`)])
    assert.equal(passed.code, 0, passed.stdout)
    assert.deepEqual(
      passed.stdout.split("\n").filter((line) => line && !line.includes(": 임시: ")),
      [],
    )
    const r = lint([
      task("spec-draft", `## 할 일\n루프를 쓴다(스펙: ${draft})`),
      task("spec-date", `## 할 일\n루프를 쓴다(스펙: ${badDate})`),
      task("spec-gone", `## 할 일\n루프를 쓴다(스펙: ${join(tmp, "drafts/gone.md")})`),
      task("spec-blank", "## 할 일\n루프를 쓴다(스펙: )"),
    ])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /^spec-draft\.md:5: 루프: 스펙 `.*draft\.md`: 제목 아래에 `확인: YYYY-MM-DD` 줄이 없다\..*`루프를 쓴다\(스펙: 새로 쓴다\)`/m)
    assert.match(r.stdout, /^spec-date\.md:5: 루프: .*확인 줄의 날짜가 올바르지 않다: 2026-02-30$/m)
    assert.match(r.stdout, /^spec-gone\.md:5: 루프: 스펙 `.*gone\.md` 을 파일로 읽지 못했다$/m)
    assert.match(r.stdout, /^spec-blank\.md:5: 루프: `스펙:` 뒤에 경로가 없다/m)
    assert.equal(loops(r.stdout).length, 4, r.stdout)
  })

  test("상대경로 스펙은 origin/<base> 에 있어야 하고 작업 트리에만 있으면 막는다", () => {
    write(join(repo, "docs/features/a/spec.md"), confirmed())
    commitAsOrigin()
    write(join(repo, "docs/features/b/spec.md"), confirmed())
    write(join(repo, "docs/features/a/spec.md"), confirmed("작성: 확인 줄을 지운 작업 트리"))
    // 작업 트리에서 확인 줄을 지워도 origin/main 의 내용으로 판정한다
    assert.deepEqual(lint([task("spec-a", "기능 단계: implementation\n## 할 일\n루프를 쓴다(스펙: ./docs/features/a/spec.md)")]), { code: 0, stdout: "" })
    const r = lint([task("spec-b", "## 할 일\n루프를 쓴다(스펙: docs/features/b/spec.md)")])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /^spec-b\.md:5: 루프: 스펙 `docs\/features\/b\/spec\.md` 이 origin\/main 에 없다\. .*절대경로로 적는다$/m)
    // --base 로 준 기준 브랜치에서 읽는다
    git("-C", repo, "update-ref", "refs/remotes/origin/release", "refs/remotes/origin/main")
    const other = run(["--repo", repo, "--base", "release", task("spec-a2", "기능 단계: implementation\n## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md)")])
    assert.equal(other.code, 0, other.stdout)
    assert.match(run(["--repo", repo, "--base", "gone", task("spec-a3", "## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md)")]).stdout, /origin\/gone 가 없어 .*--base 로 주거나/)
    // 폴더를 가리키면 파일이 아니라고 알린다
    assert.match(lint([task("spec-dir", "## 할 일\n루프를 쓴다(스펙: docs/features/a)")]).stdout, /이 origin\/main 에서 파일이 아니다/)
  })

  test("--base 가 없으면 origin/HEAD 의 브랜치에서 읽고, --spec-ref 와 --spec-root 가 읽을 곳을 바꾼다", () => {
    write(join(repo, "docs/features/a/spec.md"), confirmed())
    git("-C", repo, "add", "-A")
    git("-C", repo, "commit", "-q", "-m", "base")
    git("-C", repo, "update-ref", "refs/remotes/origin/develop", "HEAD")
    git("-C", repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop")
    const rel = task("spec-rel", "기능 단계: implementation\n## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md)")
    assert.deepEqual(lint([rel]), { code: 0, stdout: "" })
    // 커밋하지 않은 스펙도 worker 가 일할 워크트리(--spec-root)에 있으면 통과한다
    const wt = join(tmp, "wt")
    write(join(wt, "docs/features/b/spec.md"), confirmed())
    const b = task("spec-b", "기능 단계: implementation\n## 할 일\n루프를 쓴다(스펙: docs/features/b/spec.md)")
    assert.equal(lint([b]).code, 1)
    assert.equal(run(["--repo", repo, "--spec-root", wt, b]).code, 0)
    assert.match(run(["--repo", repo, "--spec-root", wt, rel]).stdout, /spec\.md` 을 파일로 읽지 못했다/)
    // --spec-ref 는 그 ref 에서 읽는다
    git("-C", repo, "update-ref", "refs/remotes/origin/feat-x", "HEAD")
    assert.equal(run(["--repo", repo, "--spec-ref", "origin/feat-x", rel]).code, 0)
    assert.match(run(["--repo", repo, "--spec-ref", "origin/nope", rel]).stdout, /origin\/nope 가 없어/)
  })

  test("괄호 앞 띄어쓰기, 제목 뒤 설명, 여러 목록 기호를 받는다", () => {
    for (const [name, body] of [
      ["space", "기능 단계: spec\n## 할 일\n루프를 쓴다 (스펙: 새로 쓴다)"],
      ["heading", "## 할 일 (이 PR 범위)\n루프 없이: 오타만 고친다"],
      ["plus", "## 할 일\n+ 루프 없이: 오타만 고친다"],
      ["paren", "## 할 일\n1) 루프 없이: 오타만 고친다"],
      ["check", "## 할 일\n- [ ] 루프 없이: 오타만 고친다"],
    ]) {
      assert.deepEqual(lint([task(`spec-${name}`, body)]), { code: 0, stdout: "" }, name)
    }
    // `## 할 일과 순서` 는 다른 제목이다
    assert.match(lint([task("spec-other", "## 할 일과 순서\n루프 없이: 오타")]).stdout, /`## 할 일` 제목이 없다/)
  })

  test("코드 블록 안의 제목과 확인 줄은 보지 않는다", () => {
    const quoted = task("spec-fence", "## 목표\n\n```markdown\n## 할 일\n루프 없이: 예시\n```")
    assert.match(lint([quoted]).stdout, /spec-fence\.md:1: 루프: `## 할 일` 제목이 없다/)
    const fenced = write(join(tmp, "drafts/fenced.md"), "# 기능\n\n~~~\n확인: 2026-11-02\n## 예시\n~~~\n\n## 목표\n")
    assert.match(lint([task("spec-fenced", `## 할 일\n루프를 쓴다(스펙: ${fenced})`)]).stdout, /`확인: YYYY-MM-DD` 줄이 없다/)
    // 지시서 쪽 코드 블록이 할 일 절 뒤에 있어도 첫 줄 판정은 그대로다
    assert.deepEqual(lint([task("spec-after", "## 할 일\n루프 없이: 오타만 고친다\n\n```\n## 할 일\n아무 줄\n```")]), { code: 0, stdout: "" })
  })

  test("`리뷰 PR:` 줄이나 머리의 `중간 과정:` 줄이 있으면 보지 않는다", () => {
    const review = task("spec-review-pr-7", "리뷰 PR: #7\n\n## 할 일\n- 리뷰한다")
    const interim = write(join(specs, "spec-ci.md"), `# CI 고침\n중간 과정: PR #8\n${SELECTED}\n\n## 할 일\n- 고친다\n`)
    assert.deepEqual(lint([review, interim]), { code: 0, stdout: "" })
    // 할 일 본문에서 인용한 중간 과정 줄은 표시가 아니다
    const quoted = task("spec-quote", "## 할 일\n- 중간 과정: PR #N 줄을 문서에 적는다")
    const r = lint([quoted])
    assert.equal(r.code, 1)
    assert.match(r.stdout, /^spec-quote\.md:5: 루프: /m)
  })
})

describe("--check-overlay", () => {
  test("origin/<base> 에 없는 오버레이 경로를 알린다", () => {
    write(join(repo, ".gitignore"), ".orch/\n")
    write(join(repo, ".orch/config.json"), '{"finish": {"verify": "bash src/gone.sh --fast"}, "queue": {"before": "node src/net/client.ts"}}\n')
    commitAsOrigin()
    // 로컬에만 만든 파일은 origin/main 에 없으므로 지적한다
    write(join(repo, "src/local.ts"), "")
    const over = overlay(
      "- 검증: `bash src/net/verify.sh --fast` 와 `src/local.ts`\n" +
        "- 문서: `docs/adr/001.md`, `$SKILL_DIR/scripts/x.py`, `merge-queue.sh`, `docs/<이름>.md`\n" +
        "- 로컬: `.orch/bin/start.sh`, `~/bin/x.sh`, `/abs/x.sh`\n" +
        "- 바깥: `references/example.md`, `scratchpad/aapi.sh`, `origin/release-1.2.x`, `github.com/o/r.git`\n" +
        "- 예외: `src/local-only.sh` 는 로컬에만 둔다\n",
    )
    const r = checkOverlay(over)
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /overlay\.md:5: 오버레이: `src\/net\/verify\.sh` 가 origin\/main 에 없다/)
    assert.match(r.stdout, /overlay\.md:5: 오버레이: `src\/local\.ts` 가 origin\/main 에 없다/)
    assert.match(r.stdout, /config\.json:1: 오버레이: `src\/gone\.sh` 가 origin\/main 에 없다/)
    assert.equal(count(r.stdout, "오버레이:"), 3, r.stdout)
  })

  test("경로가 모두 있으면 지시서 없이 통과한다", () => {
    commitAsOrigin()
    const over = overlay("- 문서: `docs/adr/001.md`, `./src/net/client.ts`, `src/net`\n")
    assert.deepEqual(checkOverlay(over), { code: 0, stdout: "" })
  })

  test("git 이 무시하는 오버레이 경로는 막지 않고, --base 를 주면 그 브랜치에서 찾는다", () => {
    write(join(repo, ".gitignore"), "docs/generated.md\n")
    commitAsOrigin()
    assert.deepEqual(checkOverlay(overlay("- 생성물: `docs/generated.md`, 브랜치 `docs/new-guide`\n")), { code: 0, stdout: "" })
    write(join(repo, "docs/later.md"), "# 뒤\n")
    git("-C", repo, "add", "-A")
    git("-C", repo, "commit", "-q", "-m", "later")
    git("-C", repo, "update-ref", "refs/remotes/origin/release", "HEAD")
    const over = overlay("- 문서: `docs/later.md`\n")
    assert.equal(checkOverlay(over).code, 1)
    assert.equal(run(["--repo", repo, "--overlay", over, "--check-overlay", "--base", "release"]).code, 0)
  })

  test("origin/<base> 가 없으면 사용법 오류다", () => {
    assert.equal(checkOverlay(overlay("")).code, 2)
  })

  test("config.json 이 깨졌으면 사용법 오류다", () => {
    commitAsOrigin()
    write(join(repo, ".orch/config.json"), "{broken")
    const r = run(["--repo", repo, "--overlay", overlay(""), "--check-overlay"])
    assert.equal(r.code, 2, r.stdout)
    assert.match(r.stderr, /config\.json/)
  })

  test("지시서도 --check-overlay 도 없으면 사용법 오류다", () => {
    assert.equal(run(["--repo", repo]).code, 2)
    assert.equal(run([]).code, 2)
  })
})

test("머지 조건은 merge.draft 가 없으면 경고하되 막지 않는다", () => {
  for (const text of ["머지는 real 확인 뒤에 한다", "DB 백업 전에는 머지하지 않는다", "머지는 배포 이후에 한다"]) {
    const r = lint([spec("hold", text)])
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, /:1: 머지 보류: 머지 조건을 적었지만 merge\.draft 가 없다/)
  }
})

test("프론트매터 merge.draft 는 조건 경고를 잠재우고, pr-create 가 없으면 경고만 낸다", () => {
  const common = join(specs, "spec-common.md")
  function held(name: string, permissions: string, merge: string[], done: string[]): string {
    return write(
      join(specs, `${name}.md`),
      [
        "---",
        "version: 1",
        "kind: work",
        `branch: "fix/${name}"`,
        `common: "${common}"`,
        "paths: [src/net/client.ts]",
        "worker: {agent: codex, model: gpt-6.1-sol, effort: medium, row: impl-planned, reason: 테스트}",
        "board: {none: 조사}",
        "loop: {none: 테스트}",
        `permissions: ${permissions}`,
        ...merge,
        "---",
        `# ${name}`,
        "머지는 배포 이후에 한다",
        "## 할 일",
        "- 고친다.",
        "## 완료 기준",
        ...done,
        "",
      ].join("\n"),
    )
  }
  const quiet = held("draft-held", "[push, pr-create, review-comment]", ["merge:", "  draft: 배포 확인", "  ready_when: 배포 댓글"], ["- PR 을 연다.", "- PR 이 MERGED 인 것을 확인한다."])
  assert.equal(lint([quiet]).stdout, "")
  const oldHold = held("old-hold", "[push, pr-create, review-comment]", ["merge: {hold: 옛 이유}"], ["- PR 을 연다.", "- PR 이 MERGED 인 것을 확인한다."])
  const retired = lint([oldHold])
  assert.equal(retired.code, 0, retired.stdout)
  assert.match(retired.stdout, /머지 보류: merge\.hold: 옛 보류는 읽지 않는다/)
  assert.match(retired.stdout, /머지 조건을 적었지만 merge\.draft 가 없다/)
  const missing = held("draft-no-create", "[push]", ["merge: {draft: 배포 확인}"], ["- worker_done 첫 줄을 `완료:`로 쓴다."])
  const warned = lint([missing])
  assert.equal(warned.code, 0, warned.stdout)
  assert.match(warned.stdout, /머지 보류: merge\.draft 를 적었지만 permissions 에 pr-create 가 없다/)
  assert.doesNotMatch(warned.stdout, /머지 조건을 적었지만 merge\.draft 가 없다/)
})

test("ready_when 이나 pr-ready 의 짝이 빠지면 프론트매터 오류로 막는다", () => {
  const common = join(specs, "spec-common.md")
  function front(name: string, permissions: string, merge: string[]): string {
    return write(
      join(specs, `${name}.md`),
      [
        "---",
        "version: 1",
        "kind: work",
        `branch: "fix/${name}"`,
        `common: "${common}"`,
        "paths: [src/net/client.ts]",
        "worker: {agent: codex, model: gpt-6.1-sol, effort: medium, row: impl-planned, reason: 테스트}",
        "board: {none: 조사}",
        "loop: {none: 테스트}",
        `permissions: ${permissions}`,
        ...merge,
        "---",
        `# ${name}`,
        "## 할 일",
        "- 고친다.",
        "",
      ].join("\n"),
    )
  }
  const readyOnly = lint([front("ready-only", "[push]", ["merge:", "  ready_when: 배포 댓글"])])
  assert.equal(readyOnly.code, 1, readyOnly.stdout)
  assert.match(readyOnly.stdout, /프론트매터: `merge\.ready_when` 은 `merge\.draft` 가 있을 때만 적는다/)
  const permOnly = lint([front("perm-only", "[push, pr-ready]", [])])
  assert.equal(permOnly.code, 1, permOnly.stdout)
  assert.match(permOnly.stdout, /프론트매터: `pr-ready` 는 `merge\.ready_when` 이 있을 때만 적는다/)
})

test("머지를 미루거나 금지하는 다른 말투도 merge.draft 가 없으면 경고하고, 이어지는 뒷일의 시점은 머지 조건으로 읽지 않는다", () => {
  const held = (text: string) => /머지 보류:/.test(lint([spec("hold", text)]).stdout)
  for (const text of [
    "머지는 확인 후에 한다",
    "**머지**는 이번 주가 지나기 전에는 하지 않는다",
    "머지는 금요일 전까지 미룬다",
    "머지는 답을 받을 때까지 미룬다",
    "답을 받기 전까지 머지하지 않는다",
    "답을 받을 때까지 머지를 하지 않는다",
    "배포 전에는 머지 금지",
  ])
    assert.equal(held(text), true, text)
  for (const text of ["머지는 worker 가 하고 배포 뒤에 결과를 적는다", "머지는 사람에게 맡기지 말고 배포 뒤에 결과를 적는다"]) assert.equal(held(text), false, text)
})

test("완료 담당 문장과 코드 예시의 머지 조건은 경고하지 않는다", () => {
  for (const text of [
    "머지는 코디네이터가 한다",
    "머지는 하지 않는다",
    "PR 머지를 확인한 뒤에 worker_done 을 보낸다",
    "머지는 코디네이터가 하고, 그 뒤에 정리를 보낸다",
    "머지는 하지 않고 push 후에 status 를 보낸다",
    "머지를 기다리지 않고 뒤에 이어간다",
    "머지 뒤에 브랜치를 정리한다",
    "PR 을 머지한 뒤에 완료를 보낸다",
    "```text\n머지는 확인 뒤에 한다\n```",
  ]) {
    const r = lint([spec("no-hold-warning", text)])
    assert.equal(r.code, 0, r.stdout)
    assert.doesNotMatch(r.stdout, /: 머지 보류:/)
  }
})

test("옛 보류 줄이 남은 지시서는 계속 읽고 merge.draft 로 옮기라고 경고한다", () => {
  const r = lint([spec("old-line", "머지는 확인 뒤에 한다\n- **머지 보류:** 확인 대기")])
  assert.equal(r.code, 0, r.stdout)
  assert.match(r.stdout, /머지 보류: 옛 보류는 읽지 않는다.*merge\.draft/)
  assert.match(r.stdout, /머지 조건을 적었지만 merge\.draft 가 없다/)
})

test("새 항목 요청과 항목 id 를 함께 쓰면 보드 오류다", () => {
  const bad = lint([spec("both", "보드 항목: 새로\n보드 항목 id: a")])
  assert.equal(bad.code, 1)
  assert.match(bad.stdout, /보드:/)
  const good = lint([spec("new", "보드 항목: 새로")])
  assert.equal(good.code, 0)
  assert.doesNotMatch(good.stdout, /보드:/)
})

describe("붙일 보드 항목", () => {
  function board(items: Record<string, unknown>[]): void {
    write(join(repo, ".orch/board.json"), JSON.stringify({ items }))
  }
  // 보드 검사만 보게 제목 줄, 선택 줄, 브랜치 줄을 둔다. head 는 머리, body 는 할 일 첫 줄이다
  function boardSpec(name: string, head: string, body = "루프 없이: 테스트 지시서다"): string {
    return write(join(specs, `${name}.md`), `# ${name}\n${SELECTED}\n브랜치: \`feat/${name}\`\n${head}\n## 할 일\n${body}\n`)
  }
  function findings(text: string): string[] {
    return text.split("\n").filter((line) => line.includes(": 보드: "))
  }
  function feature(name: string, design = false): string {
    const dir = join(repo, "docs/features", name)
    if (design) write(join(dir, "design.md"), "# 설계\n")
    return write(join(dir, "spec.md"), "# 기능\n확인: 2026-11-02\n\n## 목표\n\n고친다\n")
  }

  test("보드 파일이 없으면 보지 않는다", () => {
    assert.deepEqual(lint([boardSpec("lonely", "")]), { code: 0, stdout: "" })
  })

  test("붙일 항목이 없으면 브랜치, 업무, 기능 폴더를 알리며 막는다", () => {
    board([{ id: "other", status: "doing", branch: "feat/other" }])
    const r = lint([boardSpec("missing", "두레이 업무: P/7")])
    assert.equal(r.code, 1, r.stdout)
    assert.deepEqual(findings(r.stdout), [
      "missing.md:1: 보드: 붙일 보드 항목을 찾지 못했다(브랜치 feat/missing, 업무 P/7, 기능 폴더 없음). 지시서 머리에 `보드 항목 id: <id>`, `보드 항목: 새로`, `보드 항목 없음: <이유>` 가운데 하나를 적는다",
    ])
  })

  test("붙일 항목이 없으면 머리의 세 줄과 비슷한 열린 항목을 함께 알린다", () => {
    board([
      { id: "req-a", status: "doing", title: "보드 항목 후보 보이기", branch: "feat/other" },
      { id: "req-b", status: "done", title: "후보 보이기 끝난 일" },
    ])
    const r = lint([boardSpec("후보", "")])
    assert.equal(r.code, 1, r.stdout)
    const [line] = findings(r.stdout)
    assert.match(line, /`보드 항목 id: <id>`, `보드 항목: 새로`, `보드 항목 없음: <이유>` 가운데 하나를 적는다/)
    assert.match(line, /비슷한 열린 항목: req-a\(보드 항목 후보 보이기\)$/)
  })

  test("새 지시서에서 기존 보드 항목을 연결하도록 안내하고, 자동 단계 번호를 함께 받는다", () => {
    board([{ id: "mine", status: "doing", branch: "feat/other" }])
    const file = join(specs, "auto-yaml.md")
    const yaml = (fields: string) =>
      write(
        file,
        [
          "---",
          "version: 1",
          "kind: work",
          "branch: feat/auto-guidance",
          `common: "${join(specs, "spec-common.md")}"`,
          "worker: {agent: codex, model: gpt-6.1-sol, effort: medium, row: impl-planned, reason: 테스트}",
          `board: ${fields}`,
          "loop: {none: 기존 동작을 조사한다}",
          "permissions: []",
          "---",
          "# 자동 단계",
          "## 할 일",
          "기존 안내를 확인한다.",
          "## 완료 기준",
          "worker_done 첫 줄을 완료: 로 적는다.",
          "",
        ].join("\n"),
      )

    const unlinked = lint([yaml('{ none: "관련 항목 mine" }')])
    assert.equal(unlinked.code, 1, unlinked.stdout)
    assert.match(findings(unlinked.stdout).join("\n"), /`board\.none` 대신 `board\.id: mine`/)
    const linked = lint([yaml('{ id: "mine", step: 2 }')])
    assert.equal(linked.code, 0, linked.stdout)
  })

  test("같은 브랜치의 항목이나 지시서 id, 새로 요청은 통과한다", () => {
    board([{ id: "mine", status: "doing", branch: "feat/found" }])
    assert.deepEqual(lint([boardSpec("found", "")]), { code: 0, stdout: "" })
    assert.deepEqual(lint([boardSpec("given", "보드 항목 id: new-item")]), { code: 0, stdout: "" })
    assert.deepEqual(lint([boardSpec("fresh", "보드 항목: 새로")]), { code: 0, stdout: "" })
  })

  test("--worktree 로 준 워크트리의 항목을 붙일 항목으로 찾는다", () => {
    board([{ id: "mine", status: "doing", worktree: "retry" }])
    const file = boardSpec("by-worktree", "")
    assert.equal(run(["--repo", repo, "--worktree", join(tmp, "trees/retry"), file]).code, 0)
    assert.equal(run(["--repo", repo, "--worktree", join(tmp, "trees/other"), file]).code, 1)
  })

  test("같은 업무의 열린 항목이 둘이면 고르지 않고 막는다", () => {
    board([
      { id: "a", status: "doing", "task-ref": "P/7" },
      { id: "b", status: "todo", "task-ref": "P/7" },
    ])
    const r = lint([boardSpec("twice", "두레이 업무: P/7")])
    assert.equal(r.code, 1, r.stdout)
    assert.deepEqual(findings(r.stdout), ["twice.md:1: 보드: 붙일 보드 항목이 둘 이상이다(a, b). 지시서 머리에 `보드 항목 id: <id>` 를 적는다"])
  })

  test("`보드 항목 없음:` 은 이유가 있어야 하고 id 와 함께 쓰지 않는다", () => {
    board([])
    assert.deepEqual(lint([boardSpec("none-ok", "보드 항목 없음: 일회성 조사다")]), { code: 0, stdout: "" })
    const r = lint([boardSpec("none-empty", "보드 항목 없음:"), boardSpec("none-id", "보드 항목 없음: 조사\n보드 항목 id: x")])
    assert.equal(r.code, 1, r.stdout)
    assert.deepEqual(findings(r.stdout), [
      "none-empty.md:4: 보드: `보드 항목 없음:` 뒤에 이유가 없다. 보드 항목 없이 띄우는 이유를 한 줄로 적는다",
      "none-id.md:4: 보드: `보드 항목 없음:` 과 `보드 항목 id:` 를 함께 쓰지 않는다. 하나만 남긴다",
    ])
  })

  test("`보드 항목 없음:` 이유의 기존 항목 id 는 명시해서 연결하도록 안내한다", () => {
    board([
      { id: "req-board", status: "doing" },
      { id: "feat/v1.2", status: "doing" },
    ])
    for (const reason of ["보드 항목 `req-board` 의 단계는 코디네이터가 고친다", "관련 항목(req-board)."]) {
      const r = lint([boardSpec("none-linked", `보드 항목 없음: ${reason}`)])
      assert.equal(r.code, 1, r.stdout)
      assert.deepEqual(findings(r.stdout), ["none-linked.md:4: 보드: `보드 항목 없음:` 이유에 기존 항목 req-board 가 있다. 지시서 머리에 `보드 항목 id: req-board` 를 적는다"])
    }
    const dotted = lint([boardSpec("none-dotted", "보드 항목 없음: 관련 항목(feat/v1.2).")])
    assert.equal(dotted.code, 1, dotted.stdout)
    assert.match(findings(dotted.stdout)[0], /`보드 항목 id: feat\/v1\.2`/)
    assert.deepEqual(lint([boardSpec("none-unlinked", "보드 항목 없음: req-board-old 와 feat/v1.20 관련 조사다")]), { code: 0, stdout: "" })
  })

  test("리뷰와 중간 과정 지시서, 이미 띄운 지시서는 보지 않는다", () => {
    board([])
    const review = boardSpec("review", "리뷰 PR: #3")
    const interim = boardSpec("interim", "중간 과정: PR #4")
    const active = boardSpec("active", "")
    const r = run(["--repo", repo, "--active", active, review, interim])
    assert.deepEqual(findings(r.stdout), [])
  })

  test("기능 폴더로 찾고, 지시서 id 의 항목이 다른 기능을 따라가면 막는다", () => {
    const a = feature("a")
    board([
      { id: "feature-a", status: "doing", feature: "docs/features/a", "feature-repo": repo, details: [{ text: "1. [ask] 기능 technical-design", done: false }] },
      { id: "feature-b", status: "doing", feature: "docs/features/b", "feature-repo": repo },
    ])
    const loop = `루프를 쓴다(스펙: ${a})`
    const r = lint([boardSpec("by-feature", "기능 단계: technical-design", loop), boardSpec("wrong-id", "보드 항목 id: feature-b\n기능 단계: technical-design", loop)])
    assert.equal(r.code, 1, r.stdout)
    assert.deepEqual(findings(r.stdout), ["wrong-id.md:4: 보드: 항목 feature-b 는 다른 기능 폴더 docs/features/b 를 따라간다. 이 기능의 항목 id 를 적는다"])
  })

  test("보드의 다음 단계와 지시서의 첫 단계가 어긋나면 막는다", () => {
    const a = feature("a", true)
    board([{ id: "feature-a", status: "doing", feature: "docs/features/a", "feature-repo": repo, details: [{ text: "1. [ask] 기능 technical-design", done: false }] }])
    const r = lint([boardSpec("ahead", "보드 항목 id: feature-a\n기능 단계: implementation 1/1", `루프를 쓴다(스펙: ${a})`)])
    assert.equal(r.code, 1, r.stdout)
    assert.deepEqual(findings(r.stdout), [`ahead.md:5: 보드: 항목 feature-a 의 다음 단계는 technical-design 인데 지시서는 implementation 1/1 부터 시작한다. ${FINISH_STAGE_HINT}`])
  })

  test("PR 줄이 있는 항목은 구현 단계와 재설계 지시서를 받고, 없는 PR 줄 번호와 머지된 줄은 띄우기 전에 막는다", () => {
    const a = feature("a", true)
    const row = (id: string, number: number, name: string, merged = false) => ({
      id,
      number,
      name,
      requirements: [],
      after: [],
      status: merged ? "머지됨" : "계획 전",
      prs: merged ? [{ repo: "", number: 90 + number, merged: true }] : [],
    })
    board([
      {
        id: "feature-a",
        status: "doing",
        feature: "docs/features/a",
        "feature-repo": repo,
        details: [
          { text: "1. 기능 technical-design", done: true },
          { text: "2. [ask] 기능 implementation 1/1", done: false },
        ],
        "pr-rows": [row("r1", 1, "저장", true), row("r2", 2, "화면")],
      },
    ])
    const loop = `루프를 쓴다(스펙: ${a})`
    const ok = lint([
      boardSpec("impl-two", "보드 항목 id: feature-a\n기능 단계: implementation 2/2 verify\nPR 줄: 2", loop),
      boardSpec("redesign", "보드 항목 id: feature-a\n기능 단계: technical-design", loop),
    ])
    assert.deepEqual(findings(ok.stdout), [])
    const bad = lint([
      boardSpec("none", "보드 항목 id: feature-a\n기능 단계: implementation 2/2\nPR 줄: 9", loop),
      boardSpec("merged", "보드 항목 id: feature-a\n기능 단계: implementation 1/2\nPR 줄: 1", loop),
      boardSpec("word", "보드 항목 id: feature-a\n기능 단계: implementation 2/2\nPR 줄: 화면", loop),
    ])
    assert.equal(bad.code, 1, bad.stdout)
    assert.deepEqual(findings(bad.stdout), [
      "none.md:6: 보드: 항목 feature-a 에 PR 줄 9 가 없다. 있는 줄: 1 저장, 2 화면",
      "merged.md:6: 보드: 항목 feature-a 의 PR 줄 1 저장 은 이미 머지됐다",
      "word.md:6: 보드: `PR 줄:` 에는 PR 줄 번호 하나를 적는다: 화면",
    ])
  })

  test("기능 단계가 없는 지시서와 리뷰, 검증, 중간 과정 지시서의 PR 줄 번호도 띄우기 전에 검사한다", () => {
    const row = (id: string, number: number, name: string, pr: number, merged = false) => ({ id, number, name, requirements: [], after: [], prs: [{ repo: "", number: pr, merged }] })
    const item = { id: "feature-a", status: "doing", details: [{ text: "1. 기능 technical-design", done: true }] }
    board([
      { ...item, "pr-rows": [row("r1", 1, "저장", 91, true), row("r2", 2, "화면", 92)] },
      { ...item, id: "plain" },
    ])
    const loop = "루프 없이: 작은 수정"
    const spec = (name: string, head: string, id = "feature-a") => boardSpec(name, `보드 항목 id: ${id}\n${head}`, loop)
    const boards = (specs: string[]) => findings(lint(specs).stdout).filter((line) => line.includes(": 보드: "))
    assert.deepEqual(boards([spec("work", "PR 줄: 2"), spec("review", "PR 줄: 1\n리뷰 PR: #91"), spec("verify", "PR 줄: 1\nworker 역할: 검증"), spec("fix", "PR 줄: 2\n중간 과정: PR #92")]), [])
    const missing = "항목 feature-a 에 PR 줄 9 가 없다. 있는 줄: 1 저장, 2 화면"
    assert.deepEqual(
      boards([
        spec("work", "PR 줄: 9"),
        spec("merged", "PR 줄: 1"),
        spec("review", "PR 줄: 9\n리뷰 PR: #91"),
        spec("other", "PR 줄: 2\n리뷰 PR: #91"),
        spec("verify", "PR 줄: 9\nworker 역할: 검증"),
        spec("fix", "PR 줄: 9\n중간 과정: PR #92"),
        spec("plain", "PR 줄: 1", "plain"),
      ]).map((line) => line.replace(/^(\w+)\.md:\d+: 보드: /, "$1 ")),
      [
        `work ${missing}`,
        "merged 항목 feature-a 의 PR 줄 1 저장 은 이미 머지됐다",
        `review ${missing}`,
        "other 항목 feature-a: 지시서의 PR 줄 PR2 과 PR #91 가 걸린 줄 PR1 이 다르다",
        `verify ${missing}`,
        `fix ${missing}`,
        "plain 항목 plain 에 PR 줄이 없다. PR 줄은 PR 나눔 표가 있는 설계 PR 이 머지될 때 생긴다",
      ],
    )
  })

  test("PR 줄이 모두 머지된 항목은 끝나지 않은 숨긴 기능 docs-consolidate 줄로 기능 전체 문서 정리를 띄우고, 끝난 verify 는 막는다", () => {
    const a = feature("a", true)
    const merged = (id: string, number: number, name: string) => ({ id, number, name, requirements: [], after: [], status: "머지됨", prs: [{ repo: "", number: 90 + number, merged: true }] })
    board([
      {
        id: "feature-a",
        status: "doing",
        feature: "docs/features/a",
        "feature-repo": repo,
        details: [
          { text: "1. 기능 technical-design", done: true },
          { text: "2. 기능 verify", done: true },
          { text: "3. 기능 docs-consolidate", done: false },
        ],
        "pr-rows": [merged("r1", 1, "저장"), merged("r2", 2, "화면")],
      },
    ])
    const loop = `루프를 쓴다(스펙: ${a})`
    const ok = lint([boardSpec("docs", "보드 항목 id: feature-a\n기능 단계: docs-consolidate", loop)])
    assert.deepEqual(findings(ok.stdout), [])
    const bad = lint([boardSpec("verify", "보드 항목 id: feature-a\n기능 단계: verify", loop)])
    assert.equal(bad.code, 1, bad.stdout)
    assert.deepEqual(findings(bad.stdout), ["verify.md:5: 보드: 항목 feature-a 의 PR 줄이 모두 머지됐다. 항목에 `기능 verify` 단계 줄을 더하거나 `보드 항목 id:` 로 다른 항목을 고른다"])
  })

  test("YAML로 지정한 PR 줄이 없거나 이미 머지됐으면 번호가 적힌 줄에서 이유를 알린다", () => {
    const target = feature("a", true)
    board([
      {
        id: "feature-a",
        status: "doing",
        feature: "docs/features/a",
        "feature-repo": repo,
        details: [{ text: "1. 기능 technical-design", done: true }],
        "pr-rows": [
          { id: "r1", number: 1, name: "저장", requirements: [], after: [], prs: [{ repo: "", number: 91, merged: true }] },
          { id: "r2", number: 2, name: "화면", requirements: [], after: [], prs: [] },
        ],
      },
    ])
    const yaml = (number: number) =>
      write(
        join(specs, `yaml-${number}.md`),
        [
          "---",
          "version: 1",
          "kind: work",
          `branch: feat/yaml-${number}`,
          `common: "${join(specs, "spec-common.md")}"`,
          "worker: {agent: codex, model: gpt-6.1-sol, effort: medium, row: impl-planned, reason: 테스트}",
          "board:",
          "  id: feature-a",
          `  pr_row: ${number}`,
          `loop: {spec: "${target}", stages: implementation 2/2}`,
          "permissions: [push, pr-create, review-comment]",
          "paths: [src/net/client.ts]",
          "---",
          "# 구현",
          "## 할 일",
          "화면을 고친다.",
          "",
        ].join("\n"),
      )
    const accepted = lint([yaml(2)])
    assert.equal(accepted.code, 0, accepted.stdout)
    const result = lint([yaml(9), yaml(1)])
    assert.equal(result.code, 1, result.stdout)
    assert.deepEqual(findings(result.stdout), ["yaml-9.md:9: 보드: 항목 feature-a 에 PR 줄 9 가 없다. 있는 줄: 1 저장, 2 화면", "yaml-1.md:9: 보드: 항목 feature-a 의 PR 줄 1 저장 은 이미 머지됐다"])
  })

  test("두 자리 PR 줄 번호는 받고, 번호 뒤에 글이 붙거나 0 이거나 보드에 없는 항목의 PR 줄이면 막는다", () => {
    board([{ id: "many", status: "doing", "pr-rows": [{ id: "r12", number: 12, name: "화면", requirements: [], after: [], prs: [] }] }])
    const rows = (head: string) => findings(lint([boardSpec("rows", head)]).stdout)
    assert.deepEqual(rows("보드 항목 id: many\nPR 줄: 12"), [])
    for (const value of ["12번", "0", "#12"]) assert.match(rows(`보드 항목 id: many\nPR 줄: ${value}`)[0] ?? "", /PR 줄 번호 하나를 적는다/, value)
    assert.match(rows("보드 항목 id: fresh\nPR 줄: 1")[0] ?? "", /항목 fresh 에 PR 줄이 없다/)
    assert.deepEqual(rows("리뷰 PR: #7\nPR 줄: 12"), [], "항목을 적지 않은 리뷰 지시서는 PR 로 항목을 찾는다")
  })

  test("설계 머지 뒤의 구현 자리 줄 1/1 은 구현 PR 이 여럿인 1/n 지시서를 받는다", () => {
    const a = feature("a", true)
    board([
      {
        id: "feature-a",
        status: "doing",
        feature: "docs/features/a",
        "feature-repo": repo,
        details: [
          { text: "1. 기능 technical-design", done: true },
          { text: "2. [ask] 기능 implementation 1/1: 기존 응답 확인", done: false },
        ],
      },
    ])
    const loop = `루프를 쓴다(스펙: ${a})`
    const first = lint([boardSpec("impl-first", "보드 항목 id: feature-a\n기능 단계: implementation 1/3", loop)])
    assert.deepEqual(findings(first.stdout), [])
    assert.equal(first.code, 0, first.stdout)
    const later = lint([boardSpec("impl-later", "보드 항목 id: feature-a\n기능 단계: implementation 2/3", loop)])
    assert.equal(later.code, 1, later.stdout)
    assert.match(findings(later.stdout).join("\n"), /다음 단계는 implementation 1\/1 인데 지시서는 implementation 2\/3 부터/)
  })

  test("새 항목은 스펙을 새로 쓰는 단계부터 받고, 스펙이 아직 없는데 그 뒤 단계부터 시작하면 막는다", () => {
    board([])
    const starts = (stages: string) => findings(lint([boardSpec("new-spec", `보드 항목 id: fresh-item\n기능 단계: ${stages}`, "루프를 쓴다(스펙: 새로 쓴다)")]).stdout)
    assert.deepEqual(starts("spec"), [])
    assert.match(starts("implementation 1/1")[0] ?? "", /지시서는 implementation 1\/1 부터 시작한다/)
  })

  test("새 항목은 설계가 시작 브랜치에 있을 때만 구현 1차부터 받는다", () => {
    board([])
    const head = "보드 항목 id: fresh-item\n기능 단계: implementation 1/2"
    const without = lint([boardSpec("no-design", head, `루프를 쓴다(스펙: ${feature("plain")})`)])
    assert.equal(without.code, 1, without.stdout)
    assert.match(findings(without.stdout).join("\n"), /no-design\.md:5: 보드: 항목 fresh-item 의 다음 단계는 technical-design 인데/)
    const withDesign = lint([boardSpec("has-design", head, `루프를 쓴다(스펙: ${feature("designed", true)})`)])
    assert.deepEqual(findings(withDesign.stdout), [])
    assert.equal(withDesign.code, 0, withDesign.stdout)
  })
})

test("머리에서 공통 지시서를 상대 경로로 가리키면 절대 경로를 안내하고, 절대 경로와 배경 절의 예시는 넘긴다", () => {
  const common = write(join(specs, "spec-common.md"), "공통 규칙\n")
  const r = run(["--repo", repo, spec("spec-rel", "공통 지시서: `.orch/specs/spec-common.md` 를 먼저 읽는다.")])
  assert.equal(r.code, 0, r.stdout)
  assert.ok(r.stdout.includes(`spec-rel.md:1: 공통 참조: \`.orch/specs/spec-common.md\` 는 상대 경로라`), r.stdout)
  assert.ok(r.stdout.includes(`절대 경로로 적는다(예: ${common})`), r.stdout)
  assert.match(r.stderr, /공통 참조 경고 1건/)
  const ok = run(["--repo", repo, spec("spec-abs", `공통 지시서: ${common} 를 먼저 읽는다.`)])
  assert.doesNotMatch(ok.stdout, /공통 참조/)
  const background = write(join(specs, "spec-bg.md"), `# 배경만\n공통 지시서: ${common}\n${SELECTED}\n${BRANCH}\n## 배경\n옛 지시서는 .orch/specs/spec-common.md 를 가리켰다.\n${NO_LOOP}\n`)
  assert.doesNotMatch(run(["--repo", repo, background]).stdout, /공통 참조/)
})

test("추천: 고른 후보가 그 행의 1등이 아니면 이유 칸을 채우라는 경고 한 줄을 내고 종료 코드는 0 이다", () => {
  const file = spec("recommend", "보드 항목 없음: 테스트")
  const current = JSON.stringify({ agent: "codex", model: "gpt-6.2-sol", effort: "medium" })
  const other = run(["--repo", repo, "--recommended", current, file])
  assert.equal(other.code, 0, other.stdout + other.stderr)
  assert.match(
    other.stdout,
    /recommend\.md:\d+: 추천: 행 impl-planned 의 1등은 `codex gpt-6\.2-sol medium` \(orch routing recommend --row impl-planned\)\. 고른 `codex gpt-6\.1-sol medium` 로 띄우려면 worker 선택의 이유 칸에 선택한 이유를 적는다/,
  )
  assert.match(other.stderr, /추천 경고 1건/)
  assert.doesNotMatch(other.stderr, /경로 경고 [1-9]/)
})

test("추천: 고른 후보가 1등이거나 1등이 없으면 경고하지 않는다", () => {
  const file = spec("recommend-same", "보드 항목 없음: 테스트")
  write(file, readFileSync(file, "utf8").replace("gpt-6.1-sol", "gpt-6.2-sol"))
  for (const given of [JSON.stringify({ agent: "codex", model: "gpt-6.2-sol", effort: "medium" }), "none"]) {
    const r = run(["--repo", repo, "--recommended", given, file])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /추천:/)
  }
})

test("추천: 전달받은 1등이 행 후보 밖이거나 이전 세대이면 경고하지 않는다", () => {
  const file = spec("recommend-outside", "보드 항목 없음: 테스트")
  write(file, readFileSync(file, "utf8").replace("gpt-6.1-sol", "gpt-6.2-sol"))
  for (const worker of [
    { agent: "claude", model: "claude-sonnet-5-5", effort: "medium" },
    { agent: "codex", model: "gpt-6.1-sol", effort: "medium" },
  ]) {
    const r = run(["--repo", repo, "--recommended", JSON.stringify(worker), file])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /추천:/)
  }
})

test("추천: 같은 계열에서 한 세대 이전 모델을 고르면 이유를 적으라는 경고가 나온다", () => {
  const file = spec("recommend-old", "보드 항목 없음: 테스트")
  const recommended = JSON.stringify({ agent: "codex", model: "gpt-6.2-sol", effort: "medium" })
  const r = run(["--repo", repo, "--recommended", recommended, file])
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /1등은 `codex gpt-6\.2-sol medium`.*고른 `codex gpt-6\.1-sol medium`/)
})

test("추천: 매일 저장된 순위를 사용하고 바뀐 기본 후보만 지시서에서 허용한다", () => {
  const machine = join(tmp, "recommend-machine")
  const defaultWorker = { agent: "codex", model: "gpt-6.2-sol", effort: "high" }
  const outside = { agent: "claude", model: "claude-opus-5-5", effort: "high" }
  const extra = { ORCH_MACHINE_DIR: machine }
  write(
    join(machine, "routing-policy.json"),
    JSON.stringify({
      recalculated_at: Date.now(),
      catalog: [defaultWorker, outside],
      rows: [
        {
          id: "impl-planned",
          default_candidate: defaultWorker,
          candidates: [
            { ...defaultWorker, rank: 1, ratio: 0.95 },
            { ...outside, rank: null, ratio: 0.05 },
          ],
        },
      ],
    }),
  )
  const file = spec("recommend-live", "보드 항목 없음: 테스트")
  const lookup = withEnv(extra, liveRecommend)
  const original = readFileSync(file, "utf8")
  const r = runInProcess(["--repo", repo, file], extra, lookup)
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /추천: 행 impl-planned 의 1등은 `codex gpt-6\.2-sol high`/)
  write(file, original.replace("gpt-6.1-sol", "gpt-6.2-sol").replace("effort `medium`", "effort `high`"))
  const allowed = runInProcess(["--repo", repo, file], extra, lookup)
  assert.equal(allowed.code, 0, allowed.stdout + allowed.stderr)
  assert.doesNotMatch(allowed.stdout, /추천:/)
  write(file, readFileSync(file, "utf8").replace("`codex` `gpt-6.2-sol`", "`claude` `claude-opus-5-5`"))
  assert.match(runInProcess(["--repo", repo, file], extra, lookup).stdout, /후보 밖/)
})

test("추천: --recommended 를 읽지 못하면 사용법 오류로 끝내지 않고 추천 검사만 건너뛴다", () => {
  const r = run(["--repo", repo, "--recommended", "claude", spec("recommend-bad", "보드 항목 없음: 테스트")])
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.doesNotMatch(r.stdout, /추천:/)
})

describe("발견 목록(lintSpecs)", () => {
  test("겹침은 막는 발견, 추천은 경고로 종류와 파일, 줄을 담아 돌려주고 추천 1등은 받은 조회기에 행을 물어 얻는다", () => {
    const a = spec("spec-net", "담당: `src/net/retry.ts`\n")
    const b = spec("spec-retry", "- 담당: `src/net/retry.ts`\n")
    const asked: string[] = []
    const recommend: Recommend = (root, row) => {
      asked.push(`${root} ${row}`)
      return [{ agent: "codex", model: "gpt-6.2-sol", effort: "medium" }]
    }
    const findings = withEnv(undefined, () => withFake(() => lintSpecs({ repo, specs: [a, b], recommend })))
    const overlap = findings.find((f) => f.kind === "겹침")
    assert.deepEqual(overlap && { ...overlap, text: undefined }, { kind: "겹침", blocking: true, file: "spec-net.md", line: 1, text: undefined }, JSON.stringify(findings))
    const recommends = findings.filter((f) => f.kind === "추천")
    assert.equal(recommends.length, 2, JSON.stringify(findings))
    assert.ok(
      recommends.every((f) => !f.blocking),
      "추천은 경고다",
    )
    assert.deepEqual(asked, [`${repo} impl-planned`, `${repo} impl-planned`], "지시서마다 받은 조회기에 행을 묻는다")
    assert.ok(findings.findIndex((f) => !f.blocking) > findings.findIndex((f) => f.blocking), "막을 발견이 경고보다 앞이다")
  })

  test("--json 은 발견 줄과 같은 발견을 목록으로 내고 요약과 종료 코드는 그대로다", () => {
    const a = spec("spec-net", "담당: `src/net/**`\n")
    const b = spec("spec-retry", "- 담당: `src/net/retry.ts`\n")
    const args = ["--repo", repo, "--recommended", "none", a, b]
    const lines = runInProcess(args)
    const json = runInProcess([...args, "--json"])
    assert.equal(json.code, lines.code)
    assert.equal(json.stderr, lines.stderr)
    const { findings } = JSON.parse(json.stdout) as { findings: Parameters<typeof renderFinding>[0][] }
    assert.equal(findings.map(renderFinding).join("\n") + "\n", lines.stdout)
  })
})

describe("공동 1등 읽기", () => {
  const first = { agent: "codex", model: "gpt-6.2-sol", effort: "medium" }
  const second = { agent: "claude", model: "claude-sonnet-5-6", effort: "high" }
  test("표에서 허용한 공동 1등 가운데 하나를 고르면 안내를 생략한다", () => {
    const file = spec("recommend-joint", "보드 항목 없음: 테스트")
    const old = readFileSync(file, "utf8").replace("impl-planned", "review")
    write(file, old)
    const lookup = fixedRecommend([first, second])
    const prior = runInProcess(["--repo", repo, file], undefined, lookup)
    assert.equal(prior.code, 0, prior.stdout + prior.stderr)
    assert.match(prior.stdout, /공동 1등.*gpt-6\.2-sol medium.*claude-sonnet-5-6 high/)
    write(file, old.replace("gpt-6.1-sol", "gpt-6.2-sol"))
    assert.doesNotMatch(runInProcess(["--repo", repo, file], undefined, lookup).stdout, /추천:/)
  })
})

test("정리하지 않은 공통 지시서 사본은 정리 명령을 안내하는 경고이고 막지 않는다", () => {
  const common = write(join(specs, "spec-common.md"), "## 공통 규칙 (모든 worker)\n\n- 낡은 문장 <!-- orch-rule: verify -->\n- 자리 `handoff/pending/x/`\n")
  const r = run(["--repo", repo, spec("spec-a", "담당: `src/a/**`")])
  assert.equal(r.code, 0, r.stdout)
  assert.ok(r.stdout.includes(`${common}:1: 공통: 정리하지 않은 공통 지시서 사본이다`), r.stdout)
  assert.match(r.stdout, /orch spec common-migrate/)
  assert.match(r.stderr, /공통 경고 1건/)
})

test("정리한 공통 지시서의 이름 문제는 줄마다 경고하고 막지 않는다", () => {
  const common = write(
    join(specs, "spec-common.md"),
    `${ownMark()}\n- 하나 <!-- orch-rule: no-such -->\n- 둘 <!-- orch-rule: adr -->\n- 셋 <!-- orch-rule: verify -->\n- 넷 <!-- orch-rule: verify -->\n`,
  )
  const r = run(["--repo", repo, spec("spec-a", "담당: `src/a/**`")])
  assert.equal(r.code, 0, r.stdout)
  assert.ok(r.stdout.includes(`${common}:2: 공통: 공통 규칙에 없는 이름이다: no-such`), r.stdout)
  assert.ok(r.stdout.includes(`${common}:3: 공통: adr 은 스킬이 없앤 규칙 이름이다`), r.stdout)
  assert.ok(r.stdout.includes(`${common}:4: 공통: 같은 규칙 이름 verify 이 둘 이상 있다: 4, 5줄`), r.stdout)
  assert.match(r.stderr, /공통 경고 3건/)
})

test("합친 문서에 쓰이는 값이 빠지면 이름과 채우는 방법을 경고하고, 값을 채우면 조용하다", () => {
  const template = { SPEC_TEMPLATE: TEMPLATE }
  const a = spec("spec-a", "담당: `src/a/**`")
  write(join(repo, ".orch", "config.json"), JSON.stringify({ finish: { base_branch: "main" } }))
  const r = run(["--repo", repo, a], template)
  assert.equal(r.code, 0, r.stdout)
  for (const name of ["verify_command", "format_command"]) assert.ok(r.stdout.includes(`공통: 빠진 값 ${name}: orch config set worker.common.${name}`), r.stdout)
  write(join(repo, ".orch", "config.json"), JSON.stringify({ finish: { base_branch: "main" }, worker: { common: { verify_command: "npm test", format_command: false } } }))
  assert.equal(run(["--repo", repo, a], template).stdout, "")
})

test("정리한 공통 지시서가 옛 handoff/ 자리를 적으면 줄마다 인계 오류로 막고, 새 자리로 바꾸면 통과한다", () => {
  const common = write(join(specs, "spec-common.md"), `${ownMark()}\n- 본문은 \`handoff/pending/x/\` 에 둔다.\n\`\`\`\nhandoff/pending/\n\`\`\`\n`)
  const a = spec("spec-a", "담당: `src/a/**`")
  const r = run(["--repo", repo, a])
  assert.equal(r.code, 1, r.stdout)
  assert.ok(r.stdout.includes(`${common}:2: 인계: `), r.stdout)
  assert.equal(r.stdout.split(": 인계: ").length, 2, "코드 블록 안의 예시는 보지 않는다")
  write(common, readFileSync(common, "utf8").replace("`handoff/", "`from-workers/"))
  assert.equal(run(["--repo", repo, a]).code, 0)
})

describe("먼저 띄운 worker 가 고친 파일과의 겹침", () => {
  const yaml = (fields: string) =>
    `---\nversion: 1\n${fields}\ncommon: /tmp/spec-common.md\nworker: {agent: codex, model: gpt-6.1-sol, effort: medium, row: impl-planned, reason: 테스트}\nboard: {none: 테스트}\nloop: {none: 테스트}\n---\n# 앞 일\n`
  // 활성 지시서와 그 worker 의 워크트리(origin/main 에서 시작)를 만들고 띄운 기록을 남긴다
  function launched(body: string, record: Record<string, string> = {}, name = "spec-old"): { file: string; tree: string } {
    if (!fake.run(["-C", repo, "rev-parse", "--verify", "-q", "refs/remotes/origin/main"]).stdout) {
      git("-C", repo, "commit", "-q", "-m", "base")
      git("-C", repo, "update-ref", "refs/remotes/origin/main", "HEAD")
    }
    const tree = join(tmp, "wt-active")
    git("-C", repo, "worktree", "add", "-q", "-b", "active", tree)
    const file = write(join(specs, `${name}.md`), body.startsWith("---") ? body : `# 앞 일\n${body}`)
    write(
      join(
        withFake(() => orchDir(repo)),
        "state",
        "launched-workers",
        "ctx_old.json",
      ),
      JSON.stringify({ dispatch: "ctx_old", worktree: tree, spec: file, ...record }),
    )
    return { file, tree }
  }

  function checkPlan(own = spec("spec-new", "담당: `src/net/**`")) {
    write(join(repo, "tasks/plan1/phase-01.md"), "## 변경 파일\n| 파일 | 변경 |\n| --- | --- |\n| `src/ui/panel.ts` | 수정 |\n")
    return run(["--repo", repo, "--plan", join(repo, "tasks/plan1"), own])
  }

  test("계획의 예상 경로 밖 파일을 도는 worker 도 실제로 고쳤으면 그 파일과 작업을 알리고 막는다", () => {
    const { file, tree } = launched("담당: `src/net/**`\n")
    livePlanSpecs = [file]
    write(join(tree, "src/ui/panel.ts"), "export class Panel {}\n")
    const r = checkPlan()
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /PLAN-PATHS-MISSING `src\/ui\/panel\.ts`.*도는 작업과 겹친다\(spec-old\.md\)/)
  })

  test("도는 worker 가 예상 경로 밖 파일을 맡았어도 실제로 고치지 않았으면 파일을 알리고 통과한다", () => {
    const { file, tree } = launched("담당: `src/ui/panel.ts`\n")
    livePlanSpecs = [file]
    write(join(tree, "src/net/retry.ts"), "export const retry = 2\n")
    const r = checkPlan()
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, /PLAN-PATHS-EXTRA `src\/ui\/panel\.ts`/)
    assert.match(r.stdout, /PLAN-PATHS-OK/)
  })

  test("도는 worker 의 워크트리를 읽지 못하면 예상 경로 밖 파일을 모아 묻게 한다", () => {
    const { file, tree } = launched("담당: `src/net/**`\n")
    livePlanSpecs = [file]
    rmSync(tree, { recursive: true, force: true })
    const r = checkPlan()
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /PLAN-PATHS-MISSING `src\/ui\/panel\.ts`.*변경을 읽지 못했다\(spec-old\.md\)/)
  })

  test("복사한 지시서로 검사해도 자기 워크트리의 변경은 겹침으로 세지 않는다", () => {
    const { file, tree } = launched("담당: `src/net/**`\n")
    livePlanSpecs = [file]
    write(join(tree, "src/ui/panel.ts"), "export class Panel {}\n")
    const own = write(join(tree, ".orch/worker-specs/staged/spec-old.md"), readFileSync(file, "utf8"))
    const r = checkPlan(own)
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, /PLAN-PATHS-EXTRA `src\/ui\/panel\.ts`/)
  })

  test("폴더만 겹치면 경고하고 통과한다", () => {
    const { file } = launched("담당: `src/net/**`\n")
    const r = run(["--repo", repo, "--active", file, spec("spec-new", "담당: `src/net/`\n")])
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, /겹침 경고: `src\/net\/` 와 spec-old\.md 의 `src\/net\/\*\*`/)
  })

  test("함께 넘긴 새 지시서끼리의 폴더 겹침은 경고다", () => {
    const r = lint([spec("spec-a", "담당: `src/net/**`\n"), spec("spec-b", "담당: `src/net/retry.ts`\n")])
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, /겹침 경고/)
  })

  test("같은 파일을 구체 경로로 적었으면 고치기 전이라도 막는다", () => {
    const { file } = launched("담당: `src/net/retry.ts`\n")
    const r = run(["--repo", repo, "--active", file, spec("spec-new", "담당: `src/net/retry.ts`\n")])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /겹침: `src\/net\/retry\.ts`/)
  })

  for (const [name, change] of [
    [
      "커밋한 변경",
      (tree: string) => {
        write(join(tree, "src/net/retry.ts"), "export const retry = 2\n")
        git("-C", tree, "add", "-A")
        git("-C", tree, "commit", "-q", "-m", "change")
      },
    ],
    ["커밋하지 않은 변경", (tree: string) => write(join(tree, "src/net/retry.ts"), "export const retry = 3\n")],
    ["추적하지 않는 새 파일", (tree: string) => write(join(tree, "src/net/fresh.ts"), "export const fresh = 1\n")],
  ] as const) {
    test(`먼저 띄운 worker 의 ${name}이 담당 경로에 들면 선언이 겹치지 않아도 막는다`, () => {
      const { file, tree } = launched("담당: `src/ui/**`\n")
      change(tree)
      const r = run(["--repo", repo, "--active", file, spec("spec-new", "담당: `src/net/**`\n")])
      assert.equal(r.code, 1, r.stdout)
      assert.match(r.stdout, /겹침: `src\/net\/\*\*` 와 spec-old\.md 의 worker 가 고친 `src\/net\/(retry|fresh)\.ts`/)
    })
  }

  for (const [name, body, specName] of [
    ["리뷰 줄", "리뷰 PR: #7\n담당: `src/ui/**`\n", "spec-old"],
    ["리뷰 지시서 이름", "담당: `src/ui/**`\n", "spec-review-pr-7"],
    ["검증 역할", "worker 역할: 검증\n담당: `src/ui/**`\n", "spec-old"],
    ["kind: verify", yaml("kind: verify\npr: 7\npaths: [src/ui/panel.ts]\npermissions: []"), "spec-old"],
  ] as const) {
    test(`${name} 지시서의 worker 워크트리에 든 PR 변경은 고친 파일로 보지 않는다`, () => {
      const { file, tree } = launched(body, {}, specName)
      write(join(tree, "src/net/retry.ts"), "export const retry = 9\n")
      const r = run(["--repo", repo, "--active", file, spec("spec-new", "담당: `src/net/**`\n")])
      assert.equal(r.code, 0, r.stdout)
    })
  }

  test("먼저 띄운 worker 가 쓴 변경 조각은 폴더를 맡은 지시서를 막지 않고, 같은 조각을 이름으로 맡았을 때만 막는다", () => {
    const { file, tree } = launched("담당: `src/ui/**`\n")
    for (const path of ["changes/one.patch.md", "skills/demo/changes/two.patch.md", "docs/notes/three.md"]) write(join(tree, path), "- 조각\n")
    const over = overlay("- 추가 전용 폴더: `docs/notes/`\n")
    const against = (glob: string) => run(["--repo", repo, "--overlay", over, "--active", file, spec("spec-new", `담당: \`${glob}\`\n`)])
    for (const glob of ["changes/", "changes/**", "skills/**", "docs/", "docs/notes/"]) {
      const folder = against(glob)
      assert.equal(folder.code, 0, `${glob}\n${folder.stdout}`)
    }
    for (const path of ["changes/one.patch.md", "skills/demo/changes/two.patch.md", "docs/notes/three.md"]) {
      const named = against(path)
      assert.equal(named.code, 1, `${path}\n${named.stdout}`)
      assert.ok(named.stdout.includes(`겹침: \`${path}\` 와 spec-old.md 의 worker 가 고친 \`${path}\``), named.stdout)
    }
  })

  test("이름이 변경 조각이나 추가 전용 폴더와 비슷할 뿐인 파일을 먼저 띄운 worker 가 고쳤으면 폴더를 맡은 지시서를 막는다", () => {
    const { file, tree } = launched("담당: `src/ui/**`\n")
    const over = overlay("- 추가 전용 폴더: `docs/notes/`\n")
    for (const [path, glob] of [
      ["src/exchanges/rate.ts", "src/exchanges/"],
      ["docs/notes-guide.md", "docs/"],
    ]) {
      write(join(tree, path), "고침\n")
      const r = run(["--repo", repo, "--overlay", over, "--active", file, spec("spec-new", `담당: \`${glob}\`\n`)])
      assert.equal(r.code, 1, r.stdout)
      assert.ok(r.stdout.includes(`worker 가 고친 \`${path}\``), r.stdout)
    }
  })

  test("먼저 띄운 프론트매터 work 지시서의 worker 가 선언 밖에서 고친 파일도 막는다", () => {
    const { file, tree } = launched(yaml("kind: work\nbranch: feat/old\npaths: [src/ui/panel.ts]\npermissions: [push, pr-create]"))
    write(join(tree, "src/net/retry.ts"), "export const retry = 2\n")
    const r = run(["--repo", repo, "--active", file, spec("spec-new", "담당: `src/net/**`\n")])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /겹침: .*worker 가 고친 `src\/net\/retry\.ts`/)
  })

  test("이미 띄운 지시서를 다시 띄울 때 그 worker 자신이 고친 파일로 막지 않는다", () => {
    const { file, tree } = launched(`담당: \`src/net/**\`\n${SELECTED}\n${BRANCH}\n${NO_LOOP}\n`)
    write(join(tree, "src/net/retry.ts"), "export const retry = 2\n")
    const r = run(["--repo", repo, "--active", file, file])
    assert.deepEqual([r.code, r.stdout], [0, ""])
  })

  test("띄운 worker 의 워크트리를 읽지 못해도 한쪽이 변경 조각 폴더를 맡은 겹침은 막지 않는다", () => {
    for (const [active, fresh] of [
      ["changes/one.patch.md", "changes/"],
      ["changes/one.patch.md", "changes/*"],
      ["changes/", "changes/one.patch.md"],
    ]) {
      const file = write(join(specs, "spec-gone.md"), `# 앞 일\n담당: \`${active}\`\n`)
      const r = run(["--repo", repo, "--active", file, spec("spec-new", `담당: \`${fresh}\``)])
      assert.equal(r.code, 0, r.stdout)
      assert.doesNotMatch(r.stdout, /겹침/)
    }
  })

  test("저장소의 기본 브랜치가 main 이 아니면 그 브랜치와 견줘 worker 의 변경만 센다", () => {
    mergedByOthers()
    git("-C", repo, "update-ref", "refs/remotes/origin/develop", "HEAD")
    git("-C", repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop")
    git("-C", repo, "update-ref", "refs/remotes/origin/main", "HEAD~1")
    const { file } = launched("담당: `src/ui/**`\n")
    assert.equal(run(["--repo", repo, "--active", file, spec("spec-new", "담당: `src/net/**`\n")]).code, 0)
  })

  // 첫 커밋은 release, 남의 커밋을 더한 것이 main 이다
  function mergedByOthers(): void {
    git("-C", repo, "commit", "-q", "-m", "base")
    git("-C", repo, "update-ref", "refs/remotes/origin/release", "HEAD")
    write(join(repo, "src/net/client.ts"), "export function connect() { return 1 }\n")
    git("-C", repo, "add", "-A")
    git("-C", repo, "commit", "-q", "-m", "others")
    git("-C", repo, "update-ref", "refs/remotes/origin/main", "HEAD")
  }

  test("새 지시서의 --base 가 달라도 활성 worker 는 자기 기준 브랜치로 고친 파일을 센다", () => {
    mergedByOthers()
    const { file } = launched("담당: `src/ui/**`\n")
    const r = run(["--repo", repo, "--base", "release", "--active", file, spec("spec-new", "담당: `src/net/**`\n")])
    assert.equal(r.code, 0, r.stdout)
  })

  for (const [name, body, record] of [
    ["띄운 기록의 base", "담당: `src/ui/**`\n", { base: "release" }],
    ["지시서의 pr_base", yaml("kind: work\nbranch: feat/old\npr_base: release\npaths: [src/ui/panel.ts]\npermissions: [push, pr-create]"), {}],
  ] as const) {
    test(`${name} 가 release 면 release 와 견줘 그 worker 의 변경만 센다`, () => {
      mergedByOthers()
      // release 가 main 보다 앞선 꼴로 바꾼다. main 과 견주면 release 에 든 남의 변경이 잡힌다
      git("-C", repo, "update-ref", "refs/remotes/origin/release", "HEAD")
      git("-C", repo, "update-ref", "refs/remotes/origin/main", "HEAD~1")
      const { file } = launched(body, record)
      const r = run(["--repo", repo, "--active", file, spec("spec-new", "담당: `src/net/**`\n")])
      assert.equal(r.code, 0, r.stdout)
    })
  }

  test("띄울 때의 기준 브랜치가 squash 로 머지되고 지워졌으면 적어 둔 커밋 뒤의 그 worker 변경만 센다", () => {
    mergedByOthers()
    const commit = git("-C", repo, "rev-parse", "HEAD").trim()
    const { file, tree } = launched("담당: `src/ui/**`\n", { base: "feat-gone", base_commit: commit })
    // 기준 브랜치의 커밋이 기본 브랜치에 그대로는 없는 꼴이다
    git("-C", repo, "update-ref", "refs/remotes/origin/main", "HEAD~1")
    const args = ["--repo", repo, "--active", file, spec("spec-new", "담당: `src/net/`\n")]
    const clean = run(args)
    assert.equal(clean.code, 0, clean.stdout)
    write(join(tree, "src/net/retry.ts"), "export const retry = 2\n")
    assert.match(run(args).stdout, /worker 가 고친 `src\/net\/retry\.ts`/)
  })

  test("지워진 기준 브랜치의 커밋을 적어 두지 않은 옛 기록이면 남의 변경을 그 worker 의 것으로 세지 않는다", () => {
    mergedByOthers()
    const { file } = launched("담당: `src/ui/**`\n", { base: "feat-gone" })
    git("-C", repo, "update-ref", "refs/remotes/origin/main", "HEAD~1")
    const r = run(["--repo", repo, "--active", file, spec("spec-new", "담당: `src/net/`\n")])
    assert.equal(r.code, 0, r.stdout)
  })

  test("기준 브랜치가 머지된 뒤 worker 가 기본 브랜치를 합쳤으면 그때 들어온 남의 변경은 세지 않는다", () => {
    mergedByOthers()
    // release 에서 시작한 worker 가 뒤에 main 을 합친 꼴이다. release 와 견주면 main 의 남의 변경이 잡힌다
    const { file } = launched("담당: `src/ui/**`\n", { base: "release" })
    const r = run(["--repo", repo, "--active", file, spec("spec-new", "담당: `src/net/**`\n")])
    assert.equal(r.code, 0, r.stdout)
  })

  test("worker 가 커밋했다가 원래대로 되돌린 파일은 고친 파일로 세지 않는다", () => {
    const { file, tree } = launched("담당: `src/ui/**`\n")
    const retry = join(tree, "src/net/retry.ts")
    const before = readFileSync(retry, "utf8")
    for (const text of ["export const retry = 2\n", before]) {
      write(retry, text)
      git("-C", tree, "add", "-A")
      git("-C", tree, "commit", "-q", "-m", "change")
    }
    const r = run(["--repo", repo, "--active", file, spec("spec-new", "담당: `src/net/**`\n")])
    assert.equal(r.code, 0, r.stdout)
  })

  test("띄운 뒤 다시 합친 기준 브랜치가 squash 로 머지되고 지워졌으면 남의 변경을 그 worker 의 것으로 세지 않는다", () => {
    mergedByOthers()
    const commit = git("-C", repo, "rev-parse", "HEAD~1").trim()
    // worker 는 release 의 커밋에서 갈라져 제 커밋을 한 뒤, 기준 브랜치에 더해진 남의 커밋을 합친다
    const others = git("-C", repo, "rev-parse", "HEAD").trim()
    const { file, tree } = launched("담당: `src/ui/**`\n", { base: "feat-gone", base_commit: commit })
    git("-C", tree, "reset", "-q", "--hard", commit)
    write(join(tree, "src/ui/own.ts"), "export const own = 1\n")
    git("-C", tree, "add", "-A")
    git("-C", tree, "commit", "-q", "-m", "own")
    git("-C", tree, "merge", "-q", "-m", "합친다", others)
    git("-C", repo, "update-ref", "refs/remotes/origin/main", commit)
    const r = run(["--repo", repo, "--active", file, spec("spec-new", "담당: `src/net/**`\n")])
    assert.equal(r.code, 0, r.stdout)
  })

  test("워크트리를 읽지 못하면 선언한 폴더 겹침을 막는다", () => {
    const { file, tree } = launched("담당: `src/net/**`\n")
    rmSync(tree, { recursive: true, force: true })
    const r = run(["--repo", repo, "--active", file, spec("spec-new", "담당: `src/net/`\n")])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /겹침: /)
  })
})

describe("틀린 지시서를 통과시키거나 맞는 지시서를 막지 않는다", () => {
  function yaml(name: string, over: Record<string, string>, body = "## 할 일\n- 고친다\n"): string {
    const fields = {
      version: "1",
      kind: "work",
      branch: "feat/check",
      common: `"${join(specs, "spec-common.md")}"`,
      paths: "[src/net/client.ts]",
      worker: "{agent: codex, model: gpt-6.1-sol, effort: medium, row: impl-planned, reason: 테스트}",
      board: "{none: 테스트}",
      loop: "{none: 테스트}",
      permissions: "[pr-create]",
      ...over,
    }
    const head = Object.entries(fields).map(([key, value]) => `${key}: ${value}`)
    return write(join(specs, `${name}.md`), ["---", ...head, "---", `# ${name}`, body].join("\n"))
  }

  test("코디네이터와 다른 작업이 폴더로 소유한 자리의 새 파일도 막는다", () => {
    const coordinator = lint([spec("spec-new", "담당: `docs/adr/053-new.md`")], overlay("- 코디네이터 소유: `docs/adr/`\n"))
    assert.equal(coordinator.code, 1, coordinator.stdout)
    assert.match(coordinator.stdout, /코디네이터: `docs\/adr\/053-new\.md`/)
    const owner = lint([spec("spec-new", "담당: `src/net/new.ts`")], overlay("- 소유: `src/net/` spec-net\n"))
    assert.equal(owner.code, 1, owner.stdout)
    assert.match(owner.stdout, /소유: `src\/net\/new\.ts` 는 spec-net 소유/)
  })

  test("대괄호가 든 실제 경로도 같은 파일과 상위 폴더의 겹침으로 읽는다", () => {
    write(join(repo, "app/[id]/page.tsx"), "export const page = 1\n")
    git("-C", repo, "add", "-A")
    const same = lint([spec("spec-a", "담당: `app/[id]/page.tsx`"), spec("spec-b", "담당: `app/[id]/page.tsx`")])
    assert.equal(same.code, 1, same.stdout)
    assert.match(same.stdout, /겹침: `app\/\[id\]\/page\.tsx`/)
    const folder = lint([spec("spec-a", "담당: `app/[id]/**`"), spec("spec-b", "담당: `app/[id]/page.tsx`")])
    assert.match(folder.stdout, /겹침 경고: `app\/\[id\]\/\*\*`/)
    assert.doesNotMatch(folder.stdout, /맞는 파일이 저장소에 없다/)
  })

  test("담당 glob 의 대괄호를 Python fnmatch 의 규칙으로 읽어 맞는 파일을 찾는다", () => {
    const found = lint([spec("spec-a", "담당: `src/net/[!]a]lient.ts`")])
    assert.doesNotMatch(found.stdout, /맞는 파일이 저장소에 없다/)
    const none = lint([spec("spec-a", "담당: `src/net/[!]c]lient.ts`")])
    assert.match(none.stdout, /맞는 파일이 저장소에 없다/)
  })

  test("한쪽이 저장소의 절대경로로 적은 같은 파일도 겹침으로 막는다", () => {
    const r = lint([spec("spec-a", `담당: \`${join(repo, "src/net/client.ts")}\``), spec("spec-b", "담당: `src/net/client.ts`")])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /spec-a\.md:1: 겹침: `src\/net\/client\.ts`/)
  })

  test("같은 지시서를 상대 경로와 절대경로로 함께 넘겨도 자기와 겹친다고 하지 않는다", () => {
    const file = spec("spec-a", "담당: `src/net/client.ts`")
    const r = run(["--repo", repo, relative(process.cwd(), file), "--active", file])
    assert.equal(r.code, 0, r.stdout)
    assert.doesNotMatch(r.stdout, /겹침/)
  })

  test("줄 끝이나 백틱 안의 강제 push 도 금지 문구로 막고, 부정문은 통과한다", () => {
    for (const line of ["끝나면 `git push -f` 한다", "끝나면 git push -f"]) {
      const r = lint([spec("spec-force", line)])
      assert.equal(r.code, 1, line)
      assert.match(r.stdout, /금지: `push -f`/)
    }
    assert.equal(lint([spec("spec-force", "`git push -f` 는 쓰지 않는다")]).code, 0)
  })

  test("--plan 은 프론트매터가 틀린 지시서를 대조했다고 하지 않는다", () => {
    write(join(repo, "tasks/plan1/phase-01.md"), "## 변경 파일\n| 파일 | 변경 |\n| --- | --- |\n| `src/ui/panel.ts` | 수정 |\n")
    const file = yaml("spec-broken", { paths: "[src/net/**]", brnach: "feat/x" })
    const r = run(["--repo", repo, "--plan", join(repo, "tasks/plan1"), file])
    assert.equal(r.code, 2, r.stdout)
    assert.doesNotMatch(r.stdout, /PLAN-PATHS-OK/)
    assert.match(r.stderr, /알 수 없는 키 `brnach`/)
  })

  test("한 백틱에 적은 여러 경로를 저마다 담당과 대조하고, 중괄호 묶음은 한 경로로 읽는다", () => {
    const check = (cell: string) => {
      write(join(repo, "tasks/plan1/phase-01.md"), `## 변경 파일\n| 파일 | 변경 |\n| --- | --- |\n| \`${cell}\` | 수정 |\n`)
      return run(["--repo", repo, "--plan", join(repo, "tasks/plan1"), write(join(specs, "plan-check.md"), "# 일\n담당: `src/net/**`\n")])
    }
    for (const cell of ["src/net/client.ts, src/ui/panel.ts", "src/net/client.ts -> src/ui/panel.ts", "src/net/client.ts → src/ui/panel.ts"]) {
      const r = check(cell)
      assert.equal(r.code, 1, r.stdout)
      assert.match(r.stdout, /PLAN-PATHS-MISSING `src\/ui\/panel\.ts`/)
      assert.equal(count(r.stdout, "PLAN-PATHS-MISSING"), 1, r.stdout)
    }
    for (const cell of ["src/net/client.ts, src/net/retry.ts", "src/net/{client,retry}.ts", "src/net/{a,{b,c},d}.ts"]) assert.equal(check(cell).code, 0, cell)
  })

  test("빗금 없이 적은 최상위 폴더 담당을 없는 경로라고 경고하지 않는다", () => {
    assert.doesNotMatch(lint([spec("spec-top", "담당: `src`")]).stdout, /맞는 파일이 저장소에 없다/)
    assert.match(lint([spec("spec-top", "담당: `srcs`")]).stdout, /맞는 파일이 저장소에 없다/)
  })

  test("홈 경로로 적은 공통 지시서를 상대 경로라고 경고하지 않는다", () => {
    const r = lint([yaml("spec-home", { common: '"~/specs/spec-common.md"' })])
    assert.doesNotMatch(r.stdout, /상대 경로/)
  })

  test("완료 기준 제목 뒤의 설명과 코드 블록의 예시 때문에 완료 경고를 내지 않는다", () => {
    const done = "`worker_done` 첫 줄을 `완료:` 로 쓴다\n"
    const heading = lint([yaml("spec-done", { permissions: "[]" }, `## 할 일\n- 고친다\n## 완료 기준 (이 작업)\n${done}`)])
    assert.doesNotMatch(heading.stdout, /완료 보고:/)
    const warned = (body: string) => /: 완료: /.test(lint([yaml("spec-done", { permissions: "[]" }, `## 할 일\n- 고친다\n## 완료 기준\n${done}${body}`)]).stdout)
    assert.equal(warned("- PR1 과 PR2 가 MERGED 다\n"), true)
    assert.equal(warned("```md\n- PR1 과 PR2 가 MERGED 다\n```\n"), false)
  })

  test("재개 절의 코드 블록에 든 셸 주석을 제목으로 보지 않는다", () => {
    write(
      join(
        withFake(() => orchDir(repo)),
        "from-workers/pending/other/x.md",
      ),
      "앞 세션의 기록\n",
    )
    const body = (comment: string) => `## 재개\n\`\`\`sh\n${comment}\ngit status\n\`\`\`\n앞 세션의 \`from-workers/pending/other/x.md\` 를 읽는다`
    const plain = lint([spec("spec-resume", body("true"))])
    const commented = lint([spec("spec-resume", body("# 상태를 본다"))])
    assert.equal(plain.code, 0, plain.stdout)
    assert.equal(commented.code, 0, commented.stdout)
  })

  test("재개 절은 아래 단계의 제목에서 끝나지 않고, 같은 단계나 위 단계의 제목과 문서 제목 아래의 첫 제목에서 끝난다", () => {
    write(
      join(
        withFake(() => orchDir(repo)),
        "from-workers/pending/other/x.md",
      ),
      "앞 세션의 기록\n",
    )
    const blocked = (headings: string) => {
      const r = lint([spec("spec-resume", `${headings}\n앞 세션의 \`from-workers/pending/other/x.md\` 를 읽는다`)])
      assert.equal(/인계: .*이미 있는 파일이라/.test(r.stdout), r.code === 1, r.stdout)
      return r.code === 1
    }
    for (const inside of ["## 재개\n### 앞 결과", "## 재개\n### 앞 결과\n#### 표", "## 재개\n#### 표\n### 앞 결과", "## 재개\n### 재개 기록\n### 앞 결과"]) assert.equal(blocked(inside), false, inside)
    for (const outside of ["## 재개\n## 배경", "## 재개\n### 앞 결과\n## 배경", "### 재개\n### 배경", "### 재개\n## 배경", "# 재개 기능을 고친다\n## 배경"])
      assert.equal(blocked(outside), true, outside)
  })

  test("완료 기준 절은 아래 단계의 제목에서 끝나지 않고, 같은 단계나 위 단계의 제목과 문서 제목 아래의 첫 제목에서 끝난다", () => {
    const warned = (headings: string) => /: 완료: /.test(lint([spec("spec-done", `${headings}\n- PR1 과 PR2 가 MERGED 다`)]).stdout)
    for (const inside of ["## 완료 기준\n### 확인할 것", "## 완료 기준\n### 확인할 것\n#### 표", "## 완료 기준 (이 작업)\n### 완료 기준 표\n### 확인할 것"]) assert.equal(warned(inside), true, inside)
    for (const outside of ["## 완료 기준\n## 참고", "## 완료 기준\n### 확인할 것\n## 참고", "### 완료 기준\n### 참고", "# 완료 기준 검사를 고친다\n## 참고"])
      assert.equal(warned(outside), false, outside)
  })

  test("두 지시서가 같은 폴더나 같은 glob 을 적은 것은 한 파일을 같이 고친다는 뜻이 아니라 막지 않고 경고한다", () => {
    for (const same of ["src/net", "src/net/", "src/net/*.ts", "src/fresh/", "src/exchanges/"]) {
      const r = lint([spec("spec-a", `담당: \`${same}\``), spec("spec-b", `담당: \`${same}\``)])
      assert.equal(r.code, 0, `${same}\n${r.stdout}`)
      assert.ok(r.stdout.includes(`겹침 경고: \`${same}\` 와 spec-b.md 의 \`${same}\``), r.stdout)
    }
  })

  test("글자는 달라도 저장소의 같은 파일에 맞는 두 담당은 겹침으로 경고하고, 맞는 파일이 다르면 조용하다", () => {
    for (const [a, b] of [
      ["src/*/client.ts", "src/net/c*.ts"],
      ["src/net", "*/net/client.ts"],
      ["src/net/", "*/net/client.ts"],
    ]) {
      const r = lint([spec("spec-a", `담당: \`${a}\``), spec("spec-b", `담당: \`${b}\``)])
      assert.ok(r.stdout.includes(`겹침 경고: \`${a}\` 와 spec-b.md 의 \`${b}\``), `${a} ${b}\n${r.stdout}`)
    }
    assert.doesNotMatch(lint([spec("spec-a", "담당: `src/*/client.ts`"), spec("spec-b", "담당: `src/net/r*.ts`")]).stdout, /겹침/)
  })

  test("오버레이는 spec-lint 절의 줄만 규칙으로 읽고, 주인을 적지 않은 소유 줄로는 막지 않는다", () => {
    const over = write(
      join(tmp, "overlay.md"),
      [
        "# orch 오버레이",
        "- 코디네이터 소유: `src/ui/`",
        "## spec-lint ",
        "- 금지 문구: `rm -rf`, `npm publish`",
        "- 소유: `src/net/`",
        "- 코디네이터 소유: `docs/adr/`",
        "## 배포",
        "- 코디네이터 소유: `src/net/`",
        "- 소유: `src/ui/` spec-ui",
        "",
      ].join("\n"),
    )
    const free = lint([spec("spec-new", "담당: `src/net/client.ts`, `src/ui/panel.ts`")], over)
    assert.deepEqual(free, { code: 0, stdout: "" })
    assert.match(lint([spec("spec-new", "담당: `docs/adr/002.md`")], over).stdout, /코디네이터: `docs\/adr\/002\.md`/)
    for (const phrase of ["rm -rf", "npm publish"]) {
      const r = lint([spec("spec-new", `끝나면 \`${phrase} dist\` 를 돌린다`)], over)
      assert.equal(r.code, 1, r.stdout)
      assert.ok(r.stdout.includes(`금지: \`${phrase}\` 를 요구한다`), r.stdout)
    }
  })

  test("검사 우회, 강제 push, 되돌리기, 이름으로 프로세스를 끄는 명령을 시키면 막고, 쓰지 말라는 줄은 통과한다", () => {
    for (const command of ["git commit --no-verify", "git push --force", "git reset --hard", "pkill node", "killall node"]) {
      const r = lint([spec("spec-force", `막히면 \`${command}\` 로 넘긴다`)])
      assert.equal(r.code, 1, `${command}\n${r.stdout}`)
      assert.match(r.stdout, /spec-force\.md:1: 금지: /)
    }
    for (const line of ["`git push --force` 말고 새 커밋을 더한다", "`git reset --hard` 대신 새 커밋으로 되돌린다", "`killall` 금지", "`--no-verify` 없이 커밋한다"]) {
      assert.deepEqual(lint([spec("spec-force", line)]), { code: 0, stdout: "" }, line)
    }
  })

  test("이미 있는 from-workers 파일은 자기 PR 번호나 브랜치 이름의 자리일 때만 앞 결과로 보고, 남의 자리면 막는다", () => {
    const root = withFake(() => orchDir(repo))
    for (const place of ["pr-7", "pr-77", "pending/feat-check", "pending/check", "pending/solo", "pending/other"]) write(join(root, "from-workers", place, "result.md"), "앞 결과\n")
    const blocked = (over: Record<string, string>, place: string) => {
      const r = lint([yaml("spec-again", over, `## 할 일\n- 앞 결과 \`from-workers/${place}/result.md\` 를 읽는다\n`)])
      assert.equal(/인계: .*이미 있는 파일이라/.test(r.stdout), r.code === 1, r.stdout)
      return r.code === 1
    }
    const verify = { kind: "verify", pr: "7", permissions: "[]" }
    assert.deepEqual([blocked(verify, "pr-7"), blocked(verify, "pr-77"), blocked({ ...verify, pr: "77" }, "pr-77"), blocked({}, "pr-7")], [false, true, false, true])
    assert.deepEqual([blocked({}, "pending/feat-check"), blocked({}, "pending/check"), blocked({}, "pending/other")], [false, false, true])
    assert.deepEqual([blocked({ branch: "solo" }, "pending/solo"), blocked({ branch: "solo" }, "pending/check")], [false, true])
  })

  test("worker 가 돌려줄 자리에 미리보기나 HTML 을 두라고 하면 막고, 이름에 그 말이 들었을 뿐인 문서는 통과한다", () => {
    for (const file of ["preview", "preview-list.png", "report.html", "REPORT.HTML"]) {
      const r = lint([spec("spec-once", `결과는 \`from-workers/pr-7/${file}\` 에 둔다`)])
      assert.equal(r.code, 1, `${file}\n${r.stdout}`)
      assert.match(r.stdout, /한 번 쓰는 파일이라/)
    }
    assert.match(lint([spec("spec-once", "결과는 from-workers/pr-7/report.html. 다른 파일은 없다")]).stdout, /한 번 쓰는 파일이라/, "문장 끝의 마침표는 파일 이름이 아니다")
    for (const file of ["preview/list.md", "report.html.md", "reply.md"]) assert.doesNotMatch(lint([spec("spec-once", `결과는 \`from-workers/pr-7/${file}\` 에 둔다`)]).stdout, /인계:/, file)
  })

  test("orch 루트 아래 다른 폴더의 from-workers 와, 받는 폴더 앞에 다른 폴더가 낀 자리는 아무도 읽지 않아 막는다", () => {
    for (const path of ["$(orch paths root)/old/from-workers/pr-7/x.md", '"$(orch paths root)"/old/from-workers/pr-7/x.md', "from-workers/old/pr-7/x.md", "from-workers/old/pending/a/x.md"]) {
      const r = lint([spec("spec-nested", `결과는 \`${path}\` 에 둔다`)])
      assert.equal(r.code, 1, `${path}\n${r.stdout}`)
      assert.match(r.stdout, /인계: /)
    }
  })

  test("옛 handoff 자리는 어떻게 적어도 막고, 저장소가 추적하는 handoff 폴더와 이름이 비슷한 폴더는 막지 않는다", () => {
    write(join(repo, "handoff/guide/a.md"), "# 안내\n")
    git("-C", repo, "add", "-A")
    const moved = join(repo, "control files")
    for (const [path, env] of [
      ["./handoff/pr-3/x.md", {}],
      ['"$(orch paths root)"/handoff/pr-3/x.md', {}],
      [`${moved}/handoff/pr-3/x.md`, { ORCH_DIR: moved }],
    ] as const) {
      const r = lint([spec("spec-old", `본문은 \`${path}\` 에 둔다`)], undefined, env)
      assert.equal(r.code, 1, `${path}\n${r.stdout}`)
      assert.match(r.stdout, /인계: `handoff\/pr-3\/x\.md` 는 옛 자리라/)
    }
    for (const path of ["handoff/guide/a.md", "handoff/guide/", "./handoff/guide", `${repo}/handoff/guide/a.md`, "docs/pre-handoff/x.md", "docs/pre-from-workers/x.md"]) {
      assert.doesNotMatch(lint([spec("spec-tracked", `\`${path}\` 를 읽는다`)]).stdout, /인계:/, path)
    }
  })

  test("따옴표나 공백이 낀 orch paths root 로 적은 첨부와 남의 보드 항목 자료를 막고, 자기 항목의 자료는 통과한다", () => {
    const quoted = ['"$(orch paths root)"', "$( orch paths root )", "'$(orch paths root)'"]
    for (const root of quoted) {
      const r = lint([spec("spec-attach", `입력은 \`${root}/specs/attach/table.md\` 다`)])
      assert.equal(r.code, 1, `${root}\n${r.stdout}`)
      assert.match(r.stdout, /첨부: .*worker 사본 복사기가 풀지 못한다/)
    }
    const data = (path: string) => lint([spec("spec-data", `보드 항목 id: \`item-a\`\n자료는 \`${path}\` 에 둔다`)])
    for (const root of ["$(orch paths root)", ...quoted, "'$( orch paths root )'"]) {
      const r = data(`${root}/data/item-b/base.json`)
      assert.equal(r.code, 1, `${root}\n${r.stdout}`)
      assert.match(r.stdout, /자료: `data\/item-b` 는 `data\/item-a\/` 로 둔다/)
      assert.equal(data(`${root}/data/item-a/base.json`).code, 0, root)
    }
  })

  test("프론트매터의 loop.spec 도 읽을 수 없거나 사용자가 확인하지 않은 스펙이면 그 줄에서 막고, 홈 경로의 확인된 스펙은 통과한다", () => {
    const loop = (target: string) => lint([yaml("spec-loop", { loop: `{spec: "${target}", stages: implementation 1/1}`, permissions: "[push, pr-create, review-comment]" })], undefined, { HOME: tmp })
    write(join(tmp, "draft.md"), "# 기능\n\n## 목표\n고친다\n")
    write(join(tmp, "ready.md"), "# 기능\n확인: 2026-11-02\n\n## 목표\n고친다\n")
    for (const target of [join(tmp, "gone.md"), "~/gone.md", join(tmp, "draft.md"), "~/draft.md"]) {
      const r = loop(target)
      assert.equal(r.code, 1, `${target}\n${r.stdout}`)
      assert.match(r.stdout, /^spec-loop\.md:9: 루프: /m)
    }
    for (const target of [join(tmp, "ready.md"), "~/ready.md"]) assert.deepEqual(loop(target), { code: 0, stdout: "" }, target)
  })

  test("PR 없이 끝나는 계획 단계는 PR 을 열지 않는 지시서로만 받고, PR 을 열면 고칠 자리를 알리며 막는다", () => {
    write(join(tmp, "ready.md"), "# 기능\n확인: 2026-11-02\n\n## 목표\n고친다\n")
    const stages = (text: string) => text.split("\n").filter((line) => line.includes(": 단계: "))
    const plan = (permissions: string) => stages(lint([yaml("spec-plan", { loop: `{spec: "${join(tmp, "ready.md")}", stages: plan}`, permissions })]).stdout)
    assert.deepEqual(plan("[]"), [])
    assert.match(plan("[push, pr-create]")[0] ?? "", /^spec-plan\.md:9: 단계: plan 단계는 PR 없이 끝나는데 .*`permissions` 에서 `pr-create` 를 빼고/)
    const legacy = (head: string) => stages(lint([write(join(specs, "spec-plan.md"), `# 계획\n${SELECTED}\n${BRANCH}\n${head}\n## 할 일\n루프를 쓴다(스펙: ${join(tmp, "ready.md")})\n`)]).stdout)
    assert.deepEqual(legacy("허락: PR 은 열지 않는다.\n기능 단계: plan"), [])
    assert.match(legacy("허락: push 와 PR 생성(base main)은 사용자가 허락했다.\n기능 단계: plan")[0] ?? "", /^spec-plan\.md:5: 단계: .*허락 줄에 `PR 은 열지 않는다` 를 적고/)
    for (const head of ["리뷰 PR: #7", "중간 과정: PR #7"]) assert.deepEqual(legacy(head), [], `${head} 지시서는 기능 단계를 적지 않는다`)
  })

  test("홈 경로나 절대경로로 적은 담당도 저장소의 같은 파일과 대조하고, 폴더로 적은 것은 한 파일로 보지 않는다", () => {
    const against = (a: string, b: string) => lint([spec("spec-a", `담당: \`${a}\``), spec("spec-b", `담당: \`${b}\``)], undefined, { HOME: tmp })
    const home = against("~/repo/src/net/client.ts", "src/net/client.ts")
    assert.equal(home.code, 1, home.stdout)
    assert.match(home.stdout, /spec-a\.md:1: 겹침: `src\/net\/client\.ts`/)
    assert.match(against(repo, "src/net/client.ts").stdout, /겹침 경고: `\*\*` 와 spec-b\.md 의 `src\/net\/client\.ts`/)
    const folder = against(`${repo}/src/fresh/`, `${repo}/src/fresh/`)
    assert.equal(folder.code, 0, folder.stdout)
    assert.match(folder.stdout, /겹침 경고: `src\/fresh\/`/)
  })

  test("이미 띄운 지시서의 깨진 프론트매터, 빠진 브랜치 줄, 본문의 금지 문구와 인계 자리는 새 지시서를 막지 않는다", () => {
    const broken = yaml("spec-broken", { brnach: "feat/x" })
    const output = yaml("spec-output", { paths: "[docs/ui.md]" }, "## 할 일\n- PR 본문을 `pr-body-manual.md`에 쓴다.\n")
    const old = write(join(specs, "spec-old.md"), "# 앞 일\n막히면 `git push --force` 로 넘긴다\n결과는 `from-workers/result.md` 에 둔다\n")
    const r = run(["--repo", repo, "--active", broken, "--active", output, "--active", old, spec("spec-new", "담당: `src/ui/panel.ts`")])
    assert.equal(r.code, 0, r.stdout)
    for (const line of [/^spec-broken\.md:\d+: 프론트매터: /m, /^spec-output\.md:\d+: 작업 경로: /m, /^spec-old\.md:2: 금지: /m, /^spec-old\.md:3: 인계: /m]) assert.match(r.stdout, line)
    for (const file of [broken, output]) assert.equal(lint([file]).code, 1, "새로 띄우는 지시서면 막는다")
    assert.equal(lint([spec("spec-shape", "결과는 `from-workers/result.md` 에 둔다")]).code, 1, "새로 띄우는 지시서면 막는다")
    const relaunch = write(join(specs, "spec-again.md"), `# 앞 일\n${SELECTED}\n${NO_LOOP}\n`)
    assert.equal(run(["--repo", repo, "--active", relaunch, relaunch]).code, 0, "옛 지시서를 다시 띄울 때 브랜치 줄을 새로 요구하지 않는다")
    assert.equal(lint([relaunch]).code, 1)
  })

  test("이미 띄운 지시서의 보드 줄과 소유 경로 위반은 경고로 내고, 새 지시서의 같은 위반과 두 지시서의 겹침은 막는다", () => {
    const over = overlay("- 코디네이터 소유: `docs/adr/`\n- 소유: `src/net/` spec-net\n")
    const fresh = spec("spec-new", "담당: `src/ui/panel.ts`")
    for (const [kind, head] of [
      ["보드", "보드 항목: 새로\n보드 항목 id: item-a"],
      ["보드 자동 단계", "자동 진행 단계: 2"],
      ["코디네이터", "담당: `docs/adr/002.md`"],
      ["소유", "담당: `src/net/client.ts`"],
    ]) {
      const old = spec("spec-old", head)
      const found = (args: string[]) =>
        withEnv(undefined, () => withFake(() => lintSpecs({ repo, overlay: over, recommend: fixedRecommend(null), specs: args, active: [old] }))).filter(
          (one) => one.kind === kind && one.file === "spec-old.md",
        )
      const r = run(["--repo", repo, "--overlay", over, "--active", old, fresh])
      assert.equal(r.code, 0, `${kind}\n${r.stdout}`)
      assert.deepEqual(
        found([fresh]).map((one) => one.blocking),
        [false],
        kind,
      )
      assert.deepEqual(
        found([old]).map((one) => one.blocking),
        [true],
        `${kind}: 띄운 지시서를 다시 검사하면 막는다`,
      )
      assert.equal(lint([old], over).code, 1, kind)
    }
    const same = run(["--repo", repo, "--overlay", over, "--active", spec("spec-old", "담당: `src/ui/panel.ts`"), fresh])
    assert.equal(same.code, 1, same.stdout)
    assert.match(same.stdout, /: 겹침: `src\/ui\/panel\.ts`/)
  })

  test("리뷰와 중간 과정 지시서는 브랜치 줄이 없어도 막지 않는다", () => {
    for (const head of ["리뷰 PR: #7", "중간 과정: PR #7"]) {
      const r = lint([write(join(specs, "spec-review.md"), `# 리뷰\n${head}\n${SELECTED}\n`)])
      assert.equal(r.code, 0, r.stdout)
    }
  })

  test("코디네이터나 다른 지시서가 소유한 자리와 겹치지 않으면 통과하고, 주인 이름은 spec- 없이도 맞춘다", () => {
    const over = overlay("- **코디네이터 소유**: `docs/adr/`\n* **소유:** `src/net/` net\n")
    assert.deepEqual(lint([spec("spec-ui", "담당: `src/ui/panel.ts`")], over), { code: 0, stdout: "" })
    assert.deepEqual(lint([spec("spec-net", "담당: `src/net/client.ts`")], over), { code: 0, stdout: "" })
    assert.equal(lint([spec("spec-ui", "담당: `src/net/client.ts`")], over).code, 1)
  })

  test("--overlay 를 주지 않아도 저장소의 orch 폴더에 있는 오버레이 규칙으로 막는다", () => {
    write(join(repo, ".orch/overlay.md"), "# orch 오버레이\n\n## spec-lint\n\n- 코디네이터 소유: `docs/adr/`\n")
    const r = lint([spec("spec-new", "담당: `docs/adr/002.md`")])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /코디네이터: /)
  })

  test("--base 에 origin/ 을 붙여도 그 브랜치의 확인된 스펙을 읽는다", () => {
    write(join(repo, "docs/ready.md"), "# 기능\n확인: 2026-11-02\n\n## 목표\n고친다\n")
    commitAsOrigin()
    const file = yaml("spec-base", { loop: "{spec: docs/ready.md, stages: implementation 1/1}", permissions: "[push, pr-create, review-comment]" })
    assert.deepEqual(run(["--repo", repo, "--base", "origin/main", file]), { code: 0, stdout: "", stderr: "spec-lint: 막을 발견 0건, 경로 경고 0건\n" })
  })

  test("완료 기준에 PR 이 여럿이라는 다른 말투도 경고하고, PR 하나만 적으면 조용하다", () => {
    const warned = (done: string) => /: 완료: /.test(lint([spec("spec-done", `## 완료 기준\n- ${done}`)]).stdout)
    for (const done of [
      "PR 3개가 MERGED 다",
      "PR 12건이 MERGED 다",
      "PR 세 개가 MERGED 다",
      "PR 네 개가 MERGED 다",
      "PR 여러 건이 MERGED 다",
      "PR #1 ~ PR #3 이 MERGED 다",
      "PR1-3 이 MERGED 다",
      "pr 2개가 MERGED 다",
      "PR #4 와 PR 5 가 MERGED 다",
    ])
      assert.equal(warned(done), true, done)
    for (const done of ["PR 1개가 MERGED 다", "PR #4 가 MERGED 고 PR #4 의 CI 가 통과했다"]) assert.equal(warned(done), false, done)
  })

  test("검증 지시서의 완료 기준이 앞 PR 의 머지를 말해도 PR 을 여는 허락을 요구하지 않는다", () => {
    const verify = yaml("spec-verify", { kind: "verify", pr: "7", permissions: "[]" }, "## 할 일\n- 확인한다\n## 완료 기준\n- PR 이 머지됐다\n")
    assert.doesNotMatch(lint([verify]).stdout, /허락:/)
  })

  test("담당 줄의 새 소스 경로, 명령 표에 없는 새 명령, 프론트매터 지시서가 읽는 공용 자료로는 막지 않는다", () => {
    assert.equal(lint([spec("spec-source", "담당: `handoff/new.ts`")]).code, 0)
    const command = lint([spec("spec-command", "`orch spec frobnicate` 를 더한다")])
    assert.equal(command.code, 0, command.stdout)
    assert.match(command.stdout, /spec-command\.md:1: 새 명령: /)
    const data = lint([yaml("spec-data", { board: "{id: item-a}" }, "## 할 일\n- `.orch/data/tools/run.ts` 를 돌린다\n")])
    assert.equal(data.code, 0, data.stdout)
  })

  test("git 저장소가 아닌 폴더나 지시서를 둘 준 --plan 은 통과로 보지 않고 사용법 오류로 끝낸다", () => {
    const file = spec("spec-a", "담당: `src/net/client.ts`")
    const outside = run(["--repo", join(tmp, "none"), "--overlay", overlay(""), file])
    assert.equal(outside.code, 2, outside.stdout)
    assert.match(outside.stderr, /git 저장소가 아니다/)
    write(join(repo, "tasks/plan1/phase-01.md"), "## 변경 파일\n| 파일 | 변경 |\n| --- | --- |\n| `src/net/client.ts` | 수정 |\n")
    const plan = (...files: string[]) => run(["--repo", repo, "--plan", join(repo, "tasks/plan1"), ...files]).code
    assert.deepEqual([plan(file), plan(file, spec("spec-b", "담당: `src/ui/`")), plan(join(specs, "gone.md"))], [0, 2, 2])
  })
})
