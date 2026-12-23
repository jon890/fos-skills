// `--help` 가 어느 명령에서나 0 으로 끝나는지 진입점 main 을 함수로 불러 본다. 스크립트 자식은 띄우지 않고 받은 인자만 기록한다.
import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { main } from "../../bin/orch.ts"
import { inProcess } from "../helpers/in-process.ts"
import { helpRequest } from "../../scripts/lib/commands.ts"
import { GROUP_GUIDE, HELP, renderHelp } from "../../scripts/lib/help/index.ts"
import { NAMES } from "../../scripts/lib/paths.ts"

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "../../scripts")

async function help(argv: string[]) {
  const started: string[][] = []
  const r = await inProcess(
    () =>
      main(argv, async (_file, args) => {
        started.push(args)
        return 0
      }),
    { env: { ORCH_SCRIPTS_DIR: SCRIPTS } },
  )
  return { ...r, started }
}

describe("명령 도움말 진입", () => {
  test("cleanup 의 --help 와 -h 는 스크립트를 띄우지 않고 표준 출력에 도움말을 낸다", async () => {
    for (const argv of [
      ["cleanup", "sweep", "--help"],
      ["cleanup", "worktree", "-h"],
      ["cleanup", "handoff", "--help"],
    ]) {
      const r = await help(argv)
      assert.equal(r.code, 0, r.stderr)
      assert.ok(r.stdout.includes(`사용법: orch ${argv[0]} ${argv[1]}`), r.stdout)
      assert.deepEqual(r.started, [])
    }
  })

  test("--full 이 --help 앞에 와도 도움말을 낸다", async () => {
    const r = await help(["cleanup", "sweep", "--full", "--help"])
    assert.equal(r.code, 0, r.stderr)
    assert.ok(r.stdout.includes("사용법: orch cleanup sweep"), r.stdout)
    assert.deepEqual(r.started, [])
  })

  test("위치 인자가 필수인 명령도 -h 로 도움말을 낸다", async () => {
    const r = await help(["worker", "screen", "-h"])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /사용법: orch worker screen <터미널>/)
    assert.deepEqual(r.started, [])
  })

  test("spec 묶음의 --help 는 동작 목록 뒤에 지시서 쓰기 안내를 붙이고 다른 묶음에는 붙이지 않는다", async () => {
    const r = await help(["spec", "--help"])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /orch spec lint[\s\S]*\n지시서 쓰기\n[\s\S]*templates\/spec-work\.md/)
    assert.deepEqual(r.started, [])
    assert.doesNotMatch((await help(["queue", "--help"])).stdout, /지시서 쓰기\n/)
  })

  test("board approval 묶음의 --help 는 승인받고 실행하는 순서를 붙이고 board 묶음에는 붙이지 않는다", async () => {
    const r = await help(["board", "approval", "--help"])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /orch board approval add[\s\S]*\n승인받고 실행하기\n[\s\S]*APPROVAL-OK/)
    assert.deepEqual(r.started, [])
    assert.doesNotMatch((await help(["board", "--help"])).stdout, /승인받고 실행하기\n/)
  })

  test("저장소 설정 묶음의 --help 는 안내를 붙이고 동작 없는 명령도 자기 도움말 뒤에 붙인다", async () => {
    assert.match((await help(["config", "--help"])).stdout, /orch config unset[\s\S]*\n저장소마다 다른 것을 두는 자리/)
    assert.match((await help(["fragments", "--help"])).stdout, /orch fragments sync[\s\S]*\n표지 붙이기\n/)
    assert.match((await help(["init", "--help"])).stdout, /사용법: orch init[\s\S]*종료 코드: [\s\S]*\n확인 파일\n/)
    assert.match((await help(["paths", "--help"])).stdout, /사용법: orch paths[\s\S]*종료 코드: [\s\S]*\n폴더마다 담는 것과 지우는 때/)
  })

  test("loop 묶음의 --help 는 Run 고르는 법을, orch --help 는 용어를 붙인다", async () => {
    assert.match((await help(["loop", "--help"])).stdout, /orch loop start[\s\S]*\nRun 고르기\n[\s\S]*run-create/)
    assert.match((await help(["--help"])).stdout, /orch slot docker[\s\S]*\n용어\n  코디네이터: /)
  })

  test("config 동작의 --help 는 스크립트를 띄우지 않고 도움말을 내고 0 으로 끝난다", async () => {
    const r = await help(["config", "show", "--help"])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /사용법: orch config show/)
    assert.deepEqual(r.started, [])
  })

  test("은퇴한 명령의 --help 는 지금처럼 대신 쓸 것을 안내하고 2 로 끝난다", async () => {
    const r = await help(["queue", "ready", "--help"])
    assert.equal(r.code, 2)
    assert.match(r.stderr, /Ready/)
  })

  test("옮긴 모든 명령의 --help 는 스크립트를 띄우지 않고 자기 도움말을 내고 0 으로 끝난다", async () => {
    for (const [name, doc] of Object.entries(HELP)) {
      const r = await help([...name.split(" "), "--help"])
      assert.equal(r.code, 0, `${name}: ${r.stderr}`)
      // init 과 paths 는 동작이 없어 묶음 안내가 자기 도움말 뒤에 붙는다
      const guide = GROUP_GUIDE[name] ? `\n${GROUP_GUIDE[name]}` : ""
      assert.equal(r.stdout, `${renderHelp(doc)}\n${guide}`, name)
      assert.deepEqual(r.started, [], name)
    }
  })

  test("paths 도움말은 받는 이름을 빠짐없이 적는다", () => {
    const text = renderHelp(HELP.paths)
    for (const name of Object.keys(NAMES)) assert.ok(text.includes(name), `${name} 이 도움말에 없다`)
  })

  test("slot 의 `--` 뒤 --help 는 감싼 명령의 것이라 orch 도움말 요청으로 보지 않는다", () => {
    for (const verb of ["heavy", "mem", "docker"]) assert.equal(helpRequest(["slot", verb, "--", "npm", "--help"]), null, verb)
    assert.equal(helpRequest(["slot", "heavy", "--help"])?.command.verb, "heavy")
  })
})
