import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe } from "node:test"
import { withCleanupGitHub } from "../../tests/fixtures/cleanup-github.ts"
import { branches, fx, git, inWorld, runSweep, save, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { orphanGit } from "../../tests/fixtures/orphan-git.ts"
import { ageOrphans, orphanConfig } from "../../tests/fixtures/temp-worktrees.ts"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { deletable, GRACE_MS, loadEntries, updateEntries, type Judged } from "../lib/cleanup/orphan-record.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
import { merged } from "./steps/prs.ts"

const scenarios = [
  { name: "들여쓰기가 다른 변경", local: "  return 1", remote: "    return 1", otherBlock: false, same: false },
  { name: "반복된 블록에서 고친 위치가 다른 변경", local: "    return 1", remote: "    return 1", otherBlock: true, same: false },
  { name: "커밋 해시만 다른 같은 변경", local: "    return 1", remote: "    return 1", otherBlock: false, same: true },
]

function commitLines(rows: readonly string[]): void {
  writeFileSync(join(fx.repo, "example.py"), rows.join("\n") + "\n")
  git("-C", fx.repo, "add", "example.py")
  git("-C", fx.repo, "commit", "-q", "-m", "반환값을 바꾼다")
}

function diverge(branch: string, scenario: (typeof scenarios)[number]): void {
  const block = ["def example():", "    # 시작", "    # 반환값", "    return 0", "    # 끝", "    # 여백", ""]
  const initial = [...block, ...block]
  commitLines(initial)
  git("-C", fx.repo, "checkout", "-q", "-b", branch)
  commitLines(initial.with(scenario.otherBlock ? block.length + 3 : 3, scenario.local))
  git("-C", fx.repo, "checkout", "-q", "main")
  git("-C", fx.repo, "commit", "-q", "--allow-empty", "-m", "기준 브랜치에서 별도로 한 작업")
  commitLines(initial.with(3, scenario.remote))
  git("-C", fx.repo, "push", "-q", "origin", "main")
  const tip = git("-C", fx.repo, "rev-parse", branch)
  if (scenario.otherBlock) {
    // 실제 cherry 는 반복된 블록에서 고친 위치의 차이를 놓친다. Git 대역에서 그 응답만 재현한다.
    const run = fx.git.run.bind(fx.git)
    const names = new Set([branch, `refs/heads/${branch}`])
    fx.git.run = (args, call) => (args.includes("cherry") && names.has(args.at(-1) ?? "") ? { code: 0, stdout: `- ${tip}\n`, stderr: "", timedOut: false } : run(args, call))
  }
  assert.equal(git("-C", fx.repo, "cherry", "origin/main", branch), `- ${tip}`)
}

describe("자동 정리의 같은 변경 판정", () => {
  beforeEach(() => {
    orphanGit(fx.git)
    fx.answers.set(join(fx.bin, "docker"), () => ({ code: 0, stdout: "", stderr: "", timedOut: false }))
  })

  for (const collision of ["로컬 브랜치", "기준 브랜치"] as const) {
    test(`${collision}와 같은 이름의 태그가 이미 기준에 들어간 것처럼 보여도 남은 커밋을 알린다`, async () => {
      const branch = "local-only"
      const path = worktree(branch)
      git("-C", fx.repo, "push", "-q", "origin", "--delete", branch)
      git("-C", fx.repo, "worktree", "remove", path)
      const tag = collision === "로컬 브랜치" ? branch : "origin/main"
      const tagTip = collision === "로컬 브랜치" ? "refs/remotes/origin/main" : `refs/heads/${branch}`
      git("-C", fx.repo, "update-ref", `refs/tags/${tag}`, tagTip)
      assert.equal(git("-C", fx.repo, "cherry", "origin/main", branch), "", "짧은 이름으로 비교하면 기준에 없는 커밋을 놓친다")

      save()
      const result = await inWorld(() => withCleanupGitHub(fx.env, async () => merged(fx.repo, branch, "main")))
      await runSweep(["--orphans", "--apply"])
      const entry = inWorld(() => loadEntries(fx.repo)[`branch:${branch}`])
      assert.deepEqual([result.ok, entry?.verdict], [false, "notify"])
      assert.match(result.why, /base 에 없는 커밋/)
      assert.match(entry.reasons.join(" "), /base 에 없는 커밋/)
    })
  }

  for (const scenario of scenarios) {
    const outcome = scenario.same ? "지운다" : "남긴다"
    const reason = /같은 변경으로 보이지만 확인하지 못했다/

    test(`주인 없는 브랜치에 ${scenario.name}이 있으면 유예 뒤 ${outcome}`, async () => {
      diverge("orphan", scenario)
      orphanConfig({ delete: true })
      const sweep = () => runSweep(["--orphans", "--apply"])
      const entry = () => inWorld(() => loadEntries(fx.repo)["branch:orphan"])
      await sweep()
      assert.ok(branches().has("orphan"))
      ageOrphans()
      await sweep()
      assert.ok(branches().has("orphan"))
      assert.equal(Boolean(entry()?.would_delete_at), scenario.same, JSON.stringify(entry()))
      if (!scenario.same) assert.match(entry()?.reasons.join(" ") ?? "", reason)
      const out = await sweep()
      assert.equal(branches().has("orphan"), !scenario.same, out)
    })

    test(`원격이 사라진 브랜치에 ${scenario.name}이 있으면 기준에 들어갔는지 확인한다`, async () => {
      diverge("upstream-gone", scenario)
      git("-C", fx.repo, "push", "-q", "-u", "origin", "upstream-gone")
      git("-C", fx.repo, "push", "-q", "origin", "--delete", "upstream-gone")
      save()
      const result = await inWorld(() => withCleanupGitHub(fx.env, async () => merged(fx.repo, "upstream-gone", "main")))
      assert.equal(result.ok, scenario.same, result.why)
      if (!scenario.same) assert.match(result.why, reason)
    })

    test(`worker 검사용 브랜치에 ${scenario.name}이 있으면 ${outcome}`, async () => {
      diverge("worker-clean", scenario)
      inWorld(() => recordLaunch(fx.repo, { dispatch: "ctx_worker", branch: "worker", worktree: fx.repo, terminal: null, run: null }))
      const out = await runSweep(["--apply"])
      assert.equal(branches().has("worker-clean"), !scenario.same, out)
      if (!scenario.same) assert.match(out, reason)
    })
  }
})

test("시계가 뒤로 가 지울 예정 시각이 미래가 되면 유예를 다시 센다", () => {
  const now = Date.parse("2026-01-01T00:00:00Z")
  const first = new Date(now - GRACE_MS).toISOString()
  const future = new Date(now + 1000).toISOString()
  const target: Judged = {
    key: "branch:work",
    branch: "work",
    path: null,
    tip: "tip",
    ahead: 0,
    dirty: null,
    lastCommitAt: null,
    kept: [],
    lost: [],
    verdict: { kind: "delete", unknown: false, reasons: [] },
    fingerprint: "same",
  }
  const { key, verdict, ...info } = target
  const before = { ...info, verdict: verdict.kind, reasons: [], first_seen: first, auto_since: first, would_delete_at: future }
  const next = updateEntries({ [key]: before }, [target], now).entries[key]
  assert.equal(next.would_delete_at, undefined)
  assert.equal(next.first_seen, new Date(now).toISOString())
  assert.equal(deletable(before, next, now), false)
  assert.equal(updateEntries({ [key]: next }, [target], now + GRACE_MS - 1).entries[key].would_delete_at, undefined)
})
