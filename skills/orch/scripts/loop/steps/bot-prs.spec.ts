// 봇 PR 단계(bot-prs.ts)만 부른다. 틱 전체에서 커밋 작성자와 리뷰로 넣을지 정하는 동작은 loop/orch-loop-bot-prs.spec.ts 가 본다
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { batchMember, batchRecord, putBatch } from "../../../tests/fixtures/batch-record.ts"
import { moveFolder } from "../../../tests/helpers/moved-folder.ts"
import { noticeHead } from "../../../tests/helpers/notice-head.ts"
import { verificationWorld } from "../../../tests/helpers/verification-world.ts"
import { autoMergeConfig } from "../../core/auto-merge.ts"
import { botPrRules } from "../../core/bot-prs.ts"
import { currentRunner, withDetached, withRun } from "../../lib/proc.ts"
import type { Detached, Runner, RunResult } from "../../lib/proc.ts"
import type { BotPrEntry, BotPrState } from "./bot-prs.schema.ts"
import { runBotPrs } from "./bot-prs.ts"
import { initialState } from "./context.ts"
import type { StepContext, StepState } from "./context.ts"
import type { OtherPr } from "./shared.ts"

const HEAD = "a".repeat(40)
const OLD_HEAD = "b".repeat(40)
const AT = "2026-12-01T00:00:00.000Z"
const BOT = "app/release-bot"
const BOT_USER = { login: "release-bot[bot]", type: "Bot" }
const WORKER = { login: "worker", type: "User" }
const REVIEW = { review_checks: ["test"] }

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })
const fail = (stderr: string): RunResult => ({ code: 1, stdout: "", stderr, timedOut: false })

// 두 시간 전에 열려 규칙에 맞는 봇 PR
function botPr(number: number, over: Partial<OtherPr> = {}): OtherPr {
  const createdAt = new Date(Date.now() - 120 * 60_000).toISOString()
  return { number, author: BOT, branch: `release-please--${number}`, base: "main", head: HEAD, draft: false, createdAt, updatedAt: createdAt, url: `https://github.com/o/r/pull/${number}`, ...over }
}

type Notice = { kind: string; pr: number | null; text: string }

// 이번 틱의 다른 열린 PR 로 단계만 부른다
function step(t: TestContext, open: OtherPr[], queue: Record<string, unknown> = {}) {
  const w = verificationWorld(t, {})
  const config = { queue: { bot_prs: [{ author: "release-bot", head: "release-please--*", after_min: 60 }], auto_review: REVIEW, ...queue } }
  const write = (name: string, text: string): string => {
    const path = join(w.orch, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
    return path
  }
  write("config.json", JSON.stringify(config))
  const file = join(w.orch, "state", "bot-prs.json")
  const notices: Notice[] = []
  const queues: string[][] = []
  const world = {
    ...w,
    open: open as OtherPr[] | undefined,
    write,
    // ps 의 답. null 이면 목록을 읽지 못한다
    ps: "" as string | null,
    // 큐를 띄우지 못하게 한다
    launchError: "",
    notices,
    // 띄운 큐마다 --repo 와 그 값을 뺀 인자
    queues,
    // 앞 틱이 적은 기록. 열쇠는 `<PR>@<HEAD>` 다
    record: (entries: Record<string, Partial<BotPrEntry>>) =>
      write(
        "state/bot-prs.json",
        JSON.stringify({ entries: Object.fromEntries(Object.entries(entries).map(([key, over]) => [key, { pid: 7, log: "/none.log", at: AT, end: null, announced: true, ...over }])), unread: {} }),
      ),
    state: () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null) as BotPrState,
    log: (name: string, text: string) => write(`state/bot-prs/${name}.log`, text),
    // 머지 큐가 읽지 않은 커밋으로 보류한 PR
    hold: (number: number) => write("state/unread-holds.json", JSON.stringify({ [number]: { checked: OLD_HEAD, head: HEAD, at: AT } })),
    async tick(ctxOver: Partial<StepContext> = {}) {
      const ctx = {
        repo: w.repo,
        primary: "run_main",
        previous: {},
        autoMerge: autoMergeConfig(config),
        botPrs: botPrRules(config),
        sweepArgs: undefined,
        skipPeerPr: () => false,
        ...ctxOver,
      } as unknown as StepContext
      const state: StepState = { ...initialState(), prs: { ok: true, mine: [], others: world.open } }
      const { errors = {} } = await w.as(null, () => {
        const outer = currentRunner()
        const runner: Runner = (argv, opts) => {
          if (argv.includes("-Ao")) return world.ps === null ? fail("ps 실패") : ok(world.ps)
          const done = outer(argv, opts)
          if (argv[0] === "orca" && argv[2] === "send" && done.code === 0) {
            const value = (flag: string): string => argv[argv.indexOf(flag) + 1]
            const { kind, pr } = JSON.parse(value("--payload")) as { kind: string; pr: number | null }
            notices.push({ kind, pr, text: noticeHead(value("--body")) })
          }
          return done
        }
        const launch = async (argv: string[]): Promise<Detached> => {
          if (world.launchError) return { ok: false, error: world.launchError }
          queues.push(argv.slice(argv.indexOf("--repo") + 2))
          return { ok: true, pid: 80_000 + queues.length }
        }
        return withDetached(launch, () => withRun(runner, () => runBotPrs(ctx, state)))
      })
      return errors["bot-prs@run_main"]
    },
    // 띄운 큐마다의 PR
    queued: () => queues.map((args) => args.filter((arg) => /^\d+~$/.test(arg))),
    kinds: () => notices.map(({ kind }) => kind),
    said: () => notices.map(({ kind, pr, text }) => `${kind} ${pr ?? "-"} ${text.split(" log=")[0]}`),
  }
  return world
}

describe("앞서 넣은 큐", () => {
  test("이 저장소의 큐로 보이지 않아도 적어 둔 pid 의 큐가 돌면 끝났다고 알리지 않고 다른 봇 PR 도 넣지 않는다", async (t) => {
    const w = step(t, [botPr(1), botPr(2)])
    w.record({ [`1@${HEAD}`]: { log: w.log("q", "") } })
    w.ps = "7 node /o/queue/merge-with-finish.ts --repo /elsewhere 1~\n"
    assert.equal(await w.tick(), null)
    assert.deepEqual([w.said(), w.queues, w.state().entries[`1@${HEAD}`].end], [[], [], null])
  })

  for (const [name, line] of [
    ["그 pid 를 다른 프로그램이 받았으면", "7 vim notes.md"],
    ["다른 pid 의 큐만 남았으면", "8 node /o/queue/merge-with-finish.ts --repo /elsewhere 1~"],
  ])
    test(`넣은 큐가 끝난 뒤 ${name} 결과를 알린다`, async (t) => {
      const w = step(t, [botPr(1)])
      w.record({ [`1@${HEAD}`]: { log: w.log("q", "STOP 1 리뷰가 없다\nQUEUE-HELD 1\n") } })
      w.ps = `${line}\n`
      await w.tick()
      await w.tick()
      assert.deepEqual([w.said(), w.queues], [["BOT-PR-HELD 1 STOP 1 리뷰가 없다"], []])
    })

  test("큐를 띄운 뒤 작업 폴더를 옮겨도 그 큐의 로그를 읽어, 로그가 없다고 보류로 알리지 않는다", async (t) => {
    const w = step(t, [botPr(1)])
    w.record({ [`1@${HEAD}`]: { log: w.log("q", "MERGED 1\nQUEUE-DONE 1\n") } })
    moveFolder(w.repo)
    await w.tick()
    assert.deepEqual(w.said(), [])
    const saved = JSON.parse(readFileSync(join(w.repo, ".foreman/state/bot-prs.json"), "utf8")) as BotPrState
    assert.equal(saved.entries[`1@${HEAD}`].end, "merged")
  })

  test("큐의 로그가 없으면 머지했다고 보지 않고 보류로 알린다", async (t) => {
    const w = step(t, [botPr(1)])
    w.record({ [`1@${HEAD}`]: {} })
    assert.equal(await w.tick(), null)
    assert.deepEqual([w.said(), w.state().entries[`1@${HEAD}`].end], [["BOT-PR-HELD 1 로그 없음"], "로그 없음"])
  })

  test("다른 큐가 맡았거나 실행권을 잡지 못해 끝났으면 보류로 알리지 않고 다시 넣는다", async (t) => {
    for (const line of ["QUEUE-DUP 1", "QUEUE-CLAIM-FAIL 1"]) {
      const w = step(t, [botPr(1)])
      w.record({ [`1@${HEAD}`]: { log: w.log("q", `${line}\n정리: 끝\n`) } })
      await w.tick()
      assert.deepEqual([w.kinds(), w.queued()], [["BOT-PR-QUEUED"], [["1~"]]], line)
    }
  })

  test("보류를 알리지 못하면 다음 틱에 다시 알리고, 그때까지 다른 봇 PR 을 넣지 않는다", async (t) => {
    const w = step(t, [botPr(1), botPr(2)])
    w.record({ [`1@${HEAD}`]: { log: w.log("q", "QUEUE-HELD 1\n") } })
    w.orca.fail = ["send"]
    await w.tick()
    assert.deepEqual([w.queues, w.state().entries[`1@${HEAD}`].end], [[], null])
    w.orca.fail = []
    await w.tick()
    assert.deepEqual([w.said()[0], w.queued()], ["BOT-PR-HELD 1 QUEUE-HELD 1", [["2~"]]])
  })

  test("봇이 새 HEAD 를 올렸거나 닫힌 PR 의 끝나지 않은 기록은 알리지 않고 지워, 새 HEAD 를 바로 넣는다", async (t) => {
    const w = step(t, [botPr(1)])
    w.record({ [`1@${OLD_HEAD}`]: { log: w.log("q", "QUEUE-HELD 1\n") }, [`2@${HEAD}`]: { log: w.log("r", "QUEUE-HELD 2\n") } })
    await w.tick()
    assert.deepEqual([w.kinds(), w.queued(), Object.keys(w.state().entries)], [["BOT-PR-QUEUED"], [["1~"]], [`1@${HEAD}`]])
  })

  test("넣었다고 알리지 못한 큐는 다음 틱에 그 큐의 PR 을 모두 적어 한 번 알린다. 그 사이 draft 가 된 PR 도 적는다", async (t) => {
    const w = step(t, [botPr(1), botPr(2)])
    w.orca.fail = ["send"]
    await w.tick()
    assert.deepEqual([w.queued(), w.said()], [[["1~", "2~"]], []])
    w.orca.fail = []
    w.ps = "80001 node /o/queue/merge-with-finish.ts --repo /elsewhere\n"
    w.open = [botPr(1), botPr(2, { draft: true })]
    assert.equal(await w.tick(), null)
    await w.tick()
    assert.equal(w.notices.length, 1)
    assert.match(w.notices[0].text, /^#1\(app\/release-bot, 열린 지 1[12]\d분\) #2 를 머지 큐에 넣었다/)
    assert.equal(w.queues.length, 1)
  })
})

describe("이번 틱에 넣기", () => {
  test("프로세스 목록을 읽지 못하면 도는 큐가 없다고 보지 않고 오류로 알린다", async (t) => {
    const w = step(t, [botPr(1), botPr(2)])
    w.record({ [`1@${HEAD}`]: { log: w.log("q", "QUEUE-HELD 1\n") } })
    w.ps = null
    assert.match(String(await w.tick()), /프로세스 목록을 읽지 못했다/)
    assert.deepEqual([w.said(), w.queues], [[], []])
  })

  test("큐를 띄우지 못하면 오류로 알리고 넣었다고 적지 않아 다음 틱에 다시 넣는다", async (t) => {
    const w = step(t, [botPr(1)])
    w.launchError = "spawn ENOENT"
    assert.match(String(await w.tick()), /merge-with-finish 를 띄우지 못했다: spawn ENOENT/)
    assert.deepEqual([w.said(), w.state().entries], [[], {}])
    w.launchError = ""
    assert.equal(await w.tick(), null)
    assert.deepEqual(w.queued(), [["1~"]])
  })

  test("정리 인자는 큐에 하나씩 넘기고, 알릴 Run 이 없으면 Run 과 정리 인자를 넘기지 않는다", async (t) => {
    const read = ["--read-head", `1:${HEAD}`, "1~"]
    const sweepArgs = ["--run", "run_old", "--force"]
    const w = step(t, [botPr(1)])
    await w.tick({ sweepArgs })
    assert.deepEqual(w.queues, [["--run", "run_main", "--continue-on-hold", "--sweep-arg", "--run", "--sweep-arg", "run_main", "--sweep-arg", "--force", ...read]])
    const alone = step(t, [botPr(1)])
    await alone.tick({ primary: null, sweepArgs })
    assert.deepEqual(alone.queues, [["--continue-on-hold", ...read]])
  })

  test("넣을 봇 PR 이 없으면 리뷰 설정이 없어도 오류로 알리지 않는다", async (t) => {
    const w = step(t, [botPr(1, { draft: true })], { auto_review: undefined })
    assert.equal(await w.tick(), null)
    w.open = undefined
    assert.equal(await w.tick(), null)
  })

  test("봇 규칙에 맞지 않는 PR 은 담당 범위를 묻지 않고, 앞서 넣은 기록이 있어도 지운다", async (t) => {
    const w = step(t, [botPr(1, { author: "someone" })])
    w.record({ [`1@${HEAD}`]: { log: w.log("q", "QUEUE-HELD 1\n") } })
    const asked: number[] = []
    await w.tick({ skipPeerPr: (pr) => asked.push(pr) === 0 })
    assert.deepEqual([asked, w.said(), w.state().entries], [[], [], {}])
  })

  test("건너뛴 리뷰를 인정할 일이 없으면 리뷰가 아직 없어도 넣는다. 큐가 리뷰를 기다린다", async (t) => {
    const w = step(t, [botPr(1)], { auto_review: { ...REVIEW, skip_authors: ["release-bot"] } })
    w.github.state.prs[1] = { author: { login: BOT, is_bot: true } as never, headRefOid: HEAD, statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "IN_PROGRESS" }] as never }
    assert.equal(await w.tick(), null)
    assert.deepEqual([w.queued(), w.kinds()], [[["1~"]], ["BOT-PR-QUEUED"]])
  })
})

describe("읽지 않은 커밋으로 보류한 PR", () => {
  // HEAD 는 다른 계정이 만든 합치기 커밋이다. 기준 브랜치만 합쳤는지 보려면 두 브랜치를 받아야 한다
  const merged = (w: ReturnType<typeof step>) => {
    w.hold(1)
    w.github.state.rest["repos/o/r/pulls/1/commits?per_page=100"] = [
      [{ sha: HEAD, author: BOT_USER, committer: WORKER, commit: { author: { name: "x", email: "x@example.com" } }, parents: [{ sha: OLD_HEAD }, { sha: "c".repeat(40) }] }],
    ]
  }

  test("넣지 않는 이유를 알리지 못하면 다음 틱에 다시 알리고, 알린 뒤에는 되풀이하지 않는다", async (t) => {
    const w = step(t, [botPr(1)])
    w.hold(1)
    w.github.state.rest["repos/o/r/pulls/1/commits?per_page=100"] = [
      [{ sha: HEAD, author: WORKER, committer: WORKER, commit: { author: { name: "x", email: "x@example.com" } }, parents: [{ sha: OLD_HEAD }] }],
    ]
    w.orca.fail = ["send"]
    await w.tick()
    w.orca.fail = []
    await w.tick()
    await w.tick()
    assert.deepEqual([w.kinds(), w.queues], [["BOT-PR-HELD"], []])
  })

  test("넣지 않는 이유에서 비공개 낱말을 가리고, 다음 틱에 쓰는 기록은 원문으로 둔다", async (t) => {
    const w = step(t, [botPr(1)])
    w.words("secretbox")
    w.hold(1)
    const person = { login: "secretbox-kim", type: "User" }
    w.github.state.rest["repos/o/r/pulls/1/commits?per_page=100"] = [
      [{ sha: HEAD, author: person, committer: person, commit: { author: { name: "x", email: "x@example.com" } }, parents: [{ sha: OLD_HEAD }] }],
    ]
    await w.tick()
    await w.tick()
    assert.equal(w.said().length, 1)
    assert.match(w.said()[0], /다른 작성자\(\*\*\*-kim\)의 커밋/)
    assert.match(String(w.state().unread[`1@${HEAD}`].mixed), /다른 작성자\(secretbox-kim\)의 커밋/)
  })

  for (const [name, broken] of [
    ["기준 브랜치를", /fetch -q origin \+?refs\/heads\/main/],
    ["PR 의 HEAD 를", /cat-file -e a+\^\{commit\}|fetch -q origin refs\/heads\/release-please--1/],
  ] as const)
    test(`${name} 받지 못하면 섞인 커밋이 있다고 단정하지 않고 오류로 알린 뒤 다시 본다`, async (t) => {
      const w = step(t, [botPr(1)])
      merged(w)
      w.answerGit((line) =>
        broken.test(line) ? fail("offline") : /fetch|cat-file/.test(line) ? ok() : /rev-parse --verify -q refs\/remotes\/origin\/main/.test(line) ? ok(`${OLD_HEAD}\n`) : undefined,
      )
      assert.match(String(await w.tick()), /#1 의 커밋 작성자를 확인하지 못했다: 합치기 커밋 aaaaaaaa 를 받지 못했다/)
      assert.deepEqual([w.said(), w.queues, w.state().unread[`1@${HEAD}`].mixed], [[], [], null])
    })

  test("보류를 풀 수 있는지 보다가 예외가 나면 그 PR 만 넣지 않고 오류로 알린다", async (t) => {
    const w = step(t, [botPr(1), botPr(2)])
    w.hold(1)
    w.github.onCall("repos.rest", 1, () => {
      throw new Error("가짜 예외")
    })
    assert.match(String(await w.tick()), /#1 의 보류를 풀 수 있는지 읽지 못했다: .*가짜 예외/)
    assert.deepEqual([w.kinds(), w.queued()], [["BOT-PR-QUEUED"], [["2~"]]])
  })
})

describe("예외와 기록", () => {
  test("리뷰 조건을 읽다가 예외가 나면 그 PR 만 넣지 않고 오류로 알린다", async (t) => {
    const w = step(t, [botPr(1), botPr(2)], { auto_review: { ...REVIEW, skip_authors: ["release-bot"] } })
    w.github.state.prs[2] = {
      author: { login: BOT, is_bot: true } as never,
      headRefOid: HEAD,
      statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }] as never,
    }
    w.github.onCall("pulls.view", 1, () => {
      throw new Error("가짜 예외")
    })
    assert.match(String(await w.tick()), /#1 의 리뷰 조건을 읽지 못했다: .*가짜 예외/)
    assert.deepEqual([w.kinds(), w.queued()], [["BOT-PR-QUEUED"], [["2~"]]])
  })

  test("기록을 쓰지 못하면 오류로 알린다", async (t) => {
    const w = step(t, [])
    mkdirSync(join(w.orch, "state", "bot-prs.json"), { recursive: true })
    assert.match(String(await w.tick()), /bot-prs\.json 을 쓰지 못했다/)
  })

  test("단계가 도중에 예외로 끝나도 오류로 알리고 그때까지의 기록은 남긴다", async (t) => {
    const w = step(t, [botPr(1)])
    // 로그 폴더 자리에 파일이 있어 로그를 열지 못한다
    w.write("state/bot-prs", "")
    w.record({ [`1@${OLD_HEAD}`]: { end: "merged" } })
    assert.match(String(await w.tick()), /bot-prs/)
    assert.deepEqual([w.queues, w.state().entries], [[], {}])
  })
})

describe("묶음에 든 PR", () => {
  test("묶음 기록에 적힌 HEAD 는 넣지 않고 다른 봇 PR 만 넣는다", async (t) => {
    const w = step(t, [botPr(1), botPr(2)])
    putBatch(w.orch, batchRecord([batchMember(1, HEAD)]))
    assert.equal(await w.tick(), null)
    assert.deepEqual(w.queued(), [["2~"]])
  })

  test("묶음 기록을 읽지 못하면 아무것도 넣지 않고 까닭을 오류로 알린다", async (t) => {
    const w = step(t, [botPr(1)])
    putBatch(w.orch, "{")
    assert.match(String(await w.tick()), /묶음 기록을 읽지 못해 어느 PR 이 묶였는지 모른다/)
    assert.deepEqual(w.queued(), [])
  })
})
