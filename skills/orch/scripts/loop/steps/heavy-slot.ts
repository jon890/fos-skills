// 자리 보유 확인: 무거운 검사 대기열에서 상한(HEAVY_HOLD_MAX 초, 기본 1800)보다
//     오래 자리를 쥔 살아 있는 등록을 lib/machine/heavy-hold.ts 의 overHeld 로 찾는다. 있으면 주 Run 에 Orca 메시지로 HEAVY-SLOT-HELD 를 쓴다.
//     text 는 등록마다 `pid <pid> <분>분 <명령줄>` 을 `; ` 로 이은 뒤 ` (상한 <분>분)` 을 붙인 것이다.
//     오류 줄 억제와 같은 규칙으로 errors 의 heavy-slot 에 `<pid>@<held_at>` 목록을 두고, 그 목록이 바뀔 때만 다시 쓴다.
//     같은 검사가 계속 쥐고 있으면 분이 늘어도 다시 깨우지 않는다. 자리를 내놓으면 지우고, 다른 검사가 넘기면 다시 쓴다.
//     두 확인 모두 좀비와 다른 프로그램이 다시 받은 pid 를 끝난 검사로 본다(lib/machine/entry-alive.ts). ps 는 한 틱에 많아야 한 번 띄운다.
//     알리기만 하고 프로세스를 끊거나 등록을 지우지 않는다. 끊을지는 사용자가 정한다
// 메모리 대기 확인: 메모리 때문에 15분 넘게 기다렸다고 적힌 등록(memoryAlerts)이 있으면 주 Run 에 HEAVY-MEMORY-WAIT 를 검사마다 한 번 쓴다.
//     알린 검사는 `told:heavy-memory` 에 둔다(lib/worker/told-notices.ts). 주 Run 이 바뀌거나 다른 검사가 더해져도 다시 알리지 않는다. 그 pid 가 끝나면 지운다.
//     원격에 다시 보내는 동안에는 등록이 잠깐 빠지므로 등록이 아니라 pid 로 끝났는지 본다. 보내지 못했으면 다음 틱에 다시 보낸다
//     읽는 폴더: HEAVY_SLOT_DIR 이 있으면 그 폴더 하나. 없으면 맥 공용 폴더(slot/heavy-slot.ts 의 machineSlotDir)다.
//     맥 공용 폴더는 여러 저장소가 함께 쓰므로
//     등록의 worktree 가 이 저장소의 워크트리(git worktree list)인 것만 알린다. 다른 저장소 검사는 그 저장소 루프가 알린다

import { entryChecker, type EntryAlive } from "../../lib/machine/entry-alive.ts"
import { holdMaxSec, memoryAlerts, overHeld, rowsOf } from "../../lib/machine/heavy-hold.ts"
import { git } from "../../lib/git.ts"
import { real } from "../../lib/fs.ts"
import { machineSlotDir } from "../../lib/machine/machine.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { alive } from "../../lib/process.ts"
import { readTold, toldErrors } from "../../lib/worker/told-notices.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { log, oneLine } from "./shared.ts"

// 이 저장소의 워크트리 실경로. 읽지 못하면 던진다. 빈 집합으로 두면 쥐고 있던 자리를 내놓은 것으로 보고, 다음 틱에 같은 자리를 다시 알린다
function repoWorktrees(repo: string): Set<string> {
  const done = git(repo, ["worktree", "list", "--porcelain"])
  if (done.code !== 0) throw new Error(`워크트리 목록을 읽지 못했다: ${oneLine(done.stderr)}`)
  const found = new Set<string>()
  for (const line of done.stdout.split("\n")) {
    if (!line.startsWith("worktree ")) continue
    try {
      found.add(real(line.slice("worktree ".length)))
    } catch {
      // 지워진 워크트리
    }
  }
  return found
}

const MEMORY_TOLD = "heavy-memory"

// 메모리를 오래 기다린 검사를 한 번씩 알린다. loop.json 의 errors 에 합칠 값을 낸다
function tellMemoryWaits(ctx: StepContext, dir: string, isLive: EntryAlive, worktrees?: Set<string>): Record<string, string | null> {
  const told = Object.fromEntries(Object.entries(readTold(ctx.previous, MEMORY_TOLD)).filter(([id]) => alive(Number(id.split("@")[0]))))
  for (const one of memoryAlerts(dir, isLive, worktrees, told)) {
    const text = `pid ${one.pid} 가 메모리를 오래 기다린다: ${one.command} (필요 ${one.need}, 남은 양 ${one.left})`
    log(`HEAVY-MEMORY-WAIT ${text}`)
    try {
      sendNotice("HEAVY-MEMORY-WAIT", null, text, ctx.primary, ctx.repo)
      told[one.id] = true
    } catch (e) {
      log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
    }
  }
  return toldErrors(ctx.previous, MEMORY_TOLD, told)
}

export async function checkHeavySlot(ctx: StepContext, _state: StepState): Promise<StepResult> {
  const { report, errors } = reporter(ctx)
  // 10. 자리 보유 확인. 저장소 공유 일이라 주 Run 에 알린다. 같은 등록 목록이면 다시 쓰지 않는다
  try {
    const maxSec = holdMaxSec()
    const now = Date.now()
    const dir = process.env.HEAVY_SLOT_DIR || machineSlotDir()
    const worktrees = process.env.HEAVY_SLOT_DIR ? undefined : repoWorktrees(ctx.repo)
    // 두 확인이 ps 결과 하나를 함께 쓴다. 어느 쪽에도 후보가 없으면 띄우지 않는다
    const isLive = entryChecker(rowsOf(dir))
    Object.assign(errors, tellMemoryWaits(ctx, dir, isLive, worktrees))
    const held = overHeld(dir, maxSec, now, isLive, worktrees)
    const minutes = (ms: number) => Math.floor(ms / 60_000)
    const text = `${held.map((h) => `pid ${h.pid} ${minutes(Date.now() - h.heldAt)}분 ${h.command}`.trim()).join("; ")} (상한 ${minutes(maxSec * 1000)}분)`
    report("heavy-slot", held.length > 0 ? held.map((h) => `${h.pid}@${h.heldAt}`).join(",") : null, { kind: "HEAVY-SLOT-HELD", text })
  } catch (e) {
    log(`orch-loop: 무거운 검사 자리를 읽지 못했다: ${oneLine(e)}`)
  }
  return { errors }
}
