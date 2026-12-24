// lib/worker/sessions.ts 의 사용 한도 화면 판정(limitedScreen)을 화면 고정본으로 본다. 파일과 프로세스에는 닿지 않는다.
// 다시 띄울 worker(discoverAll 의 restartable)의 명령은 임시 저장소와 가짜 Orca 로 본다. 화면과 터미널의 발견은 worker/adopt-sessions.spec.ts 가 본다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { describe, test } from "node:test"
import { CLAUDE_LIMIT_QUOTED, CLAUDE_RECOVERED, CODEX_LIMIT_QUOTED, CODEX_LIMIT_REQUEST, CODEX_RECOVERED } from "../../../tests/fixtures/worker-screens.ts"
import { memoryOf } from "../../../tests/fixtures/github-spec.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { linkedWorktree, repoGit } from "../../../tests/helpers/repo-git.ts"
import { withGitHub } from "../github/port.ts"
import { recordHistory } from "../launch/launch-history.ts"
import type { LaunchHistory } from "../launch/launch-history.schema.ts"
import { judge } from "../../../hooks/lib/worktree-path.ts"
import { discoverAll, limitedScreen } from "./sessions.ts"
import type { Stuck } from "./sessions.ts"

const CODEX_INPUT = "› Ask Codex to do anything\n  ? for shortcuts"
const CLAUDE_INPUT = "───────────────\n❯\n───────────────\n  ⏵⏵ auto mode on"
const CODEX_LIMIT = "■ You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits"
const CLAUDE_LIMIT = "  ⎿  You've hit your weekly limit · resets 9am"

describe("사용 한도 화면", () => {
  const limited: Array<[string, string]> = [
    ["Codex 의 한도 안내", `• 테스트를 돌린다.\n\n${CODEX_LIMIT}\n\n${CODEX_INPUT}`],
    ["Codex 의 크레딧 소진 안내", `■ Your workspace is out of credits. Add credits to continue using Codex.\n\n${CODEX_INPUT}`],
    ["Codex 의 한도 증액 요청 창", CODEX_LIMIT_REQUEST],
    ["들여 쓴 Codex 의 크레딧 요청 창", "  Your workspace is out of credits. Ask your workspace owner to add more. Notify owner?\n  1. Yes (y)\n› 2. No (default) (n)"],
    ["증액을 요청한 뒤에도 풀리지 않은 Codex", `${CODEX_LIMIT}\n\n• Limit increase requested.\n\n${CODEX_INPUT}`],
    ["Claude 의 주간 한도 안내", `⏺ 테스트를 돌린다.\n${CLAUDE_LIMIT}\n\n✻ Churned for 3s\n${CLAUDE_INPUT}`],
    ["Claude 의 옛 한도 안내", `⏺ 테스트를 돌린다.\n  ⎿  Claude usage limit reached. Your limit will reset at 9am.\n${CLAUDE_INPUT}`],
    ["Grok 의 주간 한도 선택창", "  You hit your weekly limit\n  Weekly limit left: 0%\n  ❯ 1. Upgrade tier\n    2. Buy more credits\n    3. Try Again"],
    ["이어 하라고 했지만 답이 없는 Claude", `${CLAUDE_LIMIT}\n\n❯ 계속해\n${CLAUDE_INPUT}`],
    ["회복했다가 다시 한도에 걸린 Codex", `${CODEX_LIMIT}\n\n› 계속해\n\n• 이어서 한다.\n\n${CODEX_LIMIT}\n\n${CODEX_INPUT}`],
    ["입력란 아래에 에이전트 목록이 있는 Claude", `${CLAUDE_LIMIT}\n${CLAUDE_INPUT}\n  ⏺ main\n  ◯ Explore`],
  ]
  for (const [label, screen] of limited) {
    test(`한도로 본다: ${label}`, () => {
      assert.equal(limitedScreen(screen.split("\n")), true)
    })
  }

  const passed: Array<[string, string]> = [
    ["한도에서 회복해 새 답변을 낸 Codex", CODEX_RECOVERED],
    ["한도에서 회복해 새 답변을 낸 Claude", CLAUDE_RECOVERED],
    ["답변에 한도 문구를 인용한 Codex", CODEX_LIMIT_QUOTED],
    ["답변에 한도 문구를 인용한 Claude", CLAUDE_LIMIT_QUOTED],
    [
      "답변에 한도 문구를 인용한 뒤 명령 승인을 기다리는 Codex",
      `• 확인한 문구는 이렇다.\n  You've hit your weekly limit\n  Would you like to run the following command?\n› 1. Yes, proceed (y)\n  2. No (esc)`,
    ],
    ["한도 문구를 적은 지시를 막 받은 Claude", `⏺ 끝났다.\n\n❯ You've hit your usage limit 문구를 찾아 줘\n${CLAUDE_INPUT}`],
    ["한도와 관계없는 답변", `⏺ 끝났다.\n${CLAUDE_INPUT}`],
  ]
  for (const [label, screen] of passed) {
    test(`한도로 보지 않는다: ${label}`, () => {
      assert.equal(limitedScreen(screen.split("\n")), false)
    })
  }
})

describe("다시 띄울 worker 의 명령", () => {
  // Task 가 ready 이고 마지막 dispatch ctx_f 가 failed 인 저장소에서 찾은 것. shown 은 worker-show 의 worker 칸이고 null 이면 조회가 실패한다. history 가 false 면 띄우기 이력이 없고, folder 가 false 면 워크트리 폴더가 지워졌다
  async function restart(
    t: { after(fn: () => void): void },
    agent: string,
    shown: Record<string, unknown> | null,
    specs = ["feat.md"],
    history = true,
    folder = true,
    // 저장소 폴더 기준의 워크트리 경로. taken 이면 허용한 자리에 같은 이름의 폴더가 이미 있다
    at = join("worktrees", "repo", "old"),
    taken = false,
  ): Promise<{ found: Stuck[]; repo: string; worktree: string; shows: number }> {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "sessions-restart-")))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const repo = join(root, "repo")
    const worktree = join(repo, at)
    mkdirSync(join(repo, ".git"), { recursive: true })
    linkedWorktree(repo, worktree)
    mkdirSync(join(repo, ".orch", "specs"), { recursive: true })
    for (const name of specs) writeFileSync(join(repo, ".orch", "specs", name), "브랜치: `feat/old`\n")
    const row = {
      agentTerminalHandle: "term_gone",
      dispatchStatus: "failed",
      dispatchId: "ctx_f",
      taskId: "task_r",
      runId: "run_a",
      resource: { worktreeId: `ws::${worktree}` },
      projection: { provider: { id: agent, model: "m" } },
    }
    // run-list 에 답하지 않으면 worker-list 한 번으로 모든 Run 을 읽는다
    const answers: Record<string, unknown> = {
      list: { terminals: [] },
      "worker-list": { scope: { source: "all" }, workers: [row] },
      "task-list": { tasks: [{ id: "task_r", status: "ready" }] },
      "dispatch-show": { dispatch: { id: "ctx_f", status: "failed" } },
      ...(shown ? { "worker-show": { dispatch: { id: "ctx_f", status: "failed" }, worker: shown } } : {}),
    }
    const out = (code: number, stdout: string) => ({ code, stdout, stderr: "", timedOut: false })
    let found: Stuck[] = []
    let shows = 0
    let denied: string[] = []
    const done = await inProcess(
      () =>
        withGitHub(memoryOf({ state: { prs: {} } }), async () => {
          if (history) recordHistory(repo, { dispatch: "ctx_f", task: "task_r", run: "run_a", worktree, at: "2026-12-01T00:00:00Z" } as LaunchHistory)
          if (!folder) rmSync(worktree, { recursive: true })
          if (taken) mkdirSync(join(repo, "worktrees", "repo", "old"), { recursive: true })
          found = (await discoverAll(repo)).restartable
          denied = found.flatMap(({ commands }) => commands.flatMap((command) => judge(command, repo) ?? []))
          return 0
        }),
      {
        runner: (argv, opts, refuse) => {
          if (argv[2] === "worker-show") shows += 1
          if (basename(argv[0]) === "orca")
            return argv[2] in answers ? out(0, JSON.stringify({ ok: true, result: answers[argv[2]] })) : out(1, JSON.stringify({ ok: false, error: { code: "failed", message: argv[2] } }))
          if (!argv.join(" ").endsWith("worktree list --porcelain")) return repoGit(refuse)(argv, opts)
          return out(0, [`worktree ${repo}`, "branch refs/heads/main", "", `worktree ${worktree}`, "branch refs/heads/feat/old", "", ""].join("\n"))
        },
        env: { ORCA: "orca", ORCH_DIR: undefined, ORCH_GH_CACHE: "0" },
      },
    )
    assert.equal(done.code, 0, done.stderr)
    // 낸 명령을 우리 워크트리 훅이 거절하면 그대로 부를 수 없다
    assert.deepEqual(denied, [])
    return { found, repo, worktree, shows }
  }

  for (const [label, agent, shown, why] of [
    ["claude, codex 가 아닌 worker", "grok", { agentTerminalHandle: "term_gone", startOptions: { launch: { effective: { agent: "grok" } } } }, "에이전트 grok"],
    ["구조화 worker", "claude", { agentTerminalHandle: "structworker_1", startOptions: { mode: { mode: "structured" }, agent: "claude" } }, "구조화 worker"],
  ] as const) {
    test(`resume 이 받지 않는 ${label}는 처음부터 같은 Task 에 새로 띄우는 명령과 이유를 낸다`, async (t) => {
      const { found, repo, shows } = await restart(t, agent, shown)
      assert.equal(shows, 1)
      assert.equal(found.length, 1)
      assert.equal(found[0].commands.length, 1)
      assert.ok(found[0].commands[0].endsWith(` worker launch --spec ${join(repo, ".orch", "specs", "feat.md")} --repo ${repo} --task task_r --run run_a`), found[0].commands[0])
      assert.match(found[0].note ?? "", new RegExp(`resume 은 이 worker 를 받지 않는다\\(${why}\\).*"재개" 절`))
    })
  }

  test("띄우기 이력이 없으면 거절되는 --task 대신 같은 워크트리에 새 Task 로 띄우는 명령과 옛 Task 를 닫는 명령을 낸다", async (t) => {
    const { found, repo, worktree } = await restart(t, "grok", { agentTerminalHandle: "term_gone", startOptions: { agent: "grok" } }, ["feat.md"], false)
    assert.ok(found[0].commands[0].endsWith(` worker launch --spec ${join(repo, ".orch", "specs", "feat.md")} --worktree ${worktree} --run run_a`), found[0].commands[0])
    assert.match(found[0].note ?? "", /띄우기 이력이 없어 .*`orca orchestration task-update --id task_r --status failed --result cancelled`/)
  })

  for (const history of [true, false]) {
    test(`워크트리 폴더가 지워졌으면 원래 경로에 되살리는 명령을 앞에 낸다(띄우기 이력 ${history ? "있음" : "없음"})`, async (t) => {
      const { found, repo, worktree } = await restart(t, "grok", { agentTerminalHandle: "term_gone", startOptions: { agent: "grok" } }, ["feat.md"], history, false)
      assert.equal(found[0].commands.length, 2)
      assert.equal(found[0].commands[0], `git -C ${repo} worktree add -f ${worktree} feat/old`)
      assert.match(found[0].commands[1], history ? / worker launch .* --task task_r / : / worker launch .* --worktree /)
      assert.match(found[0].note ?? "", /폴더가 없어 원래 경로에 되살린/)
    })
  }

  for (const history of [true, false]) {
    test(`지워진 워크트리가 허용한 자리 밖이었으면 허용한 자리에 되살리고 그 경로로 띄운다(띄우기 이력 ${history ? "있음" : "없음"})`, async (t) => {
      const { found, repo, worktree } = await restart(t, "grok", { agentTerminalHandle: "term_gone", startOptions: { agent: "grok" } }, ["feat.md"], history, false, join("..", "old"))
      const place = join(repo, "worktrees", "repo", "old")
      // 앞 명령이 실패하면 뒤를 부르지 않는다
      assert.equal(found[0].commands.length, 1)
      const steps = found[0].commands[0].split(" && ")
      assert.equal(steps.length, 3)
      assert.equal(steps[0], `git -C ${repo} worktree add -f ${place} feat/old`)
      // 한 브랜치에 워크트리가 둘로 남지 않게 옛 등록을 지운다
      assert.equal(steps[1], `git -C ${repo} worktree remove ${worktree}`)
      // launch --task 는 이력의 옛 경로를 읽어 새 경로로 띄우지 못한다
      assert.ok(steps[2].endsWith(` --worktree ${place} --run run_a`), steps[2])
      assert.match(found[0].note ?? "", /자리 밖이라 .*커밋하지 않은 변경은 돌아오지 않는다.*새 Task 가 생긴다.*task-update --id task_r/)
    })
  }

  test("허용한 자리에 같은 이름의 폴더가 있으면 다른 이름으로 되살린다", async (t) => {
    const { found, repo } = await restart(t, "grok", { agentTerminalHandle: "term_gone", startOptions: { agent: "grok" } }, ["feat.md"], true, false, join("..", "old"), true)
    assert.equal(found[0].commands[0].split(" && ")[0], `git -C ${repo} worktree add -f ${join(repo, "worktrees", "repo", "old-2")} feat/old`)
  })

  test("지시서를 하나로 정하지 못하면 자리만 남긴다", async (t) => {
    const { found } = await restart(t, "grok", { agentTerminalHandle: "term_gone", startOptions: { agent: "grok" } }, ["a.md", "b.md"])
    assert.match(found[0].commands[0], / --spec '<지시서 경로>' /)
  })

  for (const [label, shown] of [
    ["claude, codex worker", { agentTerminalHandle: "term_gone", startOptions: { agent: "codex" } }],
    ["worker-show 를 읽지 못한 worker", null],
  ] as const) {
    test(`${label}에는 resume 명령을 낸다`, async (t) => {
      const { found } = await restart(t, "codex", shown)
      assert.match(found[0].commands[0], / worker resume --dispatch ctx_f$/)
      assert.equal(found[0].note, undefined)
    })
  }
})
