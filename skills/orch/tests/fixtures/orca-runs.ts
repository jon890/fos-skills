// 정리 테스트 세계(cleanup-sweep.ts)의 가짜 orca 에 Run 의 코디네이터, 저장소 목록, 메시지 보내기를 덧붙인다.
// 다른 조회는 그 세계의 가짜가 답한다.
import { join } from "node:path"
import { unknownFlag } from "../helpers/orca-flags.ts"
import { fx } from "./cleanup-sweep.ts"

export type SentMessage = { run: string; subject: string; body: string }

export class OrcaRuns {
  // 살아 있는 코디네이터가 있는 Run
  readonly alive = new Set<string>()
  repos: string[] = []
  readonly sent: SentMessage[] = []
  // run-list 가 실패한다
  runListFails = false
  // 이 Run 에는 보내지 못한다
  readonly refuses = new Set<string>()

  install(): this {
    fx.answers.set(join(fx.bin, "orca"), (args) => this.answer(args))
    return this
  }

  // Run 의 코디네이터 터미널을 띄운다
  coordinator(run: string): string {
    this.alive.add(run)
    fx.terminals.push({ handle: `term_${run}`, agentIdentity: "claude", connected: true, worktreePath: "/elsewhere" })
    return run
  }

  private answer(args: string[]): { code: number; stdout: string; stderr: string; timedOut: boolean } | null {
    const reply = (result: unknown) => ({ code: 0, stdout: `${JSON.stringify({ ok: true, result })}\n`, stderr: "", timedOut: false })
    const failed = { code: 1, stdout: "", stderr: "orca 가 응답하지 않는다", timedOut: false }
    const refused = unknownFlag(args)
    if (refused) return refused
    const asked = args.slice(0, 2).join(" ")
    if (asked === "repo list") return reply({ repos: this.repos.map((path) => ({ path, kind: "git" })) })
    if (asked === "orchestration run-list") return this.runListFails ? failed : reply({ runs: [...this.alive].map((id) => ({ id, coordinator_handle: `term_${id}` })) })
    if (asked !== "orchestration send") return null
    const value = (name: string) => args[args.indexOf(name) + 1]
    const run = value("--to").replace(/^run:/, "")
    if (this.refuses.has(run)) return failed
    this.sent.push({ run, subject: value("--subject"), body: value("--body") })
    return reply({ message: { id: `msg_${this.sent.length}` } })
  }
}
