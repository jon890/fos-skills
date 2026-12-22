// 공통 지시서(templates/spec-common.md)의 규칙 항목과, 그 규칙이 가리키는 orch 명령의 도움말과 사용법 오류를 본다.
// 프로세스를 띄우지 않는다. 진입점(bin/orch.ts)의 main 을 함수로 부르고, 진입점이 고른 스크립트의 main 도 이 프로세스에서 부른다(entry-start.ts 의 startScript).
// 저장소는 `.git` 폴더 하나이고 저장소 위치를 묻는 git 은 repo-git.ts 의 가짜가 답한다. 설정 참고 파일 생성기도 이 프로세스에서 부른다(reference-inproc.ts).

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"
import { main as orch } from "../../../bin/orch.ts"
import { startScript } from "../../../tests/helpers/entry-start.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { withInprocReference } from "../../../tests/helpers/reference-inproc.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import type { RunOptions, RunResult, Runner } from "../proc.ts"
import { ruleBodies } from "./common-rules.ts"

const template = readFileSync(new URL("../../../templates/spec-common.md", import.meta.url), "utf8")
const scripts = fileURLToPath(new URL("../..", import.meta.url))

// 명령은 주 checkout 의 설정과 orch 폴더를 읽는다. 테스트 실행 위치의 설정이 바뀌어도 결과가 같도록 임시 저장소와 임시 폴더로 돌린다.
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "orch-template-path-")))
const repo = join(sandbox, "repo")
const orchRoot = join(sandbox, "orch")
mkdirSync(join(repo, ".git"), { recursive: true })
mkdirSync(orchRoot)
after(() => rmSync(sandbox, { recursive: true, force: true }))

// 참고 파일 생성기가 묻는 ls-files 는 추적하지 않는다(1)로 답한다. 아무것도 커밋하지 않은 저장소와 같다
const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
  if (argv[0] === "git" && argv.includes("ls-files")) return { code: 1, stdout: "", stderr: "", timedOut: false }
  return repoGit(refuse)(argv, opts)
}
// 진입점으로 orch 명령을 부른다. env 는 지금 환경 위에 덮는다
async function orchCommand(args: string[], cwd: string, env: Record<string, string | undefined>) {
  const done = await withInprocReference(() =>
    inProcess(() => orch(args, startScript), {
      cwd,
      env: { ORCH_SCRIPTS_DIR: scripts, ORCH_ENTRY_HOP: undefined, ORCH_CONTEXT: undefined, ORCH_OUTPUT: undefined, ORCA_TERMINAL_HANDLE: undefined, ...env },
      runner,
    }),
  )
  assert.deepEqual(done.spawned, [], "자식 프로세스를 띄우지 않는다")
  return { status: done.code, stdout: done.stdout, stderr: done.stderr }
}

test("공통 지시서의 표지 항목은 규칙 한 줄과 하위 bullet 이고 실행기 설치와 인자 설명은 넣지 않는다", () => {
  assert.doesNotMatch(template, /ORCH_SCRIPTS|\$SKILL_DIR|bin\/orch\.ts|installed_plugins|command -v orch/)
  for (const [name, item] of ruleBodies(template)) {
    const [head, ...rest] = item.body.split("\n")
    assert.ok(head.includes(`orch-rule: ${name}`), name)
    for (const line of rest) assert.match(line, /^ {2,3}- \S/, `${name}: ${line}`)
  }
})

for (const [name, command, helpText] of [
  ["worker-ask", "worker ask", /0 ASKED 나 3 이면 턴을 끝내고[\s\S]*3 SENT-RUN, 5 출력된 메시지를 읽고/],
  ["migration", "queue reserve", /renewed.*기존 파일/],
  ["wait-in-turn", "queue gate", /GATE-FAIL.*다시 검사/],
  ["feedback-add", "feedback add", /--structural/],
  ["study-candidates", "study add", /--memo.*실제 선택/],
  ["knowledge-candidates", "knowledge add", /--source.*담당자 확인/],
] as const) {
  test(`${command} 의 도움말과 사용법 오류에 실행 안내가 나온다`, async () => {
    assert.ok(ruleBodies(template).get(name)?.body.includes(`orch ${command}`))
    const run = (arg: string) => orchCommand([...command.split(" "), arg], repo, { ORCH_DIR: orchRoot })
    const help = await run("--help")
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, helpText)
    const error = await run("--invalid-option")
    assert.equal(error.status, 2, error.stderr)
    assert.match(error.stderr, helpText)
  })
}

test("작업 위치의 저장소 설정이 깨져 있어도 ORCH_DIR 을 준 명령은 그 설정을 읽지 않는다", async () => {
  // 작업 저장소의 .orch/config.json 에 모르는 절을 넣으면 설정을 읽는 명령이 설정 오류로 멈춘다
  const broken = join(sandbox, "broken")
  mkdirSync(join(broken, ".orch"), { recursive: true })
  mkdirSync(join(broken, ".git"))
  writeFileSync(join(broken, ".orch", "config.json"), '{"모르는절": {}}')
  const read = (env: Record<string, string>) => orchCommand(["config", "get", "queue.integration_tests"], broken, env)
  // ORCH_DIR 이 없으면 깨진 저장소 설정을 읽어 오류가 난다(이 테스트가 잡으려는 상황)
  assert.match((await read({ ORCH_DIR: "" })).stderr, /모르는 절이다/)
  // ORCH_DIR 을 주면 임시 폴더의 설정(없음)을 읽으므로 그 오류가 나지 않는다
  assert.doesNotMatch((await read({ ORCH_DIR: orchRoot })).stderr, /모르는 절이다/)
})

test("자동 리뷰 workflow 를 바꾼 경우 독립 리뷰를 요청한다", () => {
  const policy = ruleBodies(template).get("review-workflow")?.body ?? ""
  const replying = readFileSync(new URL("../../../references/replying.md", import.meta.url), "utf8")
  for (const text of [policy, replying]) {
    assert.match(text, /workflow/)
    assert.match(text, /review-fix/)
  }
})
