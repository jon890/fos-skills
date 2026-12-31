// 보드 창(hooks/register.js)이 현재 터미널을 확인하거나 승인 버튼을 누를 때 부르는 창 전용 명령이다. orch 명령 표에는 넣지 않는다.
// 창은 이 명령을 $.process.run 으로 부른다. 승인 기록과 Orca 신호는 명령 쪽에서 처리한다.
//
// 에이전트의 Bash 도구로 부르지 않는다. 승인 기록은 사람이 보드 창에서 누른 버튼만 쓴다.
// `press` 호출은 skills/orch/hooks/block-approval-press.ts 가 거부한다(막지 못하는 범위는 docs/features/board/board-approval/design.md 「막는 것과 막지 못하는 것」).
//
// 사용법:
//     approvals.ts where --repo DIR
//         승인 파일의 절대경로 한 줄(기존 명령 호환용)
//         이 명령을 부르는 기존 스크립트가 새 조회 경로로 옮겨진 것을 확인한 뒤 정리한다.
//     approvals.ts self [--live]
//         {"terminal": "term_…" | null, "worker": true | false | null, "timeout": true | false} 한 줄
//         terminal 은 이 프로세스의 ORCA_TERMINAL_HANDLE 이다. 변수가 없으면(Orca 밖 창) worker 는 false 다.
//         worker 는 승인 쪽 판정(active, 남은 터미널 상태, released)이고 조회가 실패하면 null 이다.
//         timeout 은 worker 가 null 인 까닭이 Orca 조회 시간 초과인지다. 창은 이때 「Orca 응답이 늦어」 안내를 보인다.
//         --live 는 이 맥의 세션이 함께 쓰는 worker 터미널 목록(5분마다 새로 만들고 15분까지만 쓴다)으로 답한다. 창이 60초마다 다시 읽을 때 쓴다
//     approvals.ts press <id> <버전> approve|revise|decline [--note=<글>] --origin <kind> --repo DIR
//         승인, 수정 요청, 거절을 기록하고 대기를 올린 Run 으로 신호를 보낸다. 성공하면 PRESS-OK <메시지 id>
//         글은 --note=<글> 한 낱말로 준다. 글이 - 로 시작해도 옵션으로 읽히지 않게 하려는 것이다
//
// 종료 코드: 0 성공(self, where 는 늘 0), 1 거절이나 실패(stderr 에 이유 한 줄), 2 사용법 오류

import { readRunEntries } from "../../../skills/orch/scripts/lib/coordinator/loop.ts"
import { runtimeAccess, runtimeSource } from "../../../skills/orch/scripts/lib/board-queries/runtime-source.ts"
import { approvalRefusal } from "../../../skills/orch/scripts/lib/board-queries/approval/runtime.ts"
import { readPreview } from "../../../skills/orch/scripts/lib/board-queries/preview/read.ts"
import { approvalRoot } from "../../../skills/orch/scripts/lib/board/board-file.ts"
import { basename, resolve } from "node:path"
import { parseArgs } from "node:util"
import { boardApprovalPath, checkSelfWorker, recordPress, readApprovals, readPressSignal } from "../../../skills/orch/scripts/lib/board-queries/board-approvals.ts"
import { checkLiveWorkerTerminal } from "../../../skills/orch/scripts/lib/board-queries/board-worker-terminal.ts"

const USAGE = "사용법: approvals.ts where --repo DIR | self [--live] | press <id> <버전> approve|revise|decline [--note=글] --origin kind --repo DIR"
const out = (line: string) => process.stdout.write(line + "\n")
const err = (line: string) => process.stderr.write(line + "\n")

async function main(): Promise<number> {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>
  try {
    parsed = parseArgs({ args: process.argv.slice(2), options: OPTIONS, allowPositionals: true })
  } catch (error) {
    err((error as Error).message)
    return 2
  }
  const { values: v, positionals } = parsed
  const [verb, id, versionText, action] = positionals
  if (verb === "receipt" && positionals.length === 3 && v.repo) {
    const root = resolve(v.repo)
    if (v.file !== boardApprovalPath(root)) return 1
    const entry = readApprovals(root).entries.find((row) => row.id === id && row.version === Number(versionText))
    out(JSON.stringify({ confirmed: !!(entry?.press && readPressSignal(entry)) }))
    return 0
  }
  if (verb === "preview" && positionals.length === 3 && v.repo) {
    const root = resolve(v.repo)
    if (v.file !== boardApprovalPath(root)) return 1
    out(JSON.stringify({ ...readPreview(root, id, Number(versionText)), owner: basename(approvalRoot(root)) }))
    return 0
  }
  if (verb === "where" && positionals.length === 1 && v.repo) {
    out(boardApprovalPath(resolve(v.repo)))
    return 0
  }
  if (verb === "self" && positionals.length === 1) {
    const terminal = process.env.ORCA_TERMINAL_HANDLE || null
    const { worker, timeout } = !terminal ? { worker: false, timeout: false } : v.live ? await checkLiveWorkerTerminal(terminal) : await checkSelfWorker()
    out(JSON.stringify({ terminal, worker, timeout }))
    return 0
  }
  if (
    verb === "press" &&
    positionals.length === 4 &&
    v.repo &&
    v.origin &&
    /^\d+$/.test(versionText) &&
    Number(versionText) > 0 &&
    Number.isSafeInteger(Number(versionText)) &&
    (action === "approve" || action === "revise" || action === "decline")
  ) {
    if (!["engine", "person"].includes(v.origin)) {
      err("창에서 직접 눌러 주세요")
      return 1
    }
    const root = resolve(v.repo)
    let registrations = new Map<string, string>()
    let scope = ""
    const done = await recordPress(
      root,
      { id, version: Number(versionText), action, note: v.note ?? null, origin: v.origin },
      {
        preserveOrigin: true,
        beforeLock: () => {
          const source = runtimeSource()
          const row = source.ok && source.repos.find((r) => r.root === root)
          if (!row || !row.access) return false
          const current = readRunEntries(root)
          if (!current.ok) return false
          registrations = new Map(current.entries.filter((e) => row.runs.includes(e.run)).map((e) => [e.run, JSON.stringify(e)]))
          scope = JSON.stringify(row.access)
          return !v.file || v.file === boardApprovalPath(root)
        },
        locked: (entry) => {
          // 잠금을 기다리는 동안 해제되거나 교체된 등록은 쓰지 않는다. 잠금 안에서는 로컬 파일만 읽는다.
          const current = readRunEntries(root)
          const active = current.ok && current.entries.find((e) => e.run === entry.run)
          if (!active || registrations.get(entry.run) !== JSON.stringify(active) || JSON.stringify(runtimeAccess(root)) !== scope) return "처음 요청한 반장을 확인할 수 없어요"
          if (v.sha && entry.preview?.sha256 !== v.sha) return "내용이 바뀌었어요"
          if (v.file && v.file !== boardApprovalPath(root)) return "승인 저장소가 바뀌었어요"
          return action === "approve" ? approvalRefusal(root, entry) : null
        },
      },
    )
    if (done.ok) {
      out(`PRESS-OK ${done.messageId}`)
      return 0
    }
    err(done.reason)
    return 1
  }
  err(USAGE)
  return 2
}

const OPTIONS = { file: { type: "string" }, sha: { type: "string" }, repo: { type: "string" }, live: { type: "boolean" }, origin: { type: "string" }, note: { type: "string" } } as const
try {
  process.exitCode = await main()
} catch (error) {
  err((error as Error).message)
  process.exitCode = 1
}
