// 사용자 승인 기록이 없는 명령을 막는 규칙(block-unapproved.ts)의 판정, 안내하는 카드 명령을 본다.
// 저장소는 임시 폴더에 `.git` 과 설정 파일만 만들어 흉내 내고, Orca 는 worker 목록만 답하는 메모리 가짜다. 승인 카드는 board-approval.ts 의 main 으로 실제로 올리고 닫는다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, beforeEach, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { main as approval } from "../scripts/board/board-approval.ts"
import { RUN_GRANT_MS } from "../scripts/core/approvals.ts"
import type { Approval, ApprovalFile } from "../scripts/core/approvals.schema.ts"
import { shSplit } from "../scripts/lib/py.ts"
import type { RunOptions, RunResult, Runner } from "../scripts/lib/proc.ts"
import { SAMPLES } from "../tests/fixtures/config-samples.ts"
import { freshReference } from "../tests/helpers/entry-start.ts"
import { inProcess } from "../tests/helpers/in-process.ts"
import { linkedWorktree, repoGit } from "../tests/helpers/repo-git.ts"
import { main } from "./block-unapproved.ts"
import { matchingRules } from "./lib/bash-rules.ts"

const SCRIPTS = fileURLToPath(new URL("../scripts", import.meta.url))
const ORCA = "fake-orca"
const COMMANDS = ["chat send", "cloud deploy run"]
const SEND = "chat send --room 1234 --text '안녕하세요'"

const root = realpathSync(mkdtempSync(join(tmpdir(), "unapproved-")))
after(() => rmSync(root, { recursive: true, force: true }))

let count = 0
let repo: string
let machine: string
let workers: string[]
let orcaDown: boolean

const configFile = () => join(repo, ".orch", "config.json")
const approvalsFile = () => join(repo, ".orch/state/approvals.json")
const settings = (value: unknown) => writeFileSync(configFile(), JSON.stringify({ approval: value }))

beforeEach(() => {
  repo = join(root, `repo-${++count}`)
  machine = join(root, `machine-${count}.json`)
  workers = []
  orcaDown = false
  mkdirSync(join(repo, ".git"), { recursive: true })
  mkdirSync(join(repo, ".orch"))
  freshReference(join(repo, ".orch"))
  settings({ commands: COMMANDS })
})

const envelope = (result: unknown) => JSON.stringify({ ok: true, result })

const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
  // 두 작업 폴더의 추적 파일을 묻는 조회. 추적하는 파일이 없다
  if (argv.includes("ls-files")) return { code: 0, stdout: "", stderr: "", timedOut: false }
  if (argv[0] !== ORCA) return repoGit(refuse)(argv, opts)
  if (orcaDown) return { code: 1, stdout: "", stderr: "orca 가 꺼졌다", timedOut: false }
  const listed = { workers: workers.map((agentTerminalHandle) => ({ agentTerminalHandle, dispatchId: "ctx_w" })), scope: { source: "all" }, page: {} }
  return { code: 0, stdout: envelope(listed), stderr: "", timedOut: false }
}

type Env = Record<string, string | undefined>

async function call(action: () => Promise<number>, env: Env = {}, now?: number) {
  const done = await inProcess(action, {
    cwd: repo,
    env: { ORCH_DIR: undefined, ORCH_MACHINE_CONFIG: machine, CLAUDE_PROJECT_DIR: undefined, ORCA, ORCA_TERMINAL_HANDLE: "term_c", ORCH_SCRIPTS_DIR: SCRIPTS, ...env },
    runner,
    ...(now === undefined ? {} : { now }),
  })
  assert.deepEqual(done.spawned, [])
  return done
}

const inputOf = (command: string, cwd = repo) => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd })

type Verdict = { denied: string | null; notice: string | null }

async function verdict(command: string, opts: { env?: Env; now?: number; cwd?: string } = {}): Promise<Verdict> {
  const input = inputOf(command, opts.cwd)
  let picked = 0
  const done = await call(
    async () => {
      picked = matchingRules(input).filter(({ file }) => file === "block-unapproved.ts").length
      return main(() => input)
    },
    opts.env,
    opts.now,
  )
  assert.equal(done.code, 0)
  const output = done.stdout === "" ? {} : JSON.parse(done.stdout)
  const found = { denied: output.hookSpecificOutput?.permissionDecisionReason ?? null, notice: output.systemMessage ?? null }
  // 규칙이 무엇이라도 냈으면 사전 확인도 이 규칙을 골랐어야 한다
  if (found.denied !== null || found.notice !== null) assert.equal(picked, 1, `사전 확인이 뺐다: ${command}`)
  return found
}

const passes = async (command: string, opts = {}) => assert.deepEqual(await verdict(command, opts), { denied: null, notice: null }, `막았다: ${command}`)

async function denies(command: string, opts = {}): Promise<string> {
  const { denied } = await verdict(command, opts)
  assert.ok(denied, `막지 않았다: ${command}`)
  return denied
}

const board = async (args: string[], env: Env = {}, now?: number) => {
  const done = await call(() => approval([...args, "--repo", repo, ...(args[0] === "add" ? ["--run", "R"] : [])]), env, now)
  assert.equal(done.code, 0, done.stderr)
  return done.stdout.trim()
}

const add = async (id: string, thenRun: string, env: Env = {}) => {
  const preview = join(repo, ".orch/previews", id, "run.md")
  mkdirSync(dirname(preview), { recursive: true })
  writeFileSync(preview, `# ${thenRun}\n`)
  return board(["add", id, "--title", "보내기", "--kind", "real", "--preview", preview, "--target", "방", "--change", "보낸다", "--rollback", "없음", "--then-run", thenRun], env)
}

// 사용자가 채팅에서 승인한 뒤 코디네이터가 닫는다
const approveInChat = (id: string, now?: number) => board(["cancel", id, "--reason", "chat"], {}, now)

const approved = async (id: string, thenRun: string) => {
  await add(id, thenRun)
  await approveInChat(id)
}

const entries = () => (JSON.parse(readFileSync(approvalsFile(), "utf8")) as ApprovalFile).entries

function change(id: string, patch: Partial<Approval>) {
  const file = JSON.parse(readFileSync(approvalsFile(), "utf8")) as ApprovalFile
  writeFileSync(approvalsFile(), JSON.stringify({ ...file, entries: file.entries.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)) }))
}

// 거절 글이 안내한 카드 명령을 셸이 하듯 부른다. 미리보기 글을 쓰고 orch board approval 뒤의 인자로 올린다
async function follow(denied: string): Promise<string> {
  const line = denied.split("\n\n").at(-1) ?? ""
  const words = shSplit(line)
  const at = words.indexOf("approval")
  assert.deepEqual(words.slice(at - 2, at + 2), ["orch", "board", "approval", "add"])
  const dir = join(repo, ".orch/previews/guide")
  mkdirSync(dir, { recursive: true })
  const preview = join(dir, "run.md")
  writeFileSync(preview, words.slice(words.indexOf("printf") + 2, words.indexOf(">")).join("\n"))
  await board(words.slice(at + 1).map((word) => (word === "$p" ? preview : word)))
  return words[at + 2]
}

describe("승인 기록이 없는 명령", () => {
  test("기록이 없으면 거절하고, 안내한 카드 명령을 그대로 부르면 같은 명령에 묶인 카드가 올라간다", async () => {
    for (const command of [SEND, 'cloud deploy run api --env prod --memo "it\'s $5"'.replace("$5", "5")]) {
      const denied = await denies(command)
      assert.match(denied, /승인 기록이 있어야/)
      // 안내한 명령 자체는 이 규칙에 걸리지 않는다
      await passes(denied.split("\n\n").at(-1) ?? "")
      const id = await follow(denied)
      const waiting = await denies(command)
      assert.match(waiting, new RegExp(`카드 ${id} 가 사용자의 답을 기다린다`))
      await approveInChat(id)
      await passes(command)
      assert.match(await denies(command), /이미 썼다/)
    }
  })

  test("맞는 승인이 있으면 한 번 통과하고 두 번째는 거절한다", async () => {
    await approved("send", "chat send --room 1234")
    await passes(SEND)
    assert.ok(entries()[0].ranAt)
    assert.match(await denies(SEND), /이미 썼다/)
  })

  test("창에서 승인한 카드는 check 를 통과한 뒤에만 쓴다", async () => {
    await add("send", "chat send --room 1234")
    const closedAt = new Date().toISOString()
    change("send", { state: "approved", closedAt })
    assert.match(await denies(SEND), /orch board approval check send --version 1/)
    change("send", { state: "used", closedAt })
    await passes(SEND)
  })

  test("고쳐 달라, 거절, 채팅 승인이 아닌 이유로 닫은 카드는 승인이 아니다", async () => {
    await add("send", "chat send --room 1234")
    await board(["cancel", "send", "--reason", "다시 쓴다"])
    assert.match(await denies(SEND), /묶인 승인이 없다/)
    change("send", { state: "revise", reason: null })
    assert.match(await denies(SEND), /묶인 승인이 없다/)
  })

  test("같은 이름으로 카드를 다시 올리면 앞 승인은 쓸 수 없다", async () => {
    await approved("send", "chat send --room 1234")
    await add("send", "chat send --room 1234")
    assert.match(await denies(SEND), /답을 기다린다/)
  })

  test("대상이 다른 명령은 통과하지 않고 승인도 남는다", async () => {
    await approved("send", "chat send --room 1234")
    for (const other of [
      "chat send --room 9999 --text x",
      "chat send --room 12345",
      "chat send",
      "chat send --room 1234 --room 9999",
      "chat send --room 1234 --room=9999",
      "cloud deploy run 1234",
      'chat send --room "$ROOM"',
    ])
      await denies(other)
    await passes(SEND)
  })

  test("앞부분에 대상이 없으면 명령 전체가 같을 때만 통과한다", async () => {
    await approved("send", "chat send")
    await denies(SEND)
    await passes("chat send")
  })

  test("승인한 지 하루가 지나면 다시 묻는다", async () => {
    await approved("send", "chat send --room 1234")
    const late = Date.now() + RUN_GRANT_MS + 60_000
    assert.match(await denies(SEND, { now: late }), /하루가 지나/)
    await passes(SEND)
  })

  test("한 호출에 여러 번 부르면 승인도 그만큼 있어야 한다", async () => {
    await approved("one", "chat send --room 1234")
    const twice = `${SEND} && ${SEND}`
    assert.match(await denies(twice), /명령마다 하나씩/)
    await approved("two", "chat send --room 1234")
    await passes(twice)
    assert.ok(entries().every(({ ranAt }) => ranAt))
  })

  test("같은 명령을 두 번 이어 부를 때 안내대로 카드를 하나씩 올리면 통과한다", async () => {
    const twice = `${SEND} && ${SEND}`
    await approveInChat(await follow(await denies(twice)))
    const second = await denies(twice)
    assert.match(second, /승인은 쓸 수 있지만 이 호출에는 승인이 더 있어야 한다/)
    await approveInChat(await follow(second))
    await passes(twice)
  })

  test("값을 붙여 쓴 옵션과 음수도 대상으로 본다", async () => {
    for (const target of ["--room=1234", "--room -100123", "-r1234", "--key ABC-12"]) {
      const command = `chat send ${target} --text "$(cat body.md)"`
      await approveInChat(await follow(await denies(command)))
      await passes(command)
    }
  })

  test("반복문이나 함수 안의 명령은 승인이 있어도 막는다", async () => {
    await approved("send", "chat send --room 1234")
    for (const command of [
      `for i in 1 2; do ${SEND}; done`,
      `while read -r x; do ${SEND}; done < list`,
      `f() { ${SEND}; }; f; f`,
      `function f { ${SEND}; }; f`,
      `for i in 1 2; do bash -c "chat send --room 1234"; done`,
    ])
      assert.match(await denies(command), /여러 번 돌 수 있어/, command)
    await passes(`for i in 1 2; do ls; done; ${SEND}`)
  })

  test("앞에 붙은 환경 변수가 승인과 다르면 막고, 비밀값은 안내에 적지 않는다", async () => {
    await approved("send", "chat send --room 1234")
    await denies(`CHAT_HOST=other ${SEND}`)
    await denies(`export CHAT_HOST=other; ${SEND}`)
    await denies(`CHAT_HOST=$H ${SEND}`)
    assert.doesNotMatch(await denies(`CHAT_TOKEN=abcdef ${SEND.replace("1234", "1")}`), /abcdef/)
    await passes(`CHAT_TOKEN=abcdef ${SEND}`)
  })

  test("대상이 변수면 묶을 카드를 안내하지 않고 글자 그대로 적으라고 한다", async () => {
    const denied = await denies('chat send "$ROOM"')
    assert.match(denied, /글자 그대로 앞에 적고/)
    assert.doesNotMatch(denied, /--then-run/)
  })

  test("본문이 변수면 그 앞의 대상까지 묶는 카드를 안내한다", async () => {
    const command = 'chat send --room 1234 --text "$(cat body.md)"'
    await approveInChat(await follow(await denies(command)))
    await passes(command)
  })

  test("워크트리에서 부른 명령도 주 저장소의 설정과 승인을 쓴다", async () => {
    const worktree = join(root, `wt-${count}`)
    linkedWorktree(repo, worktree)
    await denies(SEND, { cwd: worktree })
    await approved("send", "chat send --room 1234")
    await passes(SEND, { cwd: worktree })
  })
})

describe("승인이 넓게 쓰이지 않는다", () => {
  test("반복문의 조건에 든 명령 치환도 여러 번 도는 것으로 본다", async () => {
    await approved("send", "chat send --room 1234")
    for (const command of [`until out=$(${SEND}); do sleep 5; done`, `while [ "$(${SEND})" != ok ]; do sleep 1; done`, `repeat 3; do ${SEND}; done`, `repeat 3 ${SEND}`])
      assert.match(await denies(command), /여러 번 돌 수 있어/, command)
    await passes(`while [ -f x ]; do ls; done; x=$(${SEND})`)
  })

  test("case 의 done 은 반복문의 끝으로 읽지 않고, 끝난 반복문 뒤의 명령은 막지 않는다", async () => {
    await approved("send", "chat send --room 1234")
    for (const label of ["done", "done|failed", '"done"', "(done", "done | failed", "failed|done"])
      for (const gap of [" ", "\n  "]) assert.match(await denies(`while :; do s=$(state); case "$s" in${gap}ok) ;;${gap}${label}) break;; esac; ${SEND}; done`), /여러 번 돌 수 있어/, label)
    assert.match(await denies(`repeat 3 ls "$(${SEND})"`), /여러 번 돌 수 있어/)
    for (const [i, command] of [`x=$(for i in 1 2; do ls; done); ${SEND}`, `repeat 3 ls;${SEND}`, `while :; do case $s in done) break;; esac; done; ${SEND}`].entries()) {
      if (i > 0) await approved(`send${i}`, "chat send --room 1234")
      await passes(command)
    }
  })

  test("주소의 비밀번호는 가리고 서버가 다르면 막는다", async () => {
    const at = (host: string) => `DB_URL=pg://u:abcdef@${host}/x ${SEND}`
    const denied = await denies(at("staging"))
    assert.doesNotMatch(denied, /abcdef/)
    await approveInChat(await follow(denied))
    await denies(at("prod"))
    await passes(at("staging"))
  })

  test("주소에 든 토큰은 거절 안내와 승인 파일에 남지 않고, 서버가 다르면 막는다", async () => {
    const forms = [(host: string) => `API_URL='https://${host}/x?token=abcdef' ${SEND}`, (host: string) => `API_URL=https://abcdef@${host}/x ${SEND}`]
    for (const at of forms) {
      const denied = await denies(at("staging"))
      assert.doesNotMatch(denied, /abcdef/)
      await approveInChat(await follow(denied))
      assert.doesNotMatch(readFileSync(approvalsFile(), "utf8"), /abcdef/)
      await denies(at("prod"))
      await passes(at("staging"))
    }
  })

  test("서버와 토큰이 함께 든 JSON 값은 비밀값만 가려낼 수 없어, 서버가 달라도 같아도 승인과 묶지 않고 막는다", async () => {
    const config = (host: string) => `CONFIG='{"host":"${host}","token":"abcdef"}'`
    await approved("send", "chat send --room 1234")
    await approved("masked", "CONFIG='***' chat send --room 1234")
    const forms = [(host: string) => `${config(host)} ${SEND}`, (host: string) => `export ${config(host)}; ${SEND}`, (host: string) => `env ${config(host)} ${SEND}`]
    for (const at of forms)
      for (const host of ["staging", "prod"]) {
        const denied = await denies(at(host))
        assert.match(denied, /승인과 묶을 수 없다/)
        assert.doesNotMatch(denied, /abcdef/)
      }
    assert.doesNotMatch(readFileSync(approvalsFile(), "utf8"), /abcdef/)
    // 승인은 쓰지 않고 남아 있다
    await passes(SEND)
    // 이름이 비밀값인 변수는 견주지 않는다
    await approved("again", "chat send --room 1234")
    await passes(`API_TOKEN='{"token":"abcdef"}' ${SEND}`)
  })

  test("trap 에 넣은 명령은 신호마다 돌 수 있어 승인이 있어도 막는다", async () => {
    await approved("send", "chat send --room 1234")
    for (const command of [`trap '${SEND.replaceAll("'", '"')}' USR1; sleep 5`, `trap -- "chat send --room 1234" EXIT`]) assert.match(await denies(command), /여러 번 돌 수 있어/)
    await passes(`trap 'ls' EXIT; ${SEND}`)
  })

  test("걸린 명령이나 옮긴 폴더가 상한을 넘으면 다 보지 못했으므로 막고 나눠 부르게 한다", async () => {
    const calls = (count: number) => Array.from({ length: count }, (_, i) => `chat send --room ${i}`).join("; ")
    assert.doesNotMatch(await denies(calls(50)), /나눠 부른다/)
    assert.match(await denies(`${calls(50)}; ls`), /나눠 부른다/)
    const moves = (count: number) => Array.from({ length: count }, (_, i) => `cd /tmp/d${i}`).join("; ")
    await passes(`${moves(20)}; ls`)
    // 같은 폴더를 오가는 것은 한 번으로 센다
    await passes(`${"cd /tmp/a; cd /tmp/b; ".repeat(30)}ls`)
    assert.match(await denies(`${moves(21)}; ls`), /나눠 부른다/)
  })

  test("실행 도구로 시작하는 꼴과, 실행 도구를 붙여 적은 카드도 맞춘다", async () => {
    settings({ commands: ["bash scripts/deploy.sh", "sudo systemctl restart", "chat send"] })
    for (const command of ["bash scripts/deploy.sh prod", "sudo systemctl restart web"]) {
      await approveInChat(await follow(await denies(command)))
      await passes(command)
    }
    for (const [i, prefix] of ["timeout 60", "orch slot heavy --"].entries()) {
      await approved(`card${i}`, `${prefix} chat send --room 1234`)
      await passes(`${prefix} ${SEND}`)
    }
  })

  test("sh -c 와 eval 의 바깥에서 붙인 환경 변수도 비교한다", async () => {
    await approved("send", "chat send --room 1234")
    const inner = "'chat send --room 1234'"
    for (const command of [
      `CHAT_HOST=other bash -c ${inner}`,
      `export CHAT_HOST=other; bash -c ${inner}`,
      `env CHAT_HOST=other sh -c ${inner}`,
      `CHAT_HOST=other eval ${inner}`,
      "declare -x CHAT_HOST=other; chat send --room 1234",
    ])
      await denies(command)
    await passes(`bash -c ${inner}`)
  })

  test("큰따옴표로 넘긴 글 안의 변수는 값을 알 수 없어 승인과 묶지 않는다", async () => {
    const denied = await denies(`bash -c "chat send --room '$ROOM'"`)
    assert.match(denied, /글자 그대로 앞에 적고/)
    assert.doesNotMatch(denied, /--then-run/)
  })

  test("카드에 묶이지 않은 뒤의 인자를 사용자에게 보인다", async () => {
    const hidden = await denies('chat send --format json --room "$ROOM" --text x')
    assert.match(hidden, /묶이지 않은 뒤의 인자: --room \$ROOM --text x/)
    const long = await denies(`chat send 5 --text '${"가".repeat(1600)}' --host other`)
    assert.match(long, /…\(1600자\) --host other/)
    assert.match(await denies("chat send 5 --password-stdin --host other"), /--password-stdin\(비밀값\) --host other/)
    assert.doesNotMatch(await denies(SEND), /묶이지 않은/)
  })

  test("비밀값이 든 인자는 안내에 남기지 않고 그 앞까지만 묶는다", async () => {
    for (const command of [
      "chat send --room 1234 --token abcdef --text x",
      "chat send --room 1234 --api-key=abcdef",
      "chat send --room 1234 https://me:abcdef@host/x",
      "chat send --room 1234 --set-env API_KEY=abcdef",
      "chat send --room 1234 --header 'Authorization: Bearer abcdef'",
    ]) {
      const denied = await denies(command)
      assert.doesNotMatch(denied, /abcdef/, command)
      assert.match(denied, /--then-run 'chat send --room 1234'/, command)
    }
  })
})

describe("걸리는 명령과 걸리지 않는 명령", () => {
  test("이어 쓴 명령, 여러 줄, 셸 함수, 환경 변수, 감싼 실행에서도 막는다", async () => {
    for (const command of [
      `cd /tmp && ${SEND}`,
      `CHAT_PROFILE=x ${SEND}`,
      `echo 시작\n${SEND}\necho 끝`,
      "chat \\\n  send --room 1",
      `f() {\n  ${SEND}\n}\nf`,
      "if true; then chat send --room 1; fi",
      "bash -c 'chat send --room 1'",
      'echo "$(chat send --room 1)"',
      "echo hi | /opt/bin/chat send --room 1",
      "chat --profile work send --room 1",
      "'chat' \"send\" --room 1",
      "timeout 5 chat send --room 1",
      "cloud deploy run api",
      "eval chat send --room 1 --text x",
      "orch slot heavy -- chat send --room 1",
      "orch slot heavy -- bash -c 'chat send --room 1'",
      "coproc chat send --room 1",
      "noglob chat send --room 1",
    ])
      await denies(command)
  })

  test("글 속에 이름이 있는 것과 heredoc 본문은 막지 않는다", async () => {
    for (const command of [
      "echo 'chat send --room 1'",
      'git commit -m "chat send 를 막는다"',
      "rg 'chat send' docs",
      "cat > a.md <<'EOF'\nchat send --room 1\nEOF",
      "# chat send --room 1\nls",
      "chatty send --room 1",
      "echo orch slot heavy -- chat send --room 1",
      "chat list; echo send",
    ])
      await passes(command)
  })

  test("조회와 --dry-run, --help 는 막지 않는다", async () => {
    for (const command of ["chat list --room 1234", "cloud deploy status", "cloud deploy list run", "chat send --room 1 --dry-run", "cloud deploy run --help", "chat --help send"])
      await passes(command)
    for (const command of [
      "chat send --room 1 --dry-run=false",
      "chat send --room 1 -- --dry-run",
      "chat send --text '--dry-run 없이'",
      "chat send --dry-run=$DRY",
      "chat send --dry-run=${DRY:-false}",
      "chat send --dry-run no",
      "chat send --dry-run --dry-run=false",
      "chat send --dry-run --text x --dry-run",
    ])
      await denies(command)
  })

  test("뺄 옵션을 설정으로 더할 수 있다", async () => {
    await denies("chat send --preview-only")
    settings({ commands: COMMANDS, skip_options: ["--preview-only"] })
    await passes("chat send --preview-only")
    await passes("chat send --dry-run")
  })
})

describe("설정", () => {
  test("설정이 비었거나 없으면 어떤 명령도 막지 않고, 사전 확인이 규칙을 띄우지 않는다", async () => {
    for (const config of ["{}", '{"approval":{}}', '{"approval":{"commands":[]}}']) {
      writeFileSync(configFile(), config)
      await passes(SEND)
      await call(async () => {
        assert.deepEqual(matchingRules(inputOf(`cd /tmp && ${SEND}`)), [])
        return 0
      })
    }
  })

  test("꼴의 실행 파일을 경로로 적어도 이름으로 맞춘다", async () => {
    settings({ commands: ["./bin/chat.ts send"] })
    await denies("/repo/bin/chat.ts send --room 1")
    await denies("./bin/chat.ts send --room 1")
  })

  test("머신 설정과 저장소 설정의 목록을 합친다", async () => {
    settings({ commands: ["chat send"] })
    writeFileSync(machine, JSON.stringify({ approval: { commands: ["cloud deploy run"], skip_options: ["--plan"] } }))
    await denies(SEND)
    await denies("cloud deploy run api")
    await passes("chat send --plan")
  })

  test("켠 저장소로 cd 해서 부르거나, 켠 저장소의 세션이 다른 폴더에서 불러도 막는다", async () => {
    const plain = join(root, `plain-${count}`)
    mkdirSync(join(plain, ".git"), { recursive: true })
    await passes(SEND, { cwd: plain })
    await denies(`cd ${repo} && ${SEND}`, { cwd: plain })
    await denies(SEND, { cwd: plain, env: { CLAUDE_PROJECT_DIR: repo } })
  })

  test("설정을 읽지 못하면 막지 않고 이유를 알리며, 읽은 다른 설정은 그대로 지킨다", async () => {
    writeFileSync(configFile(), "{")
    const { denied, notice } = await verdict(SEND)
    assert.equal(denied, null)
    assert.match(notice ?? "", /config\.json/)
    writeFileSync(machine, JSON.stringify({ approval: { commands: ["chat send"] } }))
    await denies(SEND)
  })

  test("설정 링크가 끊기면 승인 검사를 건너뛰지 않고 명령을 막는다", async () => {
    rmSync(configFile(), { force: true })
    symlinkSync("lost.json", configFile())
    assert.match(await denies(SEND), /config\.json/)
  })

  test("이름을 옮긴 작업 폴더의 설정도 읽고, 어느 폴더인지 정하지 못하면 이유를 알린다", async () => {
    const moved = join(repo, ".foreman")
    mkdirSync(join(moved, "store-gate"), { recursive: true })
    writeFileSync(join(moved, "config.json"), JSON.stringify({ approval: { commands: ["chat send"] } }))
    writeFileSync(join(moved, "store-gate", "root.json"), "{}")
    // 옮긴 뒤 옛 폴더에 추적하지 않는 파일이 남아 있어 정할 수 없다
    assert.match((await verdict(SEND)).denied ?? "", /STATE-FOLDER/)
    renameSync(join(repo, ".orch"), join(root, `old-${count}`))
    assert.match(await denies(SEND), /승인 기록이 있어야/)
  })

  test("훅이 받는 값과 이유를 내는 값이 설정 검사와 같다", async () => {
    for (const [key, { good, bad }] of Object.entries(SAMPLES.approval)) {
      for (const value of good) {
        settings({ [key]: value })
        assert.equal((await verdict("ls")).notice, null, JSON.stringify(value))
      }
      for (const value of bad) {
        settings({ [key]: value })
        assert.match((await verdict("ls")).notice ?? "", new RegExp(`approval\\.${key}`), JSON.stringify(value))
      }
    }
  })
})

describe("승인 파일과 worker 조회의 실패", () => {
  test("승인 파일이 깨졌으면 막고 이유를 말하며, 카드를 새로 올리면 다시 쓸 수 있다", async () => {
    await approved("send", "chat send --room 1234")
    writeFileSync(approvalsFile(), "{")
    assert.match(await denies(SEND), /승인 파일을 읽지 못해 막았다/)
    await approved("again", "chat send --room 1234")
    await passes(SEND)
  })

  test("worker 터미널인지 확인하지 못하면 막고 승인을 쓰지 않는다", async () => {
    await approved("send", "chat send --room 1234")
    orcaDown = true
    assert.match(await denies(SEND), /확인하지 못해/)
    orcaDown = false
    await passes(SEND)
  })
})

describe("worker 터미널", () => {
  const WORKER = { ORCA_TERMINAL_HANDLE: "term_w" }
  function launched(spec: string) {
    const dir = join(repo, ".orch/state/launched-workers")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(repo, ".orch/spec.md"), spec)
    writeFileSync(join(dir, "ctx_w.json"), JSON.stringify({ dispatch: "ctx_w", task: "t", terminal: "term_w", branch: "b", spec: join(repo, ".orch/spec.md"), worktree: repo }))
  }

  test("코디네이터의 승인이 있어도 worker 는 쓰지 못하고 코디네이터에게 묻는다", async () => {
    await approved("send", "chat send --room 1234")
    workers = ["term_w"]
    assert.match(await denies(SEND, { env: WORKER }), /orch worker ask/)
    await passes(SEND)
  })

  test("worker 가 만든 기록은 코디네이터도 쓰지 못한다", async () => {
    await approved("send", "chat send --room 1234")
    change("send", { terminal: "term_w" })
    workers = ["term_w"]
    assert.match(await denies(SEND), /worker 터미널이 올린 것/)
    // 끝난 worker 는 active 목록에 없고 띄운 기록에만 남는다
    workers = []
    launched("허락: PR 을 연다.")
    assert.match(await denies(SEND), /worker 터미널이 올린 것/)
  })

  test("지시서의 permissions 가 허락한 GitHub 동작만 통과한다", async () => {
    settings({ commands: ["git push", "gh pr create", "gh pr review", "gh pr merge", "chat send"] })
    launched(
      "---\nversion: 1\nkind: work\nbranch: feat/a\npaths: [src]\ncommon: common.md\nworker: {agent: codex, model: m, effort: high, row: impl, reason: 시험}\nboard: {none: 시험}\nloop: {none: 시험}\npermissions: [push, pr-create, review-comment]\n---\n# 일\n",
    )
    for (const command of ["git push -u origin HEAD", "gh pr create --title t", "git push && gh pr review 3 --comment -b '- good'"]) await passes(command, { env: WORKER })
    for (const command of ["gh pr merge 3", "gh pr review 3 --approve", "gh pr review 3 -ab x", "git push && chat send --room 1", SEND])
      assert.match(await denies(command, { env: WORKER }), /permissions/, command)
    launched("허락: push 한다.")
    await denies("git push", { env: WORKER })
  })
})
