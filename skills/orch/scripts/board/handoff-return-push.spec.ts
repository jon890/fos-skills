// 넘겨받은 기능을 원래 맥으로 되돌릴 때 하던 변경을 push 하는 규칙(다른 브랜치, push 전 커밋, 비공개 낱말 검사, push 거절)을 본다.
// 준비 도구는 handoff-world.ts 에 있다. worker 멈춤과 보내기는 handoff-return.spec.ts 가 본다.

import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test, type TestContext } from "node:test"
import { readRecords, SUMMARY_MAX } from "../lib/distribution/handoff-records.ts"
import { boardCli, gitIn, handoff, syncA, ok, rawBox, handedOver, giveBack, pullAsked, remoteLog } from "../../tests/helpers/handoff-world.ts"

// 이름이 걸렸을 때 출력이 안내한 board.ts 명령의 인자. 채울 자리(<…>)는 한 낱말로 둔다. boardCli 가 붙이는 --file 은 있는지만 보고 뺀다
const guided = (stdout: unknown): string[][] =>
  [...String(stdout).matchAll(/`node <플러그인 폴더>\/extensions\/work-board\/bin\/board\.ts (.+?) --file "[^"]+board\.json"`/g)].map(([, args]) => args.match(/<[^>]+>|\S+/g)!)

describe("넘겨받은 기능을 원래 맥으로 되돌릴 때 하던 변경을 push 한다", () => {
  test("항목에 브랜치가 다른 worker 가 함께 있으면 그 브랜치의 변경도 push 하고 요약에 브랜치 이름을 적는다", async () => {
    const w = await handedOver()
    const wtFollow = join(w.root, "wt-follow")
    gitIn(w, w.b.repo, "worktree", "add", "-q", "-b", "feat/x-follow", wtFollow, "feat/x")
    ok(await boardCli(w.b, "worker-add", "issue-7", "follow", "--worktree", "wt-follow", "--branch", "feat/x-follow"))
    writeFileSync(join(w.wtB, "unfinished.txt"), "구현 worker 가 하던 일\n")
    writeFileSync(join(wtFollow, "follow.txt"), "후속 worker 가 하던 일\n")
    const back = await giveBack(w)
    ok(back)
    assert.equal(
      String(back.stdout)
        .split("\n")
        .filter((line) => line.startsWith("HANDOFF-WIP ")).length,
      2,
      String(back.stdout),
    )
    assert.equal(remoteLog(w), "wip: issue-7 원래 맥으로 되돌림")
    assert.match(gitIn(w, w.a.repo, "ls-remote", "origin", "refs/heads/feat/x-follow"), /refs\/heads\/feat\/x-follow/, "다른 브랜치도 GitHub 에 있다")
    assert.equal(gitIn(w, wtFollow, "status", "--porcelain"), "", "커밋하지 않은 변경이 남지 않는다")
    // 보드는 나중에 더한 worker 의 브랜치를 항목의 대표 브랜치로 둔다. 인계 메시지는 대표 브랜치를 전하고 나머지는 요약에 적는다
    const request = rawBox(w).messages.at(-1)!.body
    assert.match(request, /^branch: feat\/x-follow$/m)
    assert.match(request, /사용자 요청으로 맥으로 가져온다\. 함께 push 한 브랜치: feat\/x\.$/)
  })

  test("함께 push 한 브랜치 이름이 요약 길이를 넘으면 들어가는 만큼과 나머지 수를 적고, 되돌린 쪽에는 모두 낸다", async () => {
    const w = await handedOver()
    const names = Array.from({ length: 12 }, (_, i) => `feat/x-follow-with-a-rather-long-branch-name-${String(i).padStart(2, "0")}`)
    for (const [i, name] of names.entries()) {
      gitIn(w, w.b.repo, "branch", name, "feat/x")
      ok(await boardCli(w.b, "worker-add", "issue-7", "follow", "--worktree", `gone-${i}`, "--branch", name))
    }
    // 마지막에 더한 줄의 브랜치가 항목의 대표 브랜치다
    const others = ["feat/x", ...names.slice(0, -1)]
    const back = await giveBack(w)
    ok(back)
    const [, summary, listed, rest] = /^(사용자 요청으로 맥으로 가져온다\. 함께 push 한 브랜치: (.+) 외 (\d+)개\.)$/m.exec(rawBox(w).messages.at(-1)!.body)!
    const told = listed.split(", ")
    assert.deepEqual(told, others.slice(0, told.length))
    assert.equal(told.length + Number(rest), others.length)
    assert.ok([...summary].length <= SUMMARY_MAX && [...summary].length + names[0].length + 2 > SUMMARY_MAX, "하나 더 적을 자리가 없을 때까지 적는다")
    assert.ok(
      String(back.stdout)
        .split("\n")
        .includes(`HANDOFF-PUSHED issue-7 ${others.join(", ")}`),
      String(back.stdout),
    )
  })

  test("함께 push 한 브랜치 이름에 비공개 낱말이 있으면 그 이름만 요약에서 빼고 수로 적는다", async () => {
    const w = await handedOver()
    for (const name of ["feat/secretword", "feat/x-last"]) {
      gitIn(w, w.b.repo, "branch", name, "feat/x")
      // 이미 GitHub 에 있는 이름은 push 를 막지 않는다
      gitIn(w, w.b.repo, "push", "-q", "origin", `refs/heads/${name}:refs/heads/${name}`)
      ok(await boardCli(w.b, "worker-add", "issue-7", "follow", "--worktree", `gone-${name.slice(5)}`, "--branch", name))
    }
    ok(await giveBack(w))
    assert.match(rawBox(w).messages.at(-1)!.body, /함께 push 한 브랜치: feat\/x 외 1개\.$/)
  })

  test("워크트리는 깨끗하고 push 하지 않은 커밋만 있으면 진행 중 커밋 없이 그 커밋을 push 하고 되돌린다", async () => {
    const w = await handedOver()
    gitIn(w, w.wtB, "commit", "-q", "--allow-empty", "-m", "home work")
    const back = await giveBack(w)
    ok(back)
    assert.doesNotMatch(String(back.stdout), /HANDOFF-WIP/)
    assert.match(String(back.stdout), /^HANDOFF-SENT issue-7 ho-\S+ mac-a$/m)
    assert.equal(remoteLog(w), "home work")
  })

  test("worker 가 이미 커밋해 둔 push 전 커밋도 비공개 낱말 검사에 걸리면 push 하지 않는다", async () => {
    const w = await handedOver()
    writeFileSync(join(w.wtB, "config.txt"), "secretword 설정\n")
    gitIn(w, w.wtB, "add", "-A")
    gitIn(w, w.wtB, "commit", "-q", "--no-verify", "-m", "worker commit")
    const back = await giveBack(w)
    assert.equal(back.status, 1)
    assert.match(String(back.stdout), /^HANDOFF-RETURN-FAILED issue-7 ho-\S+ 진행 중 변경이 비공개 낱말 검사에 걸려 push 하지 않았다: /m)
    assert.doesNotMatch(String(back.stdout), /브랜치 이름을 바꾸고/, "이름이 걸리지 않았으면 이름을 바꾸라고 하지 않는다")
    assert.equal(remoteLog(w), "work", "워크트리가 깨끗해도 걸린 커밋은 GitHub 에 올리지 않는다")
    assert.match(rawBox(w).messages.at(-1)!.body, /^reason: private-words$/m)
    assert.doesNotMatch(rawBox(w).messages.at(-1)!.body, /secretword|config\.txt/)
  })

  test("처음 push 하는 브랜치 이름이 비공개 낱말 검사에 걸리면 push 하지 않고 넘긴 맥에 이름을 보내지 않는다", async () => {
    const w = await handedOver()
    gitIn(w, w.b.repo, "branch", "feat/secretword", "feat/x")
    for (const [worktree, branch] of [
      ["gone", "feat/secretword"],
      ["wt-b", "feat/x"],
    ])
      ok(await boardCli(w.b, "worker-add", "issue-7", "follow", "--worktree", worktree, "--branch", branch))
    const back = await giveBack(w)
    assert.equal(back.status, 1)
    assert.match(String(back.stdout), /^HANDOFF-RETURN-FAILED issue-7 ho-\S+ 진행 중 변경이 비공개 낱말 검사에 걸려 push 하지 않았다: 브랜치 이름 feat\/\*\*\*/m)
    const commands = guided(back.stdout)
    assert.match(String(back.stdout), /보드에서 그 브랜치를 쓴 worker 줄도 새 이름으로 고친 뒤 다시 부른다/)
    assert.doesNotMatch(String(back.stdout), /secretword/)
    assert.equal(gitIn(w, w.a.repo, "ls-remote", "origin", "refs/heads/feat/secretword").trim(), "")
    assert.match(rawBox(w).messages.at(-1)!.body, /^reason: private-words$/m)
    assert.doesNotMatch(rawBox(w).messages.at(-1)!.body, /secretword/)

    assert.deepEqual(commands.at(-1), ["set", "issue-7", "--branch", "feat/x"], "worker-add 가 바꾸는 대표 브랜치를 되돌릴 이름을 적는다")

    // 안내대로 이름과 worker 줄을 함께 고치면 그 작업이 새 이름으로 올라가고, 대표 브랜치는 그대로 원래 맥에 전해진다
    gitIn(w, w.b.repo, "branch", "-m", "feat/secretword", "feat/renamed")
    const values = { "<역할>": "follow", "<그 줄의 워크트리>": "gone", "<새 이름>": "feat/renamed" }
    for (const command of commands) ok(await boardCli(w.b, ...command.map((word) => values[word as keyof typeof values] ?? word)))
    ok(await giveBack(w))
    assert.match(gitIn(w, w.a.repo, "ls-remote", "origin", "refs/heads/feat/renamed"), /refs\/heads\/feat\/renamed/)
    assert.match(rawBox(w).messages.at(-1)!.body, /^branch: feat\/x$/m)
    assert.match(rawBox(w).messages.at(-1)!.body, /함께 push 한 브랜치: feat\/renamed\.$/)
  })

  test("대표 브랜치 이름이 걸리면 보드의 브랜치 칸을 고치는 명령을 안내하고, 따라 하면 하던 일이 새 이름으로 간다", async () => {
    const w = await handedOver()
    gitIn(w, w.wtB, "checkout", "-q", "-b", "feat/secretword")
    ok(await boardCli(w.b, "worker-add", "issue-7", "impl", "--worktree", "wt-b", "--branch", "feat/secretword"))
    writeFileSync(join(w.wtB, "half.txt"), "하던 일\n")
    const back = await giveBack(w)
    assert.equal(back.status, 1)
    assert.match(String(back.stdout), /브랜치 이름을 바꾸고 보드의 브랜치 칸도 새 이름으로 고친 뒤 다시 부른다/)
    assert.doesNotMatch(String(back.stdout), /secretword/)
    gitIn(w, w.wtB, "branch", "-m", "feat/secretword", "feat/renamed")
    for (const command of guided(back.stdout)) ok(await boardCli(w.b, ...command.map((word) => (word === "<새 이름>" ? "feat/renamed" : word))))
    ok(await giveBack(w))
    gitIn(w, w.a.repo, "fetch", "-q", "origin", "feat/renamed")
    assert.equal(gitIn(w, w.a.repo, "log", "-1", "--format=%s", "FETCH_HEAD").trim(), "wip: issue-7 원래 맥으로 되돌림")
    assert.match(rawBox(w).messages.at(-1)!.body, /^branch: feat\/renamed$/m)
    assert.doesNotMatch(rawBox(w).messages.at(-1)!.body, /secretword/)
  })

  test("이름이 걸린 안내에서 이미 GitHub 에 있는 대표 브랜치 이름에 비공개 낱말이 있으면 그 이름은 채울 자리로 적는다", async () => {
    const w = await handedOver()
    gitIn(w, w.b.repo, "branch", "feat/secretword-main", "feat/x")
    gitIn(w, w.b.repo, "push", "-q", "origin", "refs/heads/feat/secretword-main:refs/heads/feat/secretword-main")
    gitIn(w, w.b.repo, "branch", "feat/secretword", "feat/x")
    ok(await boardCli(w.b, "worker-add", "issue-7", "follow", "--worktree", "gone", "--branch", "feat/secretword"))
    ok(await boardCli(w.b, "worker-end", "issue-7", "done", "--worktree", "gone"))
    ok(await boardCli(w.b, "set", "issue-7", "--branch", "feat/secretword-main"))
    const back = await giveBack(w)
    assert.equal(back.status, 1)
    assert.deepEqual(guided(back.stdout).at(-1), ["set", "issue-7", "--branch", "<원래 대표 브랜치>"])
    assert.doesNotMatch(String(back.stdout), /secretword/)
  })

  test("push 가 거절되면 되돌리지 않고 넘긴 맥에 push 실패를 알리며, 준비 표시는 남긴다", async () => {
    const w = await handedOver()
    // 그 사이 GitHub 브랜치에 다른 커밋이 올라가 이 워크트리의 push 가 거절된다
    gitIn(w, w.worktree, "commit", "-q", "--allow-empty", "-m", "other")
    gitIn(w, w.worktree, "push", "-q", "origin", "feat/x")
    writeFileSync(join(w.wtB, "half.txt"), "하던 일\n")
    const back = await giveBack(w)
    assert.equal(back.status, 1)
    assert.match(String(back.stdout), /^HANDOFF-RETURN-FAILED issue-7 ho-\S+ /m)
    assert.equal(remoteLog(w), "other", "GitHub 브랜치는 그대로다")
    const notice = rawBox(w).messages.at(-1)!
    assert.match(notice.subject, /^\[orch 되돌림 실패\] ho-/)
    assert.match(notice.body, /^reason: push$/m)
    assert.equal(readRecords(w.b.repo).find((r) => r.role === "send")?.state, "preparing")
    // 다음 --sync 가 같은 이유로 다시 실패해도 넘긴 맥에는 한 번만 알린다
    const count = rawBox(w).messages.length
    assert.equal((await giveBack(w)).status, 1)
    assert.equal(rawBox(w).messages.length, count, "같은 실패 이유를 다시 보내지 않는다")
  })

  test("진행 중 변경이 비공개 낱말 검사에 걸리면 push 하지 않고 넘긴 맥에 걸렸다는 사실만 알린다", async () => {
    const w = await handedOver()
    writeFileSync(join(w.wtB, "half.txt"), "secretword 설정\n")
    const back = await giveBack(w)
    assert.equal(back.status, 1)
    assert.match(String(back.stdout), /^HANDOFF-RETURN-FAILED issue-7 ho-\S+ 진행 중 변경이 비공개 낱말 검사에 걸려 push 하지 않았다: /m)
    assert.equal(remoteLog(w), "work", "GitHub 브랜치는 그대로다")
    assert.equal(readFileSync(join(w.wtB, "half.txt"), "utf8"), "secretword 설정\n", "워크트리의 변경은 그대로 둔다")
    const notice = rawBox(w).messages.at(-1)!
    assert.match(notice.subject, /^\[orch 되돌림 실패\] ho-/)
    assert.doesNotMatch(notice.body, /secretword|half\.txt/, "걸린 글과 파일 이름은 보내지 않는다")
    assert.equal(readRecords(w.b.repo).find((r) => r.role === "send")?.state, "preparing", "준비 표시가 남아 루프가 멈춘 worker 를 되살리지 않는다")
    const told = await syncA(w)
    assert.match(String(told.stdout), /^HANDOFF-RETURN-FAILED feat-a ho-\S+ mac-b 가 되돌리지 못했다: 진행 중 변경이 비공개 낱말 검사에 걸려 push 하지 않았다/m)
    // 걸린 글을 고친 뒤 같은 명령을 다시 부르면 이어 간다
    writeFileSync(join(w.wtB, "half.txt"), "고친 설정\n")
    const again = await giveBack(w)
    ok(again)
    assert.match(String(again.stdout), /^HANDOFF-SENT issue-7 /m)
  })

  test("사람 없는 인스턴스에 비공개 낱말 목록이 없으면 worker 를 멈추지 않고 push 와 인계도 하지 않는다", async () => {
    const w = await handedOver()
    writeFileSync(join(w.wtB, "half.txt"), "하던 일\n")
    pullAsked(w)
    const back = await handoff({ ...w.b, env: { ...w.b.env, ORCH_PRIVATE_WORDS: join(w.root, "no-words.txt") } }, "issue-7", "--return")
    assert.equal(back.status, 1)
    assert.match(String(back.stdout), /^HANDOFF-RETURN-FAILED issue-7 ho-\S+ 비공개 낱말 목록이 없어 push 하지 않았다$/m)
    assert.equal(rawBox(w).closed, undefined)
    assert.equal(remoteLog(w), "work")
    assert.match(rawBox(w).messages.at(-1)!.subject, /^\[orch 되돌림 실패\] /)
  })
})

// 맞는 git 명령만 실패로 답한다. 나머지는 메모리 git 이 답한다
function failGit(t: TestContext, w: Awaited<ReturnType<typeof handedOver>>, matches: (args: string[]) => boolean): void {
  const run = w.git.run
  t.mock.method(w.git, "run", function (this: typeof w.git, args: string[], call?: Parameters<typeof run>[1]) {
    return matches(args) ? { code: 128, stdout: "", stderr: "fatal: 가짜 실패\n" } : run.call(this, args, call)
  })
}

describe("하던 변경을 읽거나 커밋하지 못하면 push 와 인계를 하지 않는다", () => {
  const cases: Array<{ name: string; fails: (args: string[]) => boolean }> = [
    { name: "워크트리 상태", fails: (args) => args.includes("status") },
    { name: "스테이징한 파일 이름", fails: (args) => args.includes("--cached") && args.includes("--name-only") },
    { name: "스테이징한 차이", fails: (args) => args.includes("--cached") && args.includes("-U0") },
    { name: "진행 중 커밋", fails: (args) => args.includes("commit") },
    { name: "push 할 커밋의 메시지", fails: (args) => args.includes("log") && args.includes("--format=%B") },
    { name: "push 할 커밋의 파일 이름", fails: (args) => args.includes("log") && args.includes("--name-only") },
    { name: "push 할 커밋의 차이", fails: (args) => args.includes("log") && args.includes("-p") },
  ]
  for (const { name, fails } of cases)
    test(name, async (t) => {
      const w = await handedOver()
      writeFileSync(join(w.wtB, "half.txt"), "하던 일\n")
      failGit(t, w, (args) => fails(args) && !args.includes(w.a.repo))
      const back = await giveBack(w)
      assert.equal(back.status, 1, String(back.stderr))
      assert.match(String(back.stdout), /^HANDOFF-RETURN-FAILED issue-7 ho-\S+ /m)
      assert.match(rawBox(w).messages.at(-1)!.body, /^reason: commit$/m)
      assert.equal(readFileSync(join(w.wtB, "half.txt"), "utf8"), "하던 일\n")
      assert.equal(readRecords(w.b.repo).find((r) => r.role === "receive")?.pullDoneAt, undefined)
      t.mock.restoreAll()
      assert.equal(remoteLog(w), "work")
    })

  test("워크트리 목록을 읽지 못하면 워크트리가 없는 브랜치로 보지 않는다", async (t) => {
    const w = await handedOver()
    writeFileSync(join(w.wtB, "half.txt"), "하던 일\n")
    failGit(t, w, (args) => args.includes("worktree") && args.includes("list"))
    const back = await giveBack(w)
    assert.equal(back.status, 1)
    assert.match(String(back.stdout), /^HANDOFF-REFUSED 워크트리 목록을 읽지 못했다: fatal/m)
    t.mock.restoreAll()
    ok(await giveBack(w))
    assert.equal(remoteLog(w), "wip: issue-7 원래 맥으로 되돌림")
  })
})

test("워크트리를 지운 브랜치에 push 하지 않은 커밋이 있으면 그 브랜치의 커밋을 push 한다", async () => {
  const w = await handedOver()
  gitIn(w, w.wtB, "commit", "-q", "--allow-empty", "-m", "home work")
  gitIn(w, w.b.repo, "worktree", "remove", "--force", w.wtB)
  gitIn(w, w.b.repo, "commit", "-q", "--allow-empty", "-m", "다른 일")
  ok(await giveBack(w))
  assert.equal(remoteLog(w), "home work")
})

test("이미 GitHub 에 있는 커밋은 원격 추적 브랜치가 없어도 비공개 낱말 검사로 되돌림을 막지 않는다", async () => {
  const w = await handedOver()
  writeFileSync(join(w.wtB, "config.txt"), "secretword 설정\n")
  gitIn(w, w.wtB, "add", "-A")
  gitIn(w, w.wtB, "commit", "-q", "--no-verify", "-m", "올린 커밋")
  gitIn(w, w.wtB, "push", "-q", "origin", "feat/x")
  gitIn(w, w.b.repo, "update-ref", "-d", "refs/remotes/origin/feat/x")
  gitIn(w, w.wtB, "commit", "-q", "--allow-empty", "-m", "home work")
  ok(await giveBack(w))
  assert.equal(remoteLog(w), "home work")
})

test("사람이 있는 인스턴스는 비공개 낱말 목록이 없어도 되돌린다", async () => {
  const w = await handedOver()
  writeFileSync(w.b.env.ORCH_MACHINE_CONFIG!, JSON.stringify({ machine: {} }))
  pullAsked(w)
  ok(await handoff({ ...w.b, env: { ...w.b.env, ORCH_PRIVATE_WORDS: join(w.root, "no-words.txt") } }, "issue-7", "--return"))
})
