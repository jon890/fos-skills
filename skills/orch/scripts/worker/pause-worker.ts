// 살아 있는 worker 를 일시 중지하고 푼다. 표시의 뜻과 루프가 하지 않는 일은 lib/worker/pause.ts 머리 주석이 소유한다.
//
// 사용법: pause-worker.ts pause --dispatch ID --reason TEXT     (진입점: orch worker pause --dispatch <id> --reason <이유>)
//         pause-worker.ts unpause --dispatch ID                 (진입점: orch worker unpause --dispatch <id>)
//
//     --reason    왜 멈추는지. 비면 거절한다. orch status 의 PAUSED 줄과 worker 가 받는 메시지에 그대로 보인다
//
// 푸는 명령이 resume 이 아닌 까닭: `orch worker resume --dispatch <id>` 는 한도나 재부팅으로 끊긴 worker 를 새 터미널로 다시 띄우는 명령이고 인자도 같다.
//
// pause 는 표시를 먼저 쓰고 worker 에게 멈추라고 보낸다. 그 사이에 루프가 다시 움직이지 않게 한다. 확실히 보내지 못했으면 앞 상태로 되돌린다.
// 갔는지 모르면(lib/pr/conflicts.ts 의 lostReason) 표시를 남긴다. 지우면 글을 받고 기다리는 worker 를 unpause 로 풀 수 없다.
// unpause 는 worker 에게 이어 하라고 보낸 뒤에 표시를 지운다. 보내지 못했거나 갔는지 모르면 표시를 남긴다. 다시 부르면 재개 글을 한 번 더 보내고 푼다.
// 메시지는 send-to-worker 함수로 보낸다(--no-reply. 미답변 질문의 답으로 쓰이지 않게 한다). Run 은 그 dispatch 의 Run 이다. 메인 가드도 그 함수가 본다.
// 이미 멈춘 worker 에게 pause 를 다시 부르면 이유를 바꾸고 다시 알린다.
//
// 출력 줄:
//     PAUSED <dispatch> <이유>             종료 코드 0
//     UNPAUSED <dispatch>                  종료 코드 0
//     PAUSE-SKIP <dispatch> <이유>         끝난 dispatch 다. 남은 표시는 그대로 두고, 완료 보고를 확인한 루프가 지운다. 종료 코드 3
//     UNPAUSE-SKIP <dispatch> <이유>       표시가 없거나 끝난 dispatch 다(남은 표시는 지운다). 종료 코드 3
//     PAUSE-FAIL, UNPAUSE-FAIL <dispatch> <이유>   조회나 전송이 실패했다. 종료 코드 1
//     PAUSE-UNSURE, UNPAUSE-UNSURE <dispatch> <이유>   글이 갔는지 모른다. 표시는 남아 있고, 이어서 할 일을 `다음:` 뒤에 적는다. 종료 코드 4
//         이유의 종료 코드는 안에서 부른 worker send 의 것이다. Orca 가 답한 이유가 있으면 함께 적는다
// 사용법 오류는 2 다.

import { parseArgs } from "node:util"
import { objectOr } from "../core/json.ts"
import { LIVE_DISPATCH } from "../core/workers.ts"
import { expandArgs } from "../lib/args.ts"
import { dispatchRepo, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { mainCheckout } from "../lib/git.ts"
import { readLaunch } from "../lib/launch/launched.ts"
import { orcaJson } from "../lib/orca.ts"
import { oneLine } from "../lib/output.ts"
import { lostReason } from "../lib/pr/conflicts.ts"
import { shQuote } from "../lib/py.ts"
import { clearPause, readPause, writePause } from "../lib/worker/pause.ts"
import { sendToWorker } from "./send-to-worker.ts"
import { renderHelp, usageError } from "../lib/help/format.ts"
import { withNext } from "../lib/help/next.ts"
import { PAUSE, UNPAUSE } from "../lib/help/worker.ts"

const SEND_MS = 60_000

const pauseBody = (reason: string) =>
  [
    `일시 중지한다. 이유: ${reason}`,
    "지금 하던 변경은 잃지 않게 커밋하고 멈춘다. 새 작업을 시작하거나 PR 을 열지 않는다. 완료 기준을 채우지 않은 채 worker_done 을 보내지 않는다.",
    "「일시 중지를 푼다」 는 메시지가 올 때까지 기다린다. 그 사이에 오는 CI, 충돌, 머지 알림은 재개 지시가 아니다.",
  ].join("\n")

const UNPAUSE_BODY = "일시 중지를 푼다. 지시서의 남은 일을 이어서 한다.\n멈춘 사이에 온 CI, 충돌, 머지 알림이 있으면 그것부터 처리한다."

const out = (line: string) => process.stdout.write(`${line}\n`)

function usage(message: string, doc = PAUSE): number {
  process.stderr.write(`${usageError(doc, `pause-worker: ${message}`)}\n`)
  return 2
}

// 갔는지 모르는 보내기의 출력에서 Orca 호출이 실패한 이유(send-to-worker.ts 의 deliverOrcaJson 이 적는 문구). 시간 초과처럼 답이 없으면 null 이다
const ORCA_ANSWER = /^send-to-worker: orca orchestration send (?:이 실패했지만\((.+)\) 이미 반영됐을 수 있어|실패: (.+)$)/m

function orcaAnswer(stdout: string): string | null {
  const found = ORCA_ANSWER.exec(stdout)
  return found && oneLine(found[1] ?? found[2])
}

// 보냈으면 null, 아니면 이유. unsure 는 worker 가 글을 받았을 수 있다는 뜻이다.
// 이유를 뽑는 orcaAnswer 가 긴 출력의 문구만 읽으므로 짧은 출력(short)으로 부르지 않는다
async function tell(dispatch: string, body: string, notMain: string | undefined): Promise<{ unsure: boolean; why: string } | null> {
  const sent = await sendToWorker(["--dispatch", dispatch, "--no-reply", "--body", body, ...(notMain === undefined ? [] : ["--not-main", notMain])], { timeoutMs: SEND_MS })
  if (sent.code === 0) return null
  const lost = lostReason(sent)
  if (lost) {
    const answer = orcaAnswer(sent.stdout)
    return { unsure: true, why: `안에서 부른 worker send 의 결과: ${lost}${answer ? `. 이유: ${answer}` : ""}` }
  }
  if (sent.timedOut) return { unsure: false, why: "보내기 전에 시한이 끝났다. 다시 부른다" }
  // 상관없는 경고가 stderr 에 있을 수 있어 이유가 든 stdout 을 앞에 둔다
  return { unsure: false, why: `worker send 가 ${sent.code} 로 끝났다: ${oneLine(`${sent.stdout}\n${sent.stderr}`.trim())}` }
}

export async function main([command, ...argv]: string[]): Promise<number> {
  const doc = command === "unpause" ? UNPAUSE : PAUSE
  const options = { ...MAIN_GUARD_OPTIONS, dispatch: { type: "string" }, reason: { type: "string" }, help: { type: "boolean", short: "h" } } as const
  let values
  try {
    values = parseArgs({ args: expandArgs(argv, options, ["dispatch", "reason"]), options, allowPositionals: false }).values
  } catch (e) {
    return usage((e as Error).message, doc)
  }
  if (values.help) {
    out(renderHelp(doc))
    return 0
  }
  if (command !== "pause" && command !== "unpause") return usage("pause 나 unpause 를 준다")
  const { dispatch } = values
  if (!dispatch) return usage("--dispatch 가 필요하다", doc)
  const reason = (values.reason ?? "").replace(/\s+/g, " ").trim()
  if (command === "pause" && !reason) return usage("--reason 에 왜 멈추는지 적는다")
  if (command === "unpause" && values.reason !== undefined) return usage("unpause 에는 --reason 을 주지 않는다", doc)

  const word = command.toUpperCase()
  // 할 일에 적는, 그대로 다시 부를 수 있는 명령
  const again = (verb: "pause" | "unpause") =>
    [
      "orch worker",
      verb,
      "--dispatch",
      shQuote(dispatch),
      ...(verb === "pause" ? ["--reason", shQuote(reason)] : []),
      ...(values["not-main"] === undefined ? [] : ["--not-main", shQuote(oneLine(values["not-main"]))]),
    ].join(" ")
  const before = readPause(dispatch)
  if (command === "unpause" && !before) {
    out(`${word}-SKIP ${dispatch} 일시 중지 표시가 없다`)
    return 3
  }
  const got = orcaJson<{ dispatch?: { id?: string; runId?: string; status?: string } }>(["orchestration", "worker-show", "--dispatch", dispatch])
  if (!got.ok) {
    out(`${word}-FAIL ${dispatch} ${oneLine(got.error)}`)
    return 1
  }
  const shown = objectOr(objectOr(got.data).dispatch)
  if (!LIVE_DISPATCH.has(String(shown.status))) {
    // pause 는 남은 표시를 지우지 않는다. 루프가 완료 보고를 확인하기 전에 지우면 일찍 온 보고를 되돌려 멈춘 일이 다시 움직인다
    if (command === "unpause") clearPause(dispatch)
    out(`${word}-SKIP ${dispatch} 끝난 dispatch 다(${shown.status ?? "-"})`)
    return 3
  }

  if (command === "pause") {
    const here = mainCheckout(process.cwd())
    const repo = readLaunch(here, dispatch) ? here : (dispatchRepo(here, dispatch, got) ?? "")
    writePause({ dispatch, run: String(shown.runId ?? ""), repo, reason, at: new Date().toISOString() })
    const failed = await tell(dispatch, pauseBody(reason), values["not-main"])
    if (failed?.unsure) {
      out(
        withNext(
          `PAUSE-UNSURE ${dispatch} 중지 글이 갔는지 모른다(${failed.why}). 일시 중지 표시는 남겼다`,
          `worker 화면을 확인한다. 글이 없으면 \`${again("pause")}\` 를 다시 부르고, 멈추지 않으려면 \`${again("unpause")}\` 로 푼다`,
        ),
      )
      return 4
    }
    if (failed) {
      if (before) writePause(before)
      else clearPause(dispatch)
      out(`PAUSE-FAIL ${dispatch} ${failed.why}`)
      return 1
    }
    out(`PAUSED ${dispatch} ${reason}`)
    return 0
  }
  const failed = await tell(dispatch, UNPAUSE_BODY, values["not-main"])
  if (failed?.unsure) {
    out(
      withNext(
        `UNPAUSE-UNSURE ${dispatch} 재개 글이 갔는지 모른다(${failed.why}). 일시 중지 표시는 남아 있다`,
        `worker 화면을 확인하고 \`${again("unpause")}\` 를 다시 부른다. worker 가 이미 이어 하고 있어도 다시 불러야 표시가 지워진다`,
      ),
    )
    return 4
  }
  if (failed) {
    out(`UNPAUSE-FAIL ${dispatch} ${failed.why}`)
    return 1
  }
  clearPause(dispatch)
  out(`UNPAUSED ${dispatch}`)
  return 0
}

// 직접 실행할 때만 돈다. 테스트는 main 을 import 해 부른다
if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (e: unknown) => {
      process.stderr.write(`pause-worker: ${(e as Error)?.stack ?? String(e)}\n`)
      process.exitCode = 1
    },
  )
}
