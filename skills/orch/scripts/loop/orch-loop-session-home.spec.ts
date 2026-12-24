// 실행기를 거치지 않고 `node --test` 로 직접 돌려도 루프 틱이 실행한 사람의 홈에 있는 대화 기록을 지우지 않는지 본다.
// 가짜 홈에 지울 조건을 모두 갖춘 기록을 두고, 그 홈으로 띄운 것처럼 HOME 을 먼저 바꾼 뒤 도우미를 불러온다. 그래서 도우미는 정적으로 import 하지 않는다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

const root = realpathSync(mkdtempSync(join(tmpdir(), "loop-session-home-")))
after(() => rmSync(root, { recursive: true, force: true }))

// 워크트리가 사라졌고 보관 기간이 지난 orch 기록을 만들고 그 폴더를 낸다
function goneSession(home: string): string {
  const main = join(home, "repo")
  mkdirSync(join(main, ".orch"), { recursive: true })
  const folder = join(home, ".claude", "projects", "gone")
  mkdirSync(folder, { recursive: true })
  const file = join(folder, "a.jsonl")
  writeFileSync(file, `${JSON.stringify({ cwd: join(main, "worktrees", "repo", "gone") })}\n`)
  const old = new Date(Date.now() - 90 * 86400 * 1000)
  utimesSync(file, old, old)
  return folder
}

test("루프 틱 도우미는 실행한 셸의 홈에 있는 대화 기록을 지우지 않는다", async () => {
  const shellHome = join(root, "shell")
  const kept = goneSession(shellHome)
  process.env.HOME = shellHome
  process.env.CLAUDE_CONFIG_DIR = join(shellHome, ".claude")
  const { MemoryGit } = await import("../../../../modules/testkit/git-memory.ts")
  const { memoryLoopRepo, tickCall } = await import("../../tests/helpers/loop-tick.ts")
  const git = new MemoryGit()
  const { dir } = memoryLoopRepo(git, join(root, "loop"))
  // 기록의 주 checkout 을 묻는 git 에는 그 저장소라고 답한다. 나머지는 메모리 git 이 답한다
  const tick = (env: NodeJS.ProcessEnv) =>
    tickCall(git, ["--repo", dir, "--tick", "--tick-number", "1", "--slow"], {
      env,
      gitRunner: (argv, opts = {}) =>
        argv.includes("--git-common-dir") && opts.cwd?.endsWith("/repo") ? { code: 0, stdout: `${join(opts.cwd, ".git")}\n`, stderr: "", timedOut: false } : git.run(argv.slice(1), { cwd: opts.cwd }),
    })
  const result = await tick({})
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.equal(existsSync(kept), true, "실행한 셸의 홈에서 기록을 지웠다")

  // 같은 틱에 홈을 일부러 주면 지운다. 위 확인이 단계가 돌지 않아 통과한 것이 아님을 본다
  const given = join(root, "given")
  const removed = goneSession(given)
  const again = await tick({ HOME: given })
  assert.equal(existsSync(removed), false, again.stdout + again.stderr)
})
