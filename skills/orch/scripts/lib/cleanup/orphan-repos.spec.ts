// 다른 저장소에 루프가 없다고 볼 때와, --other-repo 를 받을 때를 본다. 프로세스 표와 git 은 메모리 가짜다.
import assert from "node:assert/strict"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { beforeEach, describe } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { fx, git, inWorld, makeRepo } from "../../../tests/fixtures/cleanup-sweep.ts"
import { ProcessTable } from "../../../tests/fixtures/process-table.ts"
import { lockFile, loopFile } from "../coordinator/loop.ts"
import { saveText } from "../fs.ts"
import { loopPresent, otherRepoProblem, reposLock, skipReason } from "./orphan-repos.ts"

const LOOP = 900_004_100
const OTHER = 900_004_200
let table: ProcessTable

beforeEach(() => {
  table = new ProcessTable()
  table.add(process.pid, "node cleanup-sweep.ts --other-repo", LOOP)
  fx.answers.set(join(fx.bin, "ps"), (args) => table.ps(args))
  git("-C", fx.repo, "remote", "set-head", "origin", "main")
})

function ask<T>(question: () => T): T {
  const before = { ...process.env }
  Object.assign(process.env, fx.env, { ORCH_MACHINE_DIR: join(fx.tmp, "machine") })
  delete process.env.ORCH_DIR
  try {
    return inWorld(() => table.within(question))
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key]
    Object.assign(process.env, before)
  }
}

const loopJson = (pid: number, aliveAt: number) => ask(() => saveText(loopFile(fx.repo), JSON.stringify({ pid, run: "run_a", tick_sec: 60, alive_at: new Date(aliveAt).toISOString() })))
const present = () => ask(() => loopPresent(fx.repo))

const holdMachineLock = (pid: number) =>
  ask(() =>
    reposLock().write((file) => {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, String(pid))
    }),
  )

describe("루프가 없다는 확인", () => {
  test("루프 상태가 없거나 적힌 프로세스가 끝났으면 루프가 없다", () => {
    assert.equal(present(), null)
    loopJson(OTHER, Date.now() - 3_600_000)
    ask(() => saveText(lockFile(fx.repo), String(OTHER)))
    assert.equal(present(), null)
  })

  test("끝난 루프의 pid 를 다른 프로그램이 다시 받았으면 루프가 없다", () => {
    loopJson(OTHER, Date.now() - 3_600_000)
    ask(() => saveText(lockFile(fx.repo), String(OTHER)))
    table.add(OTHER, "node server.js")
    assert.equal(present(), null)
  })

  test("끝난 루프의 pid 를 다른 저장소의 루프가 다시 받았으면 루프가 없다", () => {
    const other = makeRepo("other")
    mkdirSync(join(other, ".git"), { recursive: true })
    mkdirSync(join(fx.repo, ".git"), { recursive: true })
    ask(() => saveText(lockFile(fx.repo), String(table.add(OTHER, `node /x/orch-loop.ts --repo ${other} --foreground`))))
    assert.equal(present(), null)
  })

  test("도는 루프가 있으면 있다고 한다", () => {
    loopJson(table.add(OTHER, "node orch-loop.ts --foreground"), Date.now())
    assert.equal(present(), "루프가 돈다")
  })

  test("응답만 없는 루프 프로세스가 있으면 루프가 있는 것으로 본다", () => {
    loopJson(table.add(OTHER, "node orch-loop.ts --foreground"), Date.now() - 3_600_000)
    assert.match(present() ?? "", /응답이 없는 루프 프로세스가 있다/)
  })

  test("상태 파일은 없고 잠금만 루프 프로세스가 쥐고 있으면 루프가 있는 것으로 본다", () => {
    ask(() => saveText(lockFile(fx.repo), String(table.add(OTHER, "node orch-loop.ts --foreground"))))
    assert.match(present() ?? "", /루프 잠금을 쥔 프로세스가 있다/)
  })

  test("loop.json 이 깨져 있으면 루프가 있는 것으로 본다", () => {
    ask(() => saveText(loopFile(fx.repo), "{"))
    assert.equal(present(), "loop.json 을 읽지 못한다")
  })

  test("다른 상태 폴더를 쓰는 루프도 프로세스 목록의 --repo 로 찾는다", () => {
    table.add(OTHER, `node /x/orch-loop.ts --foreground --repo ${fx.repo} --run run_a`)
    assert.equal(present(), "다른 상태 폴더를 쓰는 루프 프로세스가 있다")
    table.add(OTHER, `node /x/orch-loop.ts --foreground --repo ${fx.repo}-other --run run_a`)
    assert.equal(present(), null)
  })

  test("저장소나 checkout 의 경로에 orch-loop 가 들어 있어도 정리 명령을 루프로 보지 않는다", () => {
    const named = makeRepo("orch-loop-demo")
    const presentIn = () => ask(() => loopPresent(named))
    table.add(OTHER, `node /w/orch-loop-fix/skills/orch/scripts/cleanup/cleanup-sweep.ts --repo ${named} --other-repo --orphans --apply`)
    assert.equal(presentIn(), null)
    table.add(OTHER, `node /w/orch-loop-fix/skills/orch/scripts/loop/orch-loop.ts --repo ${named} --foreground`)
    assert.equal(presentIn(), "다른 상태 폴더를 쓰는 루프 프로세스가 있다")
  })

  test("프로세스 목록을 읽지 못하면 루프가 있는 것으로 본다", () => {
    table.psFails = true
    assert.equal(present(), "프로세스 목록을 읽지 못했다")
  })
})

describe("볼 수 없는 저장소", () => {
  test("origin/HEAD 를 읽지 못하면 main 으로 짐작하지 않고 건너뛴다", () => {
    const plain = makeRepo("no-head")
    assert.match(ask(() => skipReason(plain)) ?? "", /origin\/HEAD 를 읽지 못해/)
  })

  test("설정 파일이 깨져 있으면 이유를 남기고 건너뛴다", () => {
    mkdirSync(join(fx.repo, ".orch"), { recursive: true })
    writeFileSync(join(fx.repo, ".orch", "config.json"), "{")
    assert.match(ask(() => skipReason(fx.repo)) ?? "", /설정을 읽지 못했다/)
  })

  test("작업 폴더의 이름을 바꾸는 중이거나 어느 폴더인지 정할 수 없으면 건너뛴다", () => {
    mkdirSync(join(fx.repo, ".orch", "store-gate"), { recursive: true })
    writeFileSync(join(fx.repo, ".orch", "store-gate", "folder-move.json"), "{}")
    assert.match(ask(() => skipReason(fx.repo)) ?? "", /이름을 바꾸는 중/)
    rmSync(join(fx.repo, ".orch", "store-gate"), { recursive: true })
    mkdirSync(join(fx.repo, ".foreman"), { recursive: true })
    for (const name of [".orch", ".foreman"]) writeFileSync(join(fx.repo, name, "board.json"), "{}")
    assert.match(ask(() => skipReason(fx.repo)) ?? "", /정할 수 없다/)
  })

  test("orch 폴더를 옮기기 전이면 건너뛴다", () => {
    mkdirSync(join(fx.repo, ".omc", "orch"), { recursive: true })
    writeFileSync(join(fx.repo, ".omc", "orch", "config.json"), "{}")
    assert.match(ask(() => skipReason(fx.repo)) ?? "", /옛 위치/)
  })
})

describe("--other-repo 를 부른 쪽 확인", () => {
  const problem = () => ask(() => otherRepoProblem(fx.repo))

  test("머신 잠금을 쥔 루프가 띄웠고 대상에 루프가 없으면 받는다", () => {
    holdMachineLock(table.add(LOOP, "node orch-loop.ts --tick --slow"))
    assert.equal(problem(), null)
  })

  test("머신 잠금이 없거나, 쥔 루프가 조상이 아니거나, 조상이 루프가 아니면 거절한다", () => {
    table.add(LOOP, "node orch-loop.ts --tick --slow")
    assert.match(problem() ?? "", /루프만 부른다/)
    holdMachineLock(table.add(OTHER, "node orch-loop.ts --tick --slow"))
    assert.match(problem() ?? "", /루프만 부른다/)
    holdMachineLock(table.add(LOOP, "zsh -l"))
    assert.match(problem() ?? "", /루프만 부른다/)
  })

  test("맡은 루프가 띄웠어도 대상에 루프가 켜져 있으면 거절한다", () => {
    holdMachineLock(table.add(LOOP, "node orch-loop.ts --tick --slow"))
    loopJson(table.add(OTHER, "node orch-loop.ts --foreground"), Date.now())
    assert.equal(problem(), "루프가 돈다")
    ask(() => loopFile(fx.repo).release((file) => rmSync(file)))
    assert.equal(problem(), null)
  })
})
