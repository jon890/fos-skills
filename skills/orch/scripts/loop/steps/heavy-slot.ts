// 자리 보유 확인: 무거운 검사 대기열에서 상한(HEAVY_HOLD_MAX 초, 기본 1800)보다
//     오래 자리를 쥔 살아 있는 등록을 lib/machine/heavy-hold.ts 의 overHeld 로 찾는다. 있으면 주 Run 에 Orca 메시지로 HEAVY-SLOT-HELD 를 쓴다.
//     text 는 등록마다 `pid <pid> <분>분 <명령줄>` 을 `; ` 로 이은 뒤 ` (상한 <분>분)` 을 붙인 것이다.
//     오류 줄 억제와 같은 규칙으로 errors 의 heavy-slot 에 `<pid>@<held_at>` 목록을 두고, 그 목록이 바뀔 때만 다시 쓴다.
//     같은 검사가 계속 쥐고 있으면 분이 늘어도 다시 깨우지 않는다. 자리를 내놓으면 지우고, 다른 검사가 넘기면 다시 쓴다.
//     알리기만 하고 프로세스를 끊거나 등록을 지우지 않는다. 끊을지는 사용자가 정한다
//     읽는 폴더: HEAVY_SLOT_DIR 이 있으면 그 폴더 하나. 없으면 맥 공용 폴더(slot/heavy-slot.ts 의 machineSlotDir)와
//     저장소의 옛 폴더(lib/paths.ts 의 heavy-slot) 둘이다. 맥 공용 폴더는 여러 저장소가 함께 쓰므로
//     등록의 worktree 가 이 저장소의 워크트리(git worktree list)인 것만 알린다. 다른 저장소 검사는 그 저장소 루프가 알린다

import { holdMaxSec, overHeld } from "../../lib/machine/heavy-hold.ts"
import { readState } from "../../lib/state-layout.ts"
import { git } from "../../lib/git.ts"
import { real } from "../../lib/fs.ts"
import { machineSlotDir } from "../../lib/machine/machine.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { log, oneLine } from "./shared.ts"

// 이 저장소의 워크트리 실경로. 읽지 못하면 빈 집합이라 맥 공용 폴더의 등록은 알리지 않는다
function repoWorktrees(repo: string): Set<string> {
  const done = git(repo, ["worktree", "list", "--porcelain"])
  const found = new Set<string>()
  if (done.code !== 0) return found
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

export async function checkHeavySlot(ctx: StepContext, _state: StepState): Promise<StepResult> {
  const { report, errors } = reporter(ctx)
  // 10. 자리 보유 확인. 저장소 공유 일이라 주 Run 에 알린다. 같은 등록 목록이면 다시 쓰지 않는다
  try {
    const maxSec = holdMaxSec()
    const now = Date.now()
    const held = process.env.HEAVY_SLOT_DIR
      ? overHeld(process.env.HEAVY_SLOT_DIR, maxSec, now)
      : [...overHeld(machineSlotDir(), maxSec, now, undefined, repoWorktrees(ctx.repo)), ...readState(ctx.repo, (state) => overHeld(state.at("heavy-slot"), maxSec, now))]
    const minutes = (ms: number) => Math.floor(ms / 60_000)
    const text = `${held.map((h) => `pid ${h.pid} ${minutes(Date.now() - h.heldAt)}분 ${h.command}`.trim()).join("; ")} (상한 ${minutes(maxSec * 1000)}분)`
    report("heavy-slot", held.length > 0 ? held.map((h) => `${h.pid}@${h.heldAt}`).join(",") : null, { kind: "HEAVY-SLOT-HELD", text })
  } catch (e) {
    log(`orch-loop: 무거운 검사 자리를 읽지 못했다: ${oneLine(e)}`)
  }
  return { errors }
}
