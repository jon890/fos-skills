// 자리 보유 확인(steps/heavy-slot.ts)을 임시 머신 폴더와 가짜 orca, 가짜 git 으로 본다. 자식 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { fakeOrca } from "../../../tests/helpers/loop-inproc.ts"
import { withRun, type Runner } from "../../lib/proc.ts"
import type { StepContext, StepState } from "./context.ts"
import { checkHeavySlot } from "./heavy-slot.ts"

test("워크트리 목록을 한 틱 읽지 못해도 계속 쥐고 있는 자리를 다시 알리지 않는다", async (t) => {
  const root = realpathSync(tempDir("heavy-slot-step-", t))
  const repo = join(root, "repo")
  const slots = join(root, "machine", "heavy-slot")
  mkdirSync(repo)
  mkdirSync(slots, { recursive: true })
  const saved = { ...process.env }
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  })
  Object.assign(process.env, { ORCH_DIR: join(repo, ".orch"), ORCH_MACHINE_DIR: join(root, "machine"), ORCA: "orca" })
  delete process.env.HEAVY_SLOT_DIR
  writeFileSync(join(slots, `${process.pid}.json`), JSON.stringify({ held: true, held_at: Date.now() - 45 * 60_000, command: "pnpm test:all", worktree: repo }))
  const orca = fakeOrca()
  let listed = true
  const git: Runner = (argv) =>
    argv.includes("worktree") && listed
      ? { code: 0, stdout: `worktree ${repo}\nbranch refs/heads/main\n`, stderr: "", timedOut: false }
      : { code: 128, stdout: "", stderr: "fatal: 잠깐 읽지 못함", timedOut: false }
  // 부모가 틱의 errors 를 loop.json 에 합쳐 다음 틱에 주는 것을 그대로 따른다
  let previous: Record<string, unknown> = {}
  const tick = async () => {
    const { errors } = await withRun(orca.runner(git), () => checkHeavySlot({ repo, primary: "r", previous } as unknown as StepContext, {} as StepState))
    previous = { ...previous, ...errors }
  }
  const held = () => orca.sent().filter((one) => one.kind === "HEAVY-SLOT-HELD").length
  await tick()
  assert.equal(held(), 1)
  listed = false
  await tick()
  listed = true
  await tick()
  assert.equal(held(), 1)
})
