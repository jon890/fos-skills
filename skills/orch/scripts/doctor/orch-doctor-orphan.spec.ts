// orch doctor 의 ORPHAN-KEPT 줄. 루프가 적은 기록에서 남은 것을 경로마다 한 번 낸다.

import assert from "node:assert/strict"
import { chmodSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { fx, git, has, hook, inWorld, lacks, launched, runSweep, squashMerge, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { orphanGit } from "../../tests/fixtures/orphan-git.ts"
import { ageTemps, breakLaunch, breakTempRecord, plainTemp, recordTemp } from "../../tests/fixtures/temp-worktrees.ts"
import { dedicatedFolder } from "../lib/cleanup/orphan-repos.ts"
import { followupsFile } from "../lib/advance/followups.ts"
import { GRACE_MS, loadEntries, saveEntries } from "../lib/cleanup/orphan-record.ts"
import { checkHeldWorktrees } from "./orch-doctor.ts"

let world: ReturnType<typeof orphanGit>

beforeEach(() => {
  world = orphanGit(fx.git)
  fx.wts = dedicatedFolder(fx.repo)
  fx.answers.set(join(fx.bin, "docker"), () => ({ code: 0, stdout: "", stderr: "", timedOut: false }))
})

// 주어진 worker 만 내는 가짜 orca 로 부른다
function lines(now = Date.now(), workers: unknown[] = []): string {
  const file = join(fx.tmp, "doctor-orca")
  writeFileSync(file, "#!/usr/bin/env node\nconsole.log(" + JSON.stringify(JSON.stringify({ ok: true, result: { workers, page: { nextCursor: null } } })) + ")\n")
  chmodSync(file, 0o755)
  const old = process.env.ORCA
  process.env.ORCA = file
  try {
    return inWorld(() => checkHeldWorktrees(null, fx.repo, now)).join("\n")
  } finally {
    if (old === undefined) delete process.env.ORCA
    else process.env.ORCA = old
  }
}

async function leftover(name: string): Promise<string> {
  const path = worktree(name)
  squashMerge(name, path)
  writeFileSync(join(path, "draft.txt"), "x")
  await runSweep(["--orphans", "--apply"])
  return path
}

describe("doctor 의 ORPHAN-KEPT", () => {
  test("루프가 Docker 주소에 접속하지 못했으면 doctor 가 하루를 기다리지 않고 주소와 할 일을 알린다", async () => {
    const path = worktree("docker-unread", { commits: 0 })
    writeFileSync(join(path, "compose.yaml"), "services: {}\n")
    fx.env.DOCKER = join(fx.tmp, "offline-docker")
    fx.env.DOCKER_HOST = "unix:///tmp/offline.sock"
    fx.answers.set(fx.env.DOCKER, () => ({ code: 1, stdout: "", stderr: "permission denied", timedOut: false }))
    await runSweep(["--orphans", "--apply"])
    const text = lines()
    has(text, "DOCKER-UNREAD")
    has(text, "unix:///tmp/offline.sock")
    has(text, "다음: Docker 를 켜고")
  })

  test("남은 작업이 24시간 넘게 있으면 경로마다 한 줄과 버리는 명령을 낸다", async () => {
    const path = await leftover("old")
    lacks(lines(), "ORPHAN-KEPT")
    const text = lines(Date.now() + GRACE_MS + 1000)
    assert.equal(text.match(/^ORPHAN-KEPT /gm)?.length, 1, text)
    has(text, `ORPHAN-KEPT ${path}`)
    has(text, "cleanup discard")
    has(text, "커밋 안 된 변경 1개")
    has(text, "cleanup keep")
  })

  test("남김 표시한 워크트리는 내지 않는다", async () => {
    const path = await leftover("held")
    world.locks.set(path, "보관")
    lacks(lines(Date.now() + GRACE_MS + 1000), "ORPHAN-KEPT")
  })

  test("지울 예정으로 적은 것은 유예와 상관없이 낸다", async () => {
    const path = await leftover("planned")
    inWorld(() => {
      const all = loadEntries(fx.repo)
      for (const entry of Object.values(all)) Object.assign(entry, { verdict: "delete", would_delete_at: new Date().toISOString() })
      saveEntries(fx.repo, all)
    })
    has(lines(), `ORPHAN-KEPT ${path}`)
    has(lines(), "지울 예정")
  })

  test("지울 예정이던 것을 확인하지 못하게 되면 지워도 된다고 하지 않고 그 이유를 낸다", async () => {
    await leftover("unsure")
    inWorld(() => {
      const all = loadEntries(fx.repo)
      for (const entry of Object.values(all)) Object.assign(entry, { verdict: "keep", reasons: ["터미널 목록 조회 실패"], would_delete_at: new Date().toISOString() })
      saveEntries(fx.repo, all)
    })
    has(lines(), "터미널 목록 조회 실패")
    lacks(lines(), "지워도 되는 상태")
  })

  test("깨진 후속 검증 파일이 남으면 그 파일 경로를 알린다", () => {
    const broken = inWorld(() =>
      followupsFile(fx.repo).write((path) => {
        writeFileSync(`${path}.broken-x`, "{")
        return `${path}.broken-x`
      }),
    )
    const text = lines()
    has(text, "ORPHAN-KEPT 확인 불가")
    has(text, broken)
  })

  test("띄우기 기록을 읽지 못하면 그 파일 경로를 알린다", async () => {
    const path = await leftover("broken")
    const file = breakLaunch("ctx_launched_broken")
    has(lines(), `ORPHAN-KEPT 확인 불가: 읽지 못한 worker 기록 ${file}`)
    const waited = () => lines(Date.now() + 2 * GRACE_MS)
    const kept = waited()
    has(kept, `ORPHAN-KEPT ${path}`)
    lacks(kept, "cleanup discard")
    const temp = plainTemp()
    writeFileSync(join(temp, "note.txt"), "x")
    await runSweep(["--orphans", "--apply"])
    const temps = waited()
    has(temps, `ORPHAN-KEPT ${temp}`)
    lacks(temps, "cleanup discard")
  })

  test("남김 표시했거나 띄우기 기록을 읽지 못하면 끊긴 worker 를 지우라고 안내하지 않는다", async () => {
    const path = worktree("lost-held")
    const lost = [
      {
        dispatchId: "ctx_lost",
        dispatchStatus: "failed",
        workerState: "abandoned",
        runId: "run_x",
        resource: { worktreeId: `x::${path}`, ownershipState: "released", releaseState: "released", releaseCompletedAt: "2026-11-20 07:07:47" },
        projection: { stage: { detail: "terminal_missing" } },
      },
    ]
    has(lines(Date.now(), lost), `KEPT-LOST ${path} ctx_lost`)
    has(lines(Date.now(), lost), "--remove-kept")
    launched(path)
    breakLaunch("ctx_launched_lost-held")
    has(lines(Date.now(), lost), `KEPT-LOST ${path} ctx_lost`)
    lacks(lines(Date.now(), lost), "--remove-kept")
    world.locks.set(path, "보관")
    lacks(lines(Date.now(), lost), "KEPT-LOST")
  })
})

describe("REQ13: doctor 의 임시 워크트리", () => {
  const judge = () => runSweep(["--orphans", "--apply"])

  test("알림과 같은 목록을 ORPHAN-KEPT 로 내고 버리는 명령을 안내한다", async () => {
    const path = plainTemp()
    writeFileSync(join(path, "note.txt"), "x")
    const clean = plainTemp(join(fx.wts, "temp-clean"))
    await judge()
    lacks(lines(), "ORPHAN-KEPT")
    ageTemps()
    const text = lines()
    assert.match(text, new RegExp(`^ORPHAN-KEPT ${path} \\d{4}-`, "m"))
    has(text, `cleanup discard ${path} --repo ${fx.repo}`)
    has(text, "커밋 안 된 변경 1개")
    lacks(text, clean)
    await judge()
    has(lines(), `ORPHAN-KEPT ${clean}`)
    has(lines(), "지울 예정")
    hook("before-cleanup", 10, "배포 확인 전이다")
    await judge()
    has(lines(), "지워도 되는 상태인데 지우지 못했다(저장소 핸들러 거부 (배포 확인 전이다))")
  })

  test("브랜치를 꺼낸 임시 워크트리의 생성 기록이 깨졌으면 기다려도 풀리지 않으므로 그 파일을 알린다", async () => {
    const path = recordTemp(plainTemp())
    git("-C", path, "checkout", "-q", "-b", "feat-a")
    breakTempRecord()
    await judge()
    has(lines(), `ORPHAN-KEPT ${path}`)
    has(lines(), "a.json")
  })
})
