// 지난 클라우드 PR 의 처리 기록을 채울 차례. PR 하나에 REST 조회가 여럿이라, 이 컴퓨터의 여러 저장소가 같은 때 채우면 GitHub 한도를 한꺼번에 쓴다.
// 저장소와 상관없이 한 번 채운 뒤 BACKFILL_GAP_MS 동안은 아무도 채우지 않는다. 그 뒤에는 기다린 저장소 가운데 가장 오래 채우지 않은 쪽이 먼저다.
// 기록을 읽거나 쓰지 못하면 채우지 않는다. 채우기는 늦어도 되는 일이고, 다음 훑기가 다시 묻는다. 다른 컴퓨터와는 맞추지 않는다. 그쪽은 남은 한도로 미루는 규칙이 맡는다
import { mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { real } from "../fs.ts"
import { HEADER_SHARE_MS } from "../github/gh-rate-limit.ts"
import { machineDir } from "../machine/machine.ts"
import { withOwnerLock } from "../owner-lock.ts"
import { parseBackfillTurns, type BackfillTurn } from "./backfill-turn.schema.ts"

// 남은 한도를 나눠 읽는 시간과 같다. 다음 채우기는 앞의 채우기가 쓴 만큼 줄어든 값을 보고 미룰지 정한다
export const BACKFILL_GAP_MS = HEADER_SHARE_MS
// 차례를 얻지 못한 저장소를 이만큼 기다려 준다. 그 안에 다시 오지 않으면 루프가 꺼진 것으로 본다. 정리를 드물게 도는 저장소도 차례를 얻게 넉넉히 둔다
export const WANTED_MS = 3 * 3600_000
const KEEP_MS = 86_400_000

const file = (): string => join(machineDir(), "routing-backfill.json")

function load(now: number): Record<string, BackfillTurn> {
  try {
    const turns = parseBackfillTurns(JSON.parse(readFileSync(file(), "utf8")))
    // 앞선 시각은 시계가 뒤로 간 것이라 믿지 않는다
    return Object.fromEntries(Object.entries(turns).filter(([, { filledAt, wantedAt }]) => Math.max(filledAt, wantedAt) <= now && now - Math.max(filledAt, wantedAt) < KEEP_MS))
  } catch {
    return {}
  }
}

// repo 가 지금 채워도 되면 차례를 적고 true 다. 아니면 기다린다고 적고 false 다.
// 시각은 잠금을 잡은 뒤에 읽는다. 훑기를 시작한 시각을 쓰면 그사이 다른 저장소가 적은 차례가 앞선 시각으로 보여 버려진다
export function takeBackfillTurn(repo: string, clock: () => number = Date.now): boolean {
  const key = real(repo)
  try {
    mkdirSync(dirname(file()), { recursive: true })
    return withOwnerLock(`${file()}.lock`, () => {
      const now = clock()
      const turns = load(now)
      const own = turns[key] ?? { filledAt: 0, wantedAt: 0 }
      const others = Object.entries(turns).flatMap(([name, turn]) => (name === key ? [] : [turn]))
      const free = [own, ...others].every(({ filledAt }) => now - filledAt >= BACKFILL_GAP_MS)
      const mine = !others.some(({ filledAt, wantedAt }) => wantedAt > 0 && now - wantedAt < WANTED_MS && filledAt < own.filledAt)
      const turn = free && mine ? { filledAt: now, wantedAt: 0 } : { ...own, wantedAt: now }
      writeFileAtomic(file(), `${JSON.stringify({ ...turns, [key]: turn })}\n`, { mode: 0o600 })
      return free && mine
    })
  } catch {
    return false
  }
}
