// Codex 로 직접 worker 를 깨우는 호출(block-codex-wake.ts)도 같은 장면으로 본다.
// 상한에 이른 컴퓨터의 worker 가 셸에서 Codex 에게 일을 맡기는 명령만 막고, 메인과 사용자의 터미널과 모델을 부르지 않는 codex 명령은 통과시키는지 본다.
// 가짜 orca 는 이 프로세스에서 평가하고 사용량은 파일로 놓는다. 프로세스를 띄우지 않고 계정도 조회하지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { evalNodeBin } from "../../../modules/testkit/inproc-bin.ts"
import type { RunOptions, Runner } from "../scripts/lib/proc.ts"
import { codexWeekly } from "../tests/fixtures/codex-cap.ts"
import { fakeBin, type FakeBin } from "../tests/fixtures/fake-bin.ts"
import { inProcess } from "../tests/helpers/in-process.ts"
import { repoRunner } from "../tests/helpers/repo-git.ts"
import { main } from "./block-codex-exec.ts"
import { main as wake } from "./block-codex-wake.ts"

const WORKER = "term_worker"
let root: string
let repo: string
let orca: FakeBin
let broken: FakeBin

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codex-exec-")))
  repo = join(root, "repo")
  mkdirSync(join(repo, ".git"), { recursive: true })
  const workers = [{ agentTerminalHandle: WORKER, dispatchId: "ctx_test", runId: "run" }]
  const shown = (dispatch: string, agent: string) => ({
    args: ["worker-show", dispatch],
    stdout: JSON.stringify({ ok: true, result: { dispatch: { id: dispatch }, worker: { startOptions: { launch: { effective: { agent } } } } } }),
  })
  const messages = [
    { id: "msg_codex", from_handle: "dispatch:ctx_codex" },
    { id: "msg_claude", from_handle: "dispatch:ctx_claude" },
  ]
  orca = fakeBin(root, "fake-orca", [
    shown("ctx_codex", "codex"),
    shown("ctx_claude", "claude"),
    { args: ["inbox"], stdout: JSON.stringify({ ok: true, result: { messages } }) },
    { args: ["worker-list"], stdout: JSON.stringify({ ok: true, result: { workers, page: {}, scope: { source: "all" } } }) },
  ])
  broken = fakeBin(root, "broken-orca", [{ args: ["worker-list"], stdout: "", code: 1 }])
})
after(() => rmSync(root, { recursive: true, force: true }))

type Scene = { hook?: typeof main; handle?: string | undefined; bin?: FakeBin; weekly?: Parameters<typeof codexWeekly>[1] }

async function reasonOf(command: string, scene: Scene = {}): Promise<string> {
  const bin = scene.bin ?? orca
  const machine = { ORCH_MACHINE_DIR: join(root, "machine"), ORCH_MACHINE_CONFIG: join(root, "machine.json") }
  codexWeekly(machine, scene.weekly)
  const runner = (argv: string[], opts: RunOptions, refuse: Runner) => (argv[0] === bin.path ? evalNodeBin(argv, { cwd: opts.cwd, env: opts.env, input: opts.input }) : repoRunner(argv, opts, refuse))
  const input = JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: repo })
  const { code, stdout, spawned } = await inProcess(() => (scene.hook ?? main)(() => input), {
    cwd: repo,
    env: { HOME: root, ORCH_DIR: undefined, ORCA: bin.path, ORCA_TERMINAL_HANDLE: "handle" in scene ? scene.handle : WORKER, ...machine },
    runner,
  })
  assert.equal(code, 0)
  assert.deepEqual(spawned, [], "가짜가 모르는 명령")
  if (stdout === "") return ""
  const { permissionDecision, permissionDecisionReason } = JSON.parse(stdout).hookSpecificOutput
  assert.equal(permissionDecision, "deny")
  return permissionDecisionReason
}

describe("상한에 이른 컴퓨터의 worker 가 부르는 codex", () => {
  for (const command of [
    "codex exec 'diff 를 리뷰해라'",
    "codex e hi",
    "codex review --base main",
    "codex -m gpt-6.2-sol exec hi",
    "codex '이 변경을 봐 줘'",
    "git diff | codex exec -",
    "timeout 600 codex exec hi",
    "FOO=1 /opt/bin/codex exec hi",
    "bash -c 'codex exec hi'",
  ])
    test(`${command} 를 막고 다른 제공자를 안내한다`, async () => {
      assert.match(await reasonOf(command), /설정 상한 70% 에 이르렀다.*다른 제공자/)
    })

  for (const command of ["codex login status", "codex --version", "codex exec --help", "codex mcp list", "echo codex exec hi", "rg 'codex exec' docs", "cat <<'EOF'\ncodex exec hi\nEOF"])
    test(`모델을 부르지 않는 ${JSON.stringify(command)} 는 통과시킨다`, async () => {
      assert.equal(await reasonOf(command), "")
    })
})

describe("codex exec 를 막지 않는 때", () => {
  for (const [name, scene] of [
    ["사용자나 메인의 터미널", { handle: "term_user" }],
    ["Orca 밖의 셸", { handle: undefined }],
    ["worker 인지 확인하지 못할 때", { bin: "broken" }],
    ["상한을 정하지 않은 컴퓨터", { weekly: { cap: null } }],
    ["사용량이 상한보다 낮을 때", { weekly: { used: 69 } }],
    ["사용량을 읽지 못했을 때", { weekly: { state: { reading: null, error: "읽지 못했다" } } }],
  ] as [string, Omit<Scene, "bin"> & { bin?: string }][])
    test(`${name}에는 통과시킨다`, async () => {
      assert.equal(await reasonOf("codex exec hi", { ...scene, bin: scene.bin ? broken : orca }), "")
    })
})

describe("Orca 로 직접 Codex worker 를 깨우는 호출", () => {
  // 메인의 터미널에서 부른다
  const woke = (command: string, scene: Scene = {}) => reasonOf(command, { handle: "term_main", hook: wake, ...scene })

  for (const command of [
    "orca orchestration send --to dispatch:ctx_codex --body '고쳐 줘'",
    "orca orchestration send --body x --to=dispatch:ctx_codex",
    "$ORCA orchestration reply --id msg_codex --body '그렇게 한다'",
    "bash -c 'orca orchestration reply --id msg_codex --body x'",
  ])
    test(`${command} 를 막고 orch worker send 를 안내한다`, async () => {
      assert.match(await woke(command), /ctx_codex 는 Codex worker 이고 .*설정 상한 70% 에 이르렀다.*orch worker send --dispatch ctx_codex/)
    })

  for (const command of [
    "orca orchestration send --to dispatch:ctx_claude --body x",
    "orca orchestration reply --id msg_claude --body x",
    "orca orchestration reply --id msg_unknown --body x",
    "orca orchestration send --to run:run_1 --type worker_done --body x",
    "echo orca orchestration send --to dispatch:ctx_codex",
  ])
    test(`Codex worker 를 깨우지 않는 ${command} 는 통과시킨다`, async () => {
      assert.equal(await woke(command), "")
    })

  test("상한 아래이거나 상한을 정하지 않았거나 Orca 를 읽지 못하면 통과시킨다", async () => {
    const command = "orca orchestration send --to dispatch:ctx_codex --body x"
    for (const scene of [{ weekly: { used: 69 } }, { weekly: { cap: null } }, { bin: broken }]) assert.equal(await woke(command, scene), "")
  })
})
