// run-tests 의 summary.txt 해석과 「끝까지 돈 실행인가」 판단이다. 파일과 네트워크를 만지지 않는다.
// 읽는 쪽은 둘이다. 상주 루프의 시간 기록(skills/orch/scripts/core/test-times.ts)과 CI 갈래 시간 표(scripts/test-runner/shard-times.ts).
// 테스트 실행기는 orch 를 import 하지 않고 스킬은 scripts/ 를 import 하지 않아 modules/ 에 둔다.
// orch core 가 불러오므로 외부 상태를 읽는 코드를 더하지 않는다(skills/orch/tests/structure/core-boundary.spec.ts).
//
// 형식: scripts/run-tests.ts 가 쓰는 `통과 <이름> <초>s`, `실패 <이름> <초>s (<이유>) …` 줄과
//   끝 줄 `결과: 통과 P, 실패 F, 전체 T, 걸린 시간 Ss`(--shard 면 뒤에 `, shard I/N`)다. 끝 줄이 없으면 끊긴 shard 다.
//   tsc, plugin test 같은 단계 줄은 파일이 아니라 뺀다

// part 는 끝 줄의 `, shard I/N` 이다. 없으면 null(나누지 않은 실행이나 junit)
export type Shard = { files: Record<string, number>; failed: string[]; totalSec: number; complete: boolean; part: { index: number; count: number } | null }

const END = /^결과: 통과 \d+, 실패 \d+, 전체 \d+, 걸린 시간 ([\d.]+)s(?:, shard (\d+)\/(\d+))?$/
const LINE = /^(통과|실패) (.+?) ([\d.]+)s(?: |$)/

export function round(n: number): number {
  return Math.round(n * 10) / 10
}

// 단계 줄(tsc, plugin test, node 단계)은 파일이 아니다. 파일 이름에는 경로 구분자나 확장자가 있다
function isFileName(name: string): boolean {
  return !/\s/.test(name) && (name.includes("/") || /\.\w+$/.test(name))
}

export function parseRunTestsSummary(text: string): Shard {
  const shard: Shard = { files: {}, failed: [], totalSec: 0, complete: false, part: null }
  for (const raw of text.split("\n")) {
    const line = raw.trim()
    const end = END.exec(line)
    if (end) {
      shard.totalSec = Number(end[1])
      shard.complete = true
      if (end[2]) shard.part = { index: Number(end[2]), count: Number(end[3]) }
      continue
    }
    const m = LINE.exec(line)
    if (!m || !isFileName(m[2])) continue
    if (m[1] === "통과") shard.files[m[2]] = Number(m[3])
    else if (!shard.failed.includes(m[2])) shard.failed.push(m[2])
  }
  for (const name of shard.failed) delete shard.files[name]
  return shard
}

// 받은 요약이 모든 shard 를 갖췄는가. 끝 줄 없는 요약이 있거나, `shard I/N` 의 1..N 가운데 빠진 몫이 있으면 아니다.
// 몫 표시가 없는 요약(나누지 않은 실행, junit)은 개수를 셀 수 없어 끝 줄만 본다
export function allShards(shards: Shard[]): boolean {
  if (shards.length === 0 || shards.some((shard) => !shard.complete)) return false
  const parts = shards.map((shard) => shard.part).filter((part): part is { index: number; count: number } => part !== null)
  if (parts.length === 0) return true
  const count = parts[0].count
  const seen = new Set(parts.map((part) => part.index))
  return parts.every((part) => part.count === count) && seen.size === count && parts.length === shards.length
}

// 실행 하나의 파일별 시간. 어느 결과에서든 실패한 파일은 시간이 중간에 끊겼을 수 있어 뺀다.
// 같은 묶음이 여러 결과 파일에 나오면(Playwright 의 브라우저별 파일) 시간을 더한다
export function mergeFiles(shards: Shard[]): { files: Record<string, number>; failed: string[] } {
  const files: Record<string, number> = {}
  const failed: string[] = []
  for (const shard of shards) {
    for (const name of shard.failed) if (!failed.includes(name)) failed.push(name)
    for (const [name, sec] of Object.entries(shard.files)) files[name] = round((files[name] ?? 0) + sec)
  }
  for (const name of failed) delete files[name]
  return { files, failed }
}
