// 사람 없는 원격 인스턴스의 사용자 질문을 그 기능을 넘긴 맥으로 보내고 답을 돌려받는 명령(orch relay).
// 설계: docs/features/orch/instance-distribution/design.md 「질문 전달(PR4)」. 흐름은 lib/distribution/relay.ts, 메시지 꼴은 core/relay.ts 가 소유한다.
// 언제 묻는지는 `orch relay --help` 다.
//
// 사용법:
//   orch relay ask <항목> [--kind decision|confirm] (--question <글> | --question-file <파일>) [--dispatch <d> --message <질문 id>]   원격 인스턴스. 종류 기본은 decision
//   orch relay ask <항목> --fallback [--dispatch <d> --message <질문 id>]                                                 원격 인스턴스
//   orch relay ask --revise <번호> (--question <글> | --question-file <파일>) [--kind ...] [--dispatch <d> --message <질문 id>]    원격 인스턴스
//   orch relay close <번호> [--by session|worker] (--answer <글> | --answer-file <파일>)                                     원격 인스턴스
//   orch relay answer <번호> (--answer <글> | --answer-file <파일>) [--followup] [--via chat|card]                          맥
//   orch relay show <번호> [--delivered]   기록 보기. --delivered 는 원격 쪽에서 답을 worker 에게 직접 전했다고 적는다
//   orch relay status                     끝나지 않은 질문 기록 목록
//   공통 [--repo DIR] [--board PATH] [--run <Run>]. --run 은 worker 에게 안내를 보낼 때 쓴다(orch 실행기가 지금 Run 을 붙인다).
//
// 잠금: 기록을 바꾸는 일은 저장소 인계 잠금(lib/distribution/handoff-records.ts 의 lockFile) 안에서 한다. worker 에게 보내는 안내는 잠금을 푼 뒤 보낸다.
// 짧은 출력: lib/distribution/relay.ts 머리 주석의 RELAY-* 줄과 MISSING. show 는 JSON 한 줄, status 는 기록마다 RELAY-STATUS <번호> <역할> <상태> <항목|이슈>.
// 종료 코드: 0 성공, 1 거절(검사에 걸림, 기록 없음, 이미 닫힘), 2 사용법 오류.

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { handoffEnv, Refused } from "../board/board-handoff.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { ClaimError } from "../lib/distribution/claims.ts"
import { locked } from "../lib/flock.ts"
import { lockFile } from "../lib/distribution/handoff-records.ts"
import { answerRelay, askRelay, closeRelay, noticeWorker, type Result } from "../lib/distribution/relay.ts"
import { readRelay, readRelays, writeRelay } from "../lib/distribution/relay-records.ts"
import { renderHelp } from "../lib/help/format.ts"
import { next, RELAY_ANSWER, RELAY_ASK, RELAY_CLOSE, RELAY_NEXT, RELAY_SHOW, RELAY_STATUS } from "../lib/help/tools.ts"

const USAGE = [
  "사용법: orch relay ask <항목> [--kind decision|confirm] (--question <글> | --question-file <파일>) [--dispatch <d> --message <질문 id>]",
  "        orch relay ask <항목> --fallback | orch relay ask --revise <번호> (--question <글> | --question-file <파일>)",
  "        orch relay close <번호> [--by session|worker] (--answer <글> | --answer-file <파일>)",
  "        orch relay answer <번호> (--answer <글> | --answer-file <파일>) [--followup] [--via chat|card]",
  "        orch relay show <번호> [--delivered] | orch relay status",
].join("\n")

const OPTIONS = {
  kind: { type: "string" },
  question: { type: "string" },
  "question-file": { type: "string" },
  dispatch: { type: "string" },
  message: { type: "string" },
  revise: { type: "string" },
  fallback: { type: "boolean" },
  by: { type: "string" },
  answer: { type: "string" },
  "answer-file": { type: "string" },
  followup: { type: "boolean" },
  via: { type: "string" },
  delivered: { type: "boolean" },
  item: { type: "string" },
  id: { type: "string" },
  repo: { type: "string" },
  board: { type: "string" },
  run: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const

class Usage extends Error {}

function text(inline: string | undefined, file: string | undefined, what: string): string | undefined {
  if (inline !== undefined && file !== undefined) throw new Usage(`--${what} 와 --${what}-file 은 함께 쓰지 않는다`)
  return file !== undefined ? readFileSync(file, "utf8") : inline
}

function print(result: Result): number {
  for (const line of result.lines) console.log(next(line, RELAY_NEXT))
  return result.code
}

export async function main(argv: string[]): Promise<number> {
  let parsed
  try {
    // `--answer "--long ..."` 처럼 글이 - 로 시작해도 값으로 받는다
    // 글 자리에 다른 옵션 이름이 오면 글을 빠뜨린 것이다. 합치지 않아 parseArgs 가 사용법 오류를 낸다
    const omitted = argv.some((token, i) => (argv[i - 1] === "--question" || argv[i - 1] === "--answer") && token.startsWith("--") && Object.hasOwn(OPTIONS, token.slice(2)))
    parsed = parseArgs({ args: expandArgs(argv, OPTIONS, omitted ? [] : ["question", "answer"]), allowPositionals: true, options: OPTIONS })
  } catch (e) {
    console.error(`${(e as Error).message}\n${USAGE}\n다음: orch relay <동작> --help 로 옵션을 확인한다`)
    return 2
  }
  const { values, positionals } = parsed
  if (values.help) {
    const doc = { ask: RELAY_ASK, close: RELAY_CLOSE, answer: RELAY_ANSWER, show: RELAY_SHOW, status: RELAY_STATUS }[positionals[0] ?? ""]
    console.log(doc ? renderHelp(doc) : USAGE)
    return 0
  }
  // orch 실행기는 위치 인자를 ask 는 --item, 나머지는 --id 로 넘긴다. 스크립트를 직접 부를 때는 위치 인자도 받는다
  const [verb, positional, ...rest] = positionals
  const target = values.item ?? values.id ?? positional
  const repo = resolve(values.repo ?? ".")
  const board = values.board ? resolve(values.board) : boardPath(repo)
  try {
    if ((values.item ?? values.id) !== undefined && positional !== undefined) rest.unshift(positional)
    if (rest.length > 0) throw new Usage(`인자가 너무 많다: ${rest.join(" ")}`)
    if (verb === "status") {
      if (target) throw new Usage("status 는 인자를 받지 않는다")
      for (const r of readRelays(repo)) {
        if (r.state === "open" || (r.role === "ask" && r.state === "answered" && !r.deliveredAt)) console.log(`RELAY-STATUS ${r.id} ${r.role} ${r.state} ${r.item ?? r.issue}`)
      }
      return 0
    }
    if (verb === "show") {
      if (!target) throw new Usage("show 는 질문 번호를 받는다")
      return await locked(lockFile(repo), () => {
        const rec = readRelay(repo, target)
        if (!rec) {
          console.log(next(`RELAY-REFUSED ${target} 질문 기록이 없다`, RELAY_NEXT))
          return 1
        }
        if (values.delivered) {
          if (rec.role !== "ask") {
            console.log(next(`RELAY-REFUSED ${target} --delivered 는 원격 인스턴스의 질문 기록에만 쓴다`, RELAY_NEXT))
            return 1
          }
          rec.deliveredAt ??= new Date().toISOString()
          writeRelay(repo, rec)
        }
        console.log(JSON.stringify(rec))
        return 0
      })
    }
    const env = handoffEnv(repo, board)
    if (verb === "ask") {
      const kind = values.fallback ? "notice" : (values.kind ?? (values.revise ? readRelay(repo, values.revise)?.kind : undefined) ?? "decision")
      if (kind !== "decision" && kind !== "confirm" && kind !== "notice") throw new Usage("--kind 는 decision 이나 confirm 이다")
      if (Boolean(values.dispatch) !== Boolean(values.message)) throw new Usage("--dispatch 와 --message 는 함께 준다")
      if (values.revise ? target : !target) throw new Usage("ask 는 항목이나 --revise <번호> 하나를 받는다")
      if (values.fallback && (values.question !== undefined || values["question-file"] !== undefined)) throw new Usage("--fallback 은 질문 본문을 받지 않는다")
      const body = text(values.question, values["question-file"], "question")
      if (!values.fallback && !body?.trim()) throw new Usage("질문 본문(--question 이나 --question-file)이 없다")
      const result = await locked(lockFile(repo), () =>
        askRelay(env, { item: target, body, kind, dispatch: values.dispatch, message: values.message, revise: values.revise, fallback: values.fallback }),
      )
      const code = print(result)
      if (result.notify && values.run) for (const line of await noticeWorker(result.notify.dispatch, result.notify.id, values.run)) console.log(line)
      return code
    }
    if (verb === "close") {
      if (!target) throw new Usage("close 는 질문 번호를 받는다")
      const by = values.by ?? "session"
      if (by !== "session" && by !== "worker") throw new Usage("--by 는 session(기본)이나 worker 다")
      const answer = text(values.answer, values["answer-file"], "answer")
      if (!answer?.trim()) throw new Usage("직접 받은 답(--answer 나 --answer-file)이 없다")
      return print(await locked(lockFile(repo), () => closeRelay(env, target, by, answer.trim())))
    }
    if (verb === "answer") {
      if (!target) throw new Usage("answer 는 질문 번호를 받는다")
      if (values.via !== undefined && values.via !== "chat" && values.via !== "card") throw new Usage("--via 는 chat 이나 card 다")
      const answer = text(values.answer, values["answer-file"], "answer")
      if (!answer?.trim()) throw new Usage("답(--answer 나 --answer-file)이 없다")
      const via = values.via as "chat" | "card" | undefined
      return print(await locked(lockFile(repo), () => answerRelay(env, target, answer, { followup: values.followup, via })))
    }
    throw new Usage(`모르는 동사다: ${verb ?? "(없음)"}`)
  } catch (e) {
    if (e instanceof Usage) {
      console.error(`${e.message}\n${USAGE}\n다음: orch relay <동작> --help 로 옵션을 확인한다`)
      return 2
    }
    if (e instanceof Refused || e instanceof ClaimError) {
      console.log(next(`RELAY-REFUSED - ${e.message}`, RELAY_NEXT))
      return 1
    }
    throw e
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
