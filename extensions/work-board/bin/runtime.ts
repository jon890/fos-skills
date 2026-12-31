// 시작 폴더에 고정된 창 전용 명령. 승인 기록을 쓰는 경로는 approvals.ts press 하나다.
import { randomUUID } from "node:crypto"
import { realpathSync } from "node:fs"
import { basename } from "node:path"
import { runtimeRepos } from "../../../skills/orch/scripts/lib/board-queries/runtime-repos.ts"
import { runtimeRequests } from "../../../skills/orch/scripts/lib/board-queries/runtime-request.ts"
import { runtimeReplies } from "../../../skills/orch/scripts/lib/board-queries/runtime-reply.ts"
import { runtimeSource } from "../../../skills/orch/scripts/lib/board-queries/runtime-source.ts"
import { checkSelfWorker } from "../../../skills/orch/scripts/lib/board-queries/board-approvals.ts"
import { originOf } from "../../../skills/orch/scripts/lib/coordinator/panel-replies.ts"
import { mainCheckout } from "../../../skills/orch/scripts/lib/git.ts"
import type { Reply, Submission } from "../../../modules/work-board/selection.ts"

type Command = { verb: "read"; run: string } | { verb: "reply"; input: Reply } | { verb: "send" | "open"; input: Submission; agent?: "codex" | "claude" }

export async function paneCommand(root: string, command: Command, inspect = runtimeSource) {
  const repos = runtimeRepos(async () => inspect(), root)
  const requests = runtimeRequests(repos, undefined, inspect)
  const replies = runtimeReplies(repos, inspect)
  if (command.verb === "read") {
    const list = await repos.list()
    if (!list.ok) return list
    const choice = list.repos[0]
    if (!choice || !choice.readable) return { ok: false, kind: choice ? "denied" : "missing" } as const
    const { key, version } = choice
    const ref = { key, version }
    const history = await requests.history(ref)
    if (!history.ok) return history
    const answers = await replies.history(ref)
    if (!answers.ok) return answers
    const questions = await replies.list(ref)
    if (!questions.ok) return questions
    const origin = originOf(root, command.run)
    return {
      ok: true,
      choice: { ...choice, label: basename(root) },
      history: history.data,
      answers: answers.data,
      questions: questions.data.filter((q) => q.card.origin === origin),
      numbers: Array.from({ length: 3 }, () => randomUUID()),
    } as const
  }
  if ((await checkSelfWorker()).worker !== false) return { ok: false, kind: "denied" } as const
  if (command.verb === "reply") return replies.send(command.input)
  if (command.verb !== "send" && command.verb !== "open") return { ok: false, kind: "invalid" } as const
  // 새 프로세스에서 같은 전송 번호로 동의 대기를 복원한다. 메인이 바뀌었으면 send가 거절한다.
  const result = await requests.send(command.input)
  if (command.verb === "open" && !result.ok && result.kind === "consent") return requests.decide(command.input.id, true, command.agent)
  return result
}

if (import.meta.main) {
  try {
    const root = realpathSync(mainCheckout(process.cwd()))
    const result = await paneCommand(root, JSON.parse(process.argv[2]))
    process.stdout.write(JSON.stringify(result))
  } catch {
    process.stdout.write(JSON.stringify({ ok: false, kind: "unavailable" }))
  }
}
