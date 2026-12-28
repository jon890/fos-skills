// 사진용 예시 저장소에서만 쓰는 가짜 gh, orca. 응답은 DEMO_FIXTURE 가 가리키는 JSON(demo.ts 의 Fixture)에서 읽고 실제 서버를 부르지 않는다.
// 사용법: fake-cli.ts <gh|orca> [받은 인자...]
// 종료 코드: 0 응답했다, 1 예시 응답이 없는 명령이다

import { readFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import type { Fixture } from "./demo.ts"

// 명령에 줄 출력. 예시 응답이 없으면 null
export function respond(tool: string, args: string[], data: Fixture, now: number): string | null {
  const command = args.slice(0, 2).join(" ")
  const orca = (result: unknown) => JSON.stringify({ ok: true, result })
  if (tool === "gh") {
    if (command === "pr list") return JSON.stringify(data.prs)
    if (command === "repo view") return data.url
    return null
  }
  if (command === "orchestration run-current") return orca({ run: { id: data.run } })
  if (command === "orchestration worker-list") return orca({ workers: data.workers, page: {} })
  if (command === "orchestration check") return orca({ messages: data.questions })
  if (command === "orchestration inbox") return orca({ messages: [] })
  if (command === "terminal list") {
    return orca({ terminals: data.terminals.map(({ handle, ago }) => ({ executionHostId: "local", connected: true, orphaned: false, handle, lastOutputAt: now - ago * 1000 })) })
  }
  return null
}

if (import.meta.main) {
  const [tool, ...args] = process.argv.slice(2)
  const fixture = JSON.parse(readFileSync(process.env.DEMO_FIXTURE ?? "", "utf8")) as Fixture
  if (tool === "gh" && args[0] === "api" && fixture.slowApi) await sleep(fixture.slowApi * 1000)
  const answer = respond(tool, args, fixture, Date.now())
  if (answer === null) {
    process.stderr.write(`예시 응답이 없는 명령: ${tool} ${args.join(" ")}\n`)
    process.exitCode = 1
  } else process.stdout.write(`${answer}\n`)
}
