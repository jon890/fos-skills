// 로컬 호출 기록만 읽는다. GitHub 에는 접속하지 않는다.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { orchDir } from "../lib/paths.ts"
import { renderHelp } from "../lib/help/format.ts"
import { GH_USAGE } from "../lib/help/doctor.ts"

const repoAt = process.argv.indexOf("--repo")
const repo = repoAt >= 0 ? process.argv[repoAt + 1] : process.cwd()
if (process.argv.includes("--help") || process.argv.includes("-h")) {
  process.stdout.write(`${renderHelp(GH_USAGE)}\n`)
} else if (!repo) {
  process.stderr.write("usage: gh-usage.ts [--repo DIR]\n")
  process.exitCode = 2
} else {
  const now = Date.now()
  const hour = 3600_000
  const day = 24 * hour
  const hourly = { calls: 0, hits: 0 }
  const daily = { calls: 0, hits: 0 }
  const prList = { calls: 0, hits: 0 }
  for (const date of new Set([now, now - day].map((time) => new Date(time).toISOString().slice(0, 10)))) {
    let lines: string[] = []
    try {
      lines = readFileSync(join(orchDir(repo), "state/gh/logs", `${date}.jsonl`), "utf8").split("\n")
    } catch {
      /* 첫 호출 전 */
    }
    for (const line of lines) {
      try {
        const row = JSON.parse(line)
        const time = Date.parse(row.time)
        if (!Number.isFinite(time) || time < now - day || time > now || typeof row.cacheHit !== "boolean") continue
        // 한도 초과 표시로 실행하지 않은 호출(rateLimited)은 GitHub 에 가지 않아 세지 않는다
        if (row.rateLimited === true) continue
        const count = row.cacheHit ? "hits" : "calls"
        daily[count]++
        if (time >= now - hour) hourly[count]++
        if (row.command === "pr list") prList[count]++
      } catch {
        /* 쓰는 중인 마지막 줄은 다음 실행에서 읽는다. */
      }
    }
  }
  const rate = ({ calls, hits }: typeof daily) => ((100 * hits) / Math.max(1, calls + hits)).toFixed(1) + "%"
  process.stdout.write(`GH-USAGE last-hour calls=${hourly.calls} cache-hits=${hourly.hits}\n`)
  process.stdout.write(`GH-USAGE last-day calls=${daily.calls} cache-hits=${daily.hits} hit-rate=${rate(daily)} pr-list-calls=${prList.calls} pr-list-hit-rate=${rate(prList)}\n`)
}
