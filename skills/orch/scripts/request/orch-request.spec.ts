// orch request accept 가 안내하는 완료 명령을 본다. 가짜 orca 는 실행기가 답하고 프로세스를 띄우지 않는다.
// 보내기와 답하기의 나머지 동작은 request.spec.ts 가 본다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { withGitExec } from "../../../../modules/kit/git-exec.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import { run, type RunOptions, type RunResult, type Runner } from "../lib/proc.ts"
import { main } from "./orch-request.ts"

let tmp: string
let sender: string
let receiver: string

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "orch-request-accept-")))
  sender = join(tmp, "sender")
  receiver = join(tmp, "receiver")
  for (const repo of [sender, receiver]) {
    mkdirSync(join(repo, ".git"), { recursive: true })
    mkdirSync(join(repo, ".orch/state/loop-runs"), { recursive: true })
    writeFileSync(join(repo, ".orch/board.json"), JSON.stringify({ items: [] }))
  }
  // rB 는 받는 저장소의 메인이다
  writeFileSync(join(receiver, ".orch/state/loop-runs/rB.json"), JSON.stringify({ run: "rB", specs_dir: null, registered_at: new Date().toISOString(), coordinator_terminal: null }))
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function orca(argv: string[]): unknown {
  if (argv[1] === "run-current") return { run: { id: "rB" } }
  if (argv[1] === "run-list") return { runs: ["A", "B"].map((name) => ({ id: `r${name}`, coordinator_handle: `t${name}` })) }
  if (argv[0] === "terminal") return { terminals: ["tA", "tB"].map((handle) => ({ handle, agentIdentity: "claude", connected: true })) }
  if (argv[1] === "send") return { message: { id: "msg_1" } }
  return { repos: [], repo: {} }
}

function runner(argv: string[], opts: RunOptions, refuse: Runner): RunResult {
  if (argv[0] === join(tmp, "orca")) return { code: 0, stdout: JSON.stringify({ ok: true, result: orca(argv.slice(1)) }), stderr: "", timedOut: false }
  if (argv[0] === "git" && argv.includes("ls-files")) return { code: 1, stdout: "", stderr: "", timedOut: false }
  return repoGit(refuse)(argv, opts)
}

async function request(args: string[], cwd: string): Promise<string> {
  const viaRun = (argv: string[], opts: { cwd?: string; input?: string }) => run(["git", ...argv], { cwd: opts.cwd, input: opts.input })
  const done = await withGitExec(viaRun, () => inProcess(() => main(args), { cwd, env: { ORCA: join(tmp, "orca") }, runner }))
  assert.equal(done.code, 0, `${args.join(" ")}\n${done.stdout}${done.stderr}`)
  return done.stdout
}

const KNOWLEDGE = ' --knowledge <후보 id> 나 --no-knowledge "<이유>"'
const cases = [
  { name: "일반 요청", delivery: [], options: KNOWLEDGE },
  { name: "전송 ID 가 있는 요청", delivery: ["--delivery-id", "approved-1", "--json"], options: ` --scope-version <버전> --result-file <JSON>${KNOWLEDGE}` },
  { name: "지식 점검을 하지 않는 지식 묶음 요청", delivery: ["--delivery-id", "knowledge-2026-12-24-1", "--json"], options: " --scope-version <버전> --result-file <JSON>" },
]

for (const { name, delivery, options } of cases) {
  test(`accept 는 그대로 부르면 닫히는 완료 명령을 안내한다: ${name}`, async () => {
    await request(["send", "--to", receiver, "--title", "로그인 고침", "--body", "로그인 오류를 고쳐 달라", "--repo", sender, "--run", "rA", ...delivery], sender)
    const accepted = await request(["accept", "--id", "1", "--repo", receiver], receiver)
    assert.ok(accepted.includes(`\`orch request done 1 --repo ${receiver}${options}\` 으로 닫는다`), accepted)
  })
}
