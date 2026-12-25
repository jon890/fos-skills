// orch 저장소의 PR 을 gh pr merge 로 직접 머지하는 호출을 hook 이 거부하는지 본다.
// hook 의 main 을 이 프로세스에서 부르고 stdin 대신 입력 글을 넘긴다. 저장소 위치와 origin 을 묻는 git 은 가짜가 답하고, gh 는 부르지 않는다.

import assert from "node:assert/strict"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test, type TestContext } from "node:test"
import { tempDir } from "../../../modules/testkit/temp.ts"
import type { RunOptions, Runner } from "../scripts/lib/proc.ts"
import { inProcess } from "../tests/helpers/in-process.ts"
import { linkedWorktree, repoRunner } from "../tests/helpers/repo-git.ts"
import { main } from "./block-direct-merge.ts"

const ORIGIN = "git@github.test:Team/App.git"

describe("block-direct-merge", () => {
  function makeRepo(t: TestContext, orch = true): string {
    const repo = tempDir("direct-merge-hook-", t)
    mkdirSync(join(repo, ".git"))
    if (orch) mkdirSync(join(repo, ".orch"))
    return repo
  }

  async function verdict(command: string, cwd: string, { origin = ORIGIN, tool = "Bash" }: { origin?: string | null; tool?: string } = {}) {
    const runner = (argv: string[], opts: RunOptions, refuse: Runner) => {
      if (!argv.join(" ").endsWith("remote get-url origin")) return repoRunner(argv, opts, refuse)
      return origin === null ? { code: 2, stdout: "", stderr: "error: No such remote", timedOut: false } : { code: 0, stdout: `${origin}\n`, stderr: "", timedOut: false }
    }
    const input = JSON.stringify({ tool_name: tool, tool_input: { command }, cwd })
    const done = await inProcess(() => main(() => input), { cwd, env: { ORCH_DIR: undefined }, runner })
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(done.spawned, [])
    if (!done.stdout.trim()) return { decision: "pass", reason: "" }
    const out = JSON.parse(done.stdout).hookSpecificOutput
    return { decision: out.permissionDecision as string, reason: out.permissionDecisionReason as string }
  }

  test("CI 를 셸 반복문으로 기다린 뒤 머지하면 거부하고 머지 큐를 안내한다", async (t) => {
    const command = [
      "for i in $(seq 1 30); do",
      "  state=$(gh pr checks 407 | grep -c pending)",
      '  [ "$state" = 0 ] && break',
      "  sleep 20",
      "done",
      "gh pr checks 407 | grep -q fail || gh pr merge 407 --merge",
    ].join("\n")
    const got = await verdict(command, makeRepo(t))
    assert.equal(got.decision, "deny")
    assert.match(got.reason, /orch queue merge <PR 번호>/)
    assert.match(got.reason, /orch worker report --ready/)
  })

  test("셸 제어문, 환경 변수, 전역 옵션으로 감싼 직접 머지도 거부한다", async (t) => {
    const repo = makeRepo(t)
    for (const command of [
      "gh pr merge",
      "gh pr merge 12 --squash --delete-branch",
      "gh pr merge 12 --auto --merge",
      'gh pr merge "$PR" --merge',
      "gh pr merge 12 # --help",
      "if gh pr checks 12; then gh pr merge 12; fi",
      "while ! gh pr merge 12; do sleep 5; done",
      "for p in 1 2; do gh pr merge $p; done",
      "(gh pr merge 12)",
      "{ gh pr merge 12; }",
      "GH_HOST=github.test /opt/homebrew/bin/gh pr merge 12",
      "env -u GH_DEBUG gh pr merge 12",
      "env --unset GH_DEBUG -C . A=1 gh pr merge 12",
      "env --unset=GH_DEBUG gh pr merge 12",
      "exec -a merge gh pr merge 12",
      "gh pr -R team/app merge 12",
      "gh pr merge 12 --repo=github.test/team/app",
      "gh pr merge https://github.test/team/app/pull/12",
      'gh pr merge 12 -R "$REPO"',
    ])
      assert.equal((await verdict(command, repo)).decision, "deny", command)
  })

  test("주석의 아포스트로피와 heredoc 이 아닌 << 뒤의 직접 머지도 거부한다", async (t) => {
    const repo = makeRepo(t)
    for (const command of ["# don't wait\ngh pr merge 12\necho 'ok'", "echo 'a << b'\ngh pr merge 12", "cat <<'EOF'\n본문 \\\nEOF\ngh pr merge 12"])
      assert.equal((await verdict(command, repo)).decision, "deny", command)
    assert.equal((await verdict("cat <<'EOF-1'\ngh pr merge 12\nEOF-1", repo)).decision, "pass")
  })

  test("머지 큐, 조회, 머지하지 않는 옵션, 글 속의 문구는 통과한다", async (t) => {
    const repo = makeRepo(t)
    for (const command of [
      "orch queue merge 12",
      "gh pr view 12 --json state",
      "gh pr merge --help",
      "gh pr merge 12 --disable-auto",
      "echo gh pr merge 12",
      "git commit -m 'gh pr merge 를 막는다'",
      "cat <<'EOF'\ngh pr merge 12\nEOF",
      "# gh pr merge 12",
      'rg "gh pr merge" skills/orch',
    ])
      assert.equal((await verdict(command, repo)).decision, "pass", command)
  })

  test(".orch 가 없는 저장소와 저장소 밖에서는 통과한다", async (t) => {
    assert.equal((await verdict("gh pr merge 12", makeRepo(t, false))).decision, "pass")
    assert.equal((await verdict("gh pr merge 12", tempDir("direct-merge-outside-", t))).decision, "pass")
  })

  test("다른 저장소를 가리킨 머지는 통과하고, origin 을 읽지 못해도 통과한다", async (t) => {
    const repo = makeRepo(t)
    assert.equal((await verdict("gh pr merge 12 -R other/app", repo)).decision, "pass")
    assert.equal((await verdict("gh pr merge https://github.test/other/app/pull/12", repo)).decision, "pass")
    assert.equal((await verdict("gh pr merge 12 -R team/app", repo, { origin: null })).decision, "pass")
    assert.equal((await verdict("gh pr merge 12 -R team/app", repo, { origin: "https://github.test/team/app" })).decision, "deny")
  })

  test("커밋 본문 같은 옵션 값은 머지할 PR 이나 옵션으로 읽지 않는다", async (t) => {
    const repo = makeRepo(t)
    const other = "https://github.test/other/app/pull/34"
    for (const command of [
      `gh pr merge 12 --squash --body ${other}`,
      `gh pr merge --body ${other} 12`,
      `gh pr merge 12 -sb ${other}`,
      `gh pr merge 12 --subject=${other}`,
      "gh pr merge 12 -t --help",
      "gh pr merge 12 -dR team/app",
    ])
      assert.equal((await verdict(command, repo)).decision, "deny", command)
    assert.equal((await verdict(`gh pr merge --body 본문 ${other}`, repo)).decision, "pass")
  })

  test("리다이렉션의 연산자와 대상 파일은 인자로 읽지 않는다", async (t) => {
    const repo = makeRepo(t)
    const plain = makeRepo(t, false)
    for (const command of [
      "gh >merge.log pr merge 12",
      "gh > merge.log pr merge 12",
      "gh 2>&1 pr merge 12",
      "gh &>merge.log pr merge 12",
      'gh pr 2>>"merge log" merge 12',
      "gh pr merge 12 > --help",
      "gh pr merge 12 >--help 2>&1",
      "gh pr merge 12 &> --help",
      "gh pr merge 12 < /dev/null | tail -3",
      ">merge.log gh pr merge 12",
      `cd >/dev/null ${repo} && gh pr merge 12`,
    ])
      assert.equal((await verdict(command, repo)).decision, "deny", command)
    for (const command of ["gh pr merge --help > merge.log", "gh pr view 12 > merge", `cd ${plain} >/dev/null 2>&1 && gh pr merge 12`])
      assert.equal((await verdict(command, repo)).decision, "pass", command)
    assert.equal((await verdict("gh pr merge 12 --body 'a > b' --repo other/app", repo)).decision, "pass")
  })

  test("앞선 cd 를 따라가 그 폴더의 저장소로 정하고, 대상을 모르면 세션 폴더로 본다", async (t) => {
    const orch = makeRepo(t)
    const plain = makeRepo(t, false)
    assert.equal((await verdict(`cd ${plain} && gh pr merge 12`, orch)).decision, "pass")
    assert.equal((await verdict(`cd ${orch} && gh pr merge 12`, plain)).decision, "deny")
    assert.equal((await verdict('cd "$REPO" && gh pr merge 12', orch)).decision, "deny")
    assert.equal((await verdict('cd "$REPO" && gh pr merge 12', plain)).decision, "pass")
  })

  test("cd 의 옵션과 -- 는 폴더로 읽지 않는다", async (t) => {
    const orch = makeRepo(t)
    const plain = makeRepo(t, false)
    for (const cd of ["cd --", "cd -P", "cd -L --", "cd -Pe"]) {
      assert.equal((await verdict(`${cd} ${orch} && gh pr merge 12`, orch)).decision, "deny", cd)
      assert.equal((await verdict(`${cd} ${orch} && gh pr merge 12`, plain)).decision, "deny", cd)
      assert.equal((await verdict(`${cd} ${plain} && gh pr merge 12`, orch)).decision, "pass", cd)
    }
  })

  test("괄호 안이나 파이프, & 에 물린 cd 는 바깥 명령의 폴더를 바꾸지 않는다", async (t) => {
    const orch = makeRepo(t)
    const plain = makeRepo(t, false)
    for (const command of [
      `(cd ${plain} && pwd); gh pr merge 12`,
      `(cd ${plain}); gh pr merge 12`,
      `((cd ${plain}; pwd); pwd); gh pr merge 12`,
      `top=$(cd ${plain} && pwd); gh pr merge 12`,
      `cd ${plain} | cat; gh pr merge 12`,
      `cd ${plain} & gh pr merge 12`,
      `(cd ${plain}; (cd ${orch}; gh pr merge 12))`,
    ])
      assert.equal((await verdict(command, orch)).decision, "deny", command)
    for (const command of [`(cd ${plain} && gh pr merge 12)`, `(cd ${plain} && (cd ${orch}; pwd) && gh pr merge 12)`]) assert.equal((await verdict(command, orch)).decision, "pass", command)
  })

  test("cd 가 돌지 않거나 실패할 수 있으면 원래 폴더도 함께 본다", async (t) => {
    const orch = makeRepo(t)
    const plain = makeRepo(t, false)
    for (const command of [
      `false && cd ${plain}; gh pr merge 12`,
      "cd /missing || gh pr merge 12",
      `cd ${plain}; gh pr merge 12`,
      `cd ${plain} && make; gh pr merge 12`,
      `true || cd ${plain} && gh pr merge 12`,
      `cd ${plain} || cd /missing && gh pr merge 12`,
    ])
      assert.equal((await verdict(command, orch)).decision, "deny", command)
    for (const command of [`cd ${plain} && make | cat && gh pr merge 12`, `false && cd ${plain} && gh pr merge 12`]) assert.equal((await verdict(command, orch)).decision, "pass", command)
    assert.match((await verdict(`cd ${plain}; gh pr merge 12`, orch)).reason, /cd <경로> && gh pr merge/)
  })

  test("env -C 로 감싼 머지는 그 폴더의 저장소로 정하고 뒤 명령에는 적용하지 않는다", async (t) => {
    const orch = makeRepo(t)
    const plain = makeRepo(t, false)
    mkdirSync(join(orch, "sub"))
    for (const flag of ["-C ", "-C", "--chdir ", "--chdir="]) {
      assert.equal((await verdict(`env ${flag}${orch} gh pr merge 12`, plain)).decision, "deny", flag)
      assert.equal((await verdict(`env -u GH_DEBUG ${flag}${plain} A=1 gh pr merge 12`, orch)).decision, "pass", flag)
      assert.equal((await verdict(`env ${flag}"$REPO" gh pr merge 12`, orch)).decision, "deny", flag)
      assert.equal((await verdict(`env ${flag}"$REPO" gh pr merge 12`, plain)).decision, "pass", flag)
    }
    assert.equal((await verdict(`env -C ${plain} make && gh pr merge 12`, orch)).decision, "deny")
    assert.equal((await verdict(`env -C ${orch} make && gh pr merge 12`, plain)).decision, "pass")
    assert.equal((await verdict(`cd ${orch} && env -C sub gh pr merge 12`, plain)).decision, "deny")
  })

  test("다른 저장소를 가리키는 링크 폴더를 함께 써도 폴더마다 제 저장소로 정한다", async (t) => {
    const [repo, plain] = [makeRepo(t), makeRepo(t, false)]
    mkdirSync(join(plain, "sub"))
    mkdirSync(join(repo, "backend"))
    symlinkSync(join(plain, "sub"), join(repo, "plink"))
    symlinkSync(plain, join(repo, "ptop"))
    symlinkSync(join(repo, "backend"), join(plain, "link"))
    symlinkSync(repo, join(plain, "rtop"))
    for (const [command, cwd, decision] of [
      ["cd plink; gh pr merge 3", repo, "deny"],
      ["cd plink && gh pr merge 3 && cd .. && gh pr merge 4", repo, "deny"],
      ["cd ptop; gh pr merge 3", repo, "deny"],
      ["cd ptop && gh pr merge 3 && cd .. && gh pr merge 4", repo, "deny"],
      ["cd link && gh pr merge 3", plain, "deny"],
      ["gh pr merge 3; cd link; gh pr merge 4", plain, "deny"],
      ["gh pr merge 3; cd rtop; gh pr merge 4", plain, "deny"],
      ["cd plink && gh pr merge 3", repo, "pass"],
      ["gh pr merge 3 --repo a/b; cd plink && gh pr merge 4", repo, "pass"],
      ["cd ptop && gh pr merge 3", repo, "pass"],
      // 링크가 없는 폴더
      ["cd backend; gh pr merge 3", repo, "deny"],
      ["cd backend && gh pr merge 3 && cd .. && gh pr merge 4", repo, "deny"],
      ["cd sub; gh pr merge 3; cd ..; gh pr merge 4", plain, "pass"],
    ])
      assert.equal((await verdict(command, cwd)).decision, decision, command)
  })

  test("git 이 들어갈 수 없는 곳을 먼저 봐도 저장소의 머지를 거부한다", async (t) => {
    const repo = makeRepo(t)
    writeFileSync(join(repo, "file.txt"), "")
    symlinkSync(join(repo, "none"), join(repo, "dangling"))
    for (const target of ["file.txt", "dangling", "none"]) {
      assert.equal((await verdict(`cd ${target}; gh pr merge 3`, repo)).decision, "deny", target)
      assert.equal((await verdict(`gh pr merge 3 --repo a/b; cd ${target} && gh pr merge 4`, repo)).decision, "pass", target)
    }
  })

  test("orch 저장소에 연결된 워크트리에서도 거부한다", async (t) => {
    const repo = makeRepo(t)
    const worktree = join(repo, "worktrees", "app", "fix")
    linkedWorktree(repo, worktree)
    assert.equal((await verdict("gh pr merge 12", worktree)).decision, "deny")
  })

  test("다른 도구와 읽지 못한 입력은 통과한다", async (t) => {
    const repo = makeRepo(t)
    assert.equal((await verdict("gh pr merge 12", repo, { tool: "Read" })).decision, "pass")
    const broken = await inProcess(() => main(() => "not json"), { cwd: repo, runner: repoRunner })
    assert.deepEqual([broken.code, broken.stdout], [0, ""])
  })
})
