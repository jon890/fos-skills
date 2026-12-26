// 읽지 않은 메시지를 먼저 확인하고 코디네이터에게 질문을 보낸 뒤, 답을 기다리지 않고 끝난다.
//
// 사용: worker-ask.ts [--from HANDLE] (--question TEXT | --question-file FILE)
//                    [--options CSV] [--run ID] [--force] [--decision] [--temp-ok] [--expires-at ISO]
//       worker-ask.ts --check-answer TEXT (--question TEXT | --question-file FILE)
// --question-file: 질문 본문을 파일에서 읽는다. 긴 결정 블록을 셸 인자로 붙이지 않고 파일 경로로 보내려는 것이다.
// --question 과 함께 줄 수 없고, 파일이 없거나 비었으면 사용법 오류(2)다. 공백만 있어도 빈 것이고 --question 도 같다. --decision 이면 파일 내용을 아래 규칙으로 검사한다.
// --from: 없으면 ORCA_TERMINAL_HANDLE 이고, 채웠다고 stderr 에 한 줄 알린다. 둘 다 없으면 사용법 오류(2)다.
// 질문을 보내면 worker 는 턴을 끝낸다. 답이 오면 Orca 가 worker 를 깨우고, 깬 뒤 orca orchestration check 로 읽는다.
// --decision: 사용자가 정할 결정 질문이다. 본문이 core/decision-blocks.ts 머리 주석의 형식
// (첫 줄 `결정:` 과 비지 않은 제목, `- ` 선택지 둘 이상, `권장:` 줄 하나)을 따르는지 보고, 어긋나면 묻지 않고 줄마다 stderr 에 낸다.
// `종류: 화면` 이 있는 블록은 `시안:` 에 실제 파일의 절대경로가 있어야 한다.
// 앞쪽 빈 줄은 건너뛰고 지운 채 보낸다. 첫 `결정:` 앞에 다른 줄이 있으면 그 줄을 알리고, `결정:` 줄이 없으면 첫 줄 규칙만 알린다.
// 블록 검사는 늘 `결정:` 줄마다 나눠서 한다. 블록이 여럿이면 위반 줄 앞에 `결정 블록 N:` 을 붙인다.
// 블록은 한 질문에 MAX_DECISION_BLOCKS(4, core/decision-blocks.ts)개까지다. 사용자에게 묻는 구조화 질문 도구가 한 번에 4개까지라서, 넘으면 보내지 않고 2 로 끝나며
// 「4개씩 나눠 질문마다 보낸다」 고 알린다. 앞 질문의 답이 온 뒤에 다음 질문을 보낸다.
// 답 대조: 블록이 둘 이상인 결정 질문의 답은 블록 순서대로 `D1=<고른 답>` 한 줄씩이다. 바로 받은 답(`answer: `)은 이 명령이 줄을 세고,
// 빠진 번호가 있으면 stderr 로 알린다(종료 코드는 그대로 0). 깨운 뒤 `check` 로 읽은 답은 `--check-answer <답 본문>` 에 보낸 질문
// (`--question` 이나 `--question-file`)을 함께 줘서 대조한다. 모두 있으면 `ANSWER-OK <블록 수>` 와 0, 빠졌으면 `MISSING D3,D4` 와 2 다.
// 빈 답은 블록 수와 관계없이 모든 결정이 빠진 것이다. 블록이 하나거나 없으면 `MISSING D1` 이다.
// 사용자에게 올렸다는 수락 답(core/decisions.ts 의 DECISION_ACK)이면 `ANSWER-PENDING` 과 4 다. 사용자 답이 아직 오지 않은 것이라 다시 묻지 않고 턴을 끝내 기다린다.
// 없어진 옵션: `--resume` 은 orca 를 부르지 않고 안내 한 줄과 2 로 끝난다. `--timeout-ms`, `--max-wait` 는 값을 보지 않고
// 안내 한 줄만 내고 무시한다. 옛 규칙대로 도는 worker 가 어떤 값을 넘겨도 멈추지 않게 하려는 것이다.
// 세션 임시 폴더 경로(`$TMPDIR` 값 아래, `/var/folders/`, `/private/tmp/claude-`, `/tmp/claude-`, 글자 그대로의 `$TMPDIR/`)가 질문 본문에 있으면
// 보내지 않고 2 로 끝난다. 코디네이터는 세션 임시 폴더가 달라 그 파일을 열지 못한다. 판정은 lib/spec/temp-path.ts 의 sessionTempPaths 다.
// 질문에 옛 <orch>/handoff/ 안의 절대경로가 있으면 옮긴 곳을 알리고 2 로 끝난다(lib/cleanup/legacy-handoff.ts).
// 안내는 stderr 에 낸다. 코디네이터가 읽을 파일은 `$(orch paths root)/from-workers/` 에 두고 절대경로로 적는다(공통 지시서 `handoff-path`).
// --temp-ok: 질문의 임시 경로가 코디네이터가 열 필요 없는 기록용이라는 뜻이다. 이 검사를 건너뛴다. 한 번 쓰고 끝나는 파일은
// 세션 임시 폴더에 두므로, 그 경로를 알리기만 하는 질문까지 막지 않으려는 것이다(R17, 2026-11-24).
// --expires-at: 질문에 담은 값(기기 코드처럼 사용자가 시간 안에 써야 하는 것)이 쓸 수 없게 되는 시각이다. ISO 8601 로 받는다.
// 질문 본문 끝에 `만료: <UTC ISO 시각>` 줄을 붙여 보낸다. 코디네이터의 질문 알림은 이 줄의 시각이 지나면 「만료됨」 을 붙인다(core/questions.ts 의 expiresAt).
// 시각을 읽지 못하거나 이미 지났으면 보내지 않고 2 다. 바쁨 재시도와 Run 메일함으로 대신 보내기 앞에서도 다시 보고, 그사이 지났으면 2 다. ask 는 비동기라 코디네이터를 거치는 동안 값이 만료된다(2026-11-28 기기 코드 다섯 개가 모두 만료).
// 그래서 시간 제한이 있는 값은 먼저 「준비되면 답해 달라」 는 준비 신호를 묻고, 답을 받은 뒤 새 값을 내 이 옵션과 함께 보낸다.
// 종료: 0 보냈다(`ASKED <질문 id>`) 또는 바로 답을 받았다(`answer: `), 2 사용법·실행 오류(--decision 형식 위반, --resume, 다시 불러도 바쁜 Orca,
// 끝난 dispatch 가 아닌 ask 실패 포함), 3 Run 메일함으로 대신 보냄, 4 --check-answer 의 답이 수락 답이라 사용자 답을 더 기다림, 5 읽지 않은 코디네이터 메시지가 있어 묻지 않음.
// 2 에는 질문이 닿았는지 확인하지 못한 경우도 든다. ask 가 0 으로 끝났는데 답도 질문 ID 도 없거나, 시간 초과인데 질문 ID 가 없거나,
// Run 메일함으로 대신 보낸 send 가 메시지 ID 를 내지 않은 경우다. 답 없이 0 을 내면 worker 가 물었다고 믿고 넘어간다.
// ORCA로 CLI, ORCH_ASK_SEEN으로 읽은 메시지 기록 경로를 바꾼다.
// orca orchestration 명령에는 --full 을 붙인다(lib/orca.ts 의 withFull). 줄인 보기는 from_handle, thread_id 를 빼 답을 찾지 못한다.
//
// ask 호출: `--timeout-ms askReturnMs()`(기본 5000, ORCH_ASK_RETURN_MS 로 바꾼다. 테스트용)로 한 번 부른다. `--wait` 는 주지 않는다.
// Orca 는 살아 있는 worker 의 새 질문은 바로 돌려주고 끝난 worker 의 ask 는 답이 올 때까지 막아 두므로, 짧게 끊고 질문은 남긴다.
//
// 출력: 답이 바로 오면 첫 줄이 `answer: <답 본문>` 이고 그 뒤에 ask 의 출력이 온다.
// 질문만 보냈으면 첫 줄이 `ASKED <질문 id>` 이고 그 뒤에 ask 의 출력이 온다. 짧은 출력(진입점의 orch worker ask, lib/output.ts)은 첫 줄만 낸다.
// 질문이 닿았는지 모르면 `NO-ANSWER -`, Run 메일함으로 대신 보내면 `SENT-RUN <보낸 id>` 다. 종료 코드 5 의 읽지 않은 메시지는 그대로다.
//
// ask 실패의 종류: 실패한 ask 출력의 `error.code`(JSON 이 없으면 글 속의 코드 낱말)로 구분한다.
//     바쁨(BUSY_CODES, 글에 `retry with backoff` 가 든 것)  Orca 가 요청을 받지 않았다. dispatch 는 살아 있다.
//                 ORCH_ASK_BUSY_MS(기본 5000)부터 두 배씩 늘려 BUSY_TRIES 번까지 같은 ask 를 다시 부른다. 그래도 바쁘면 2 다
//     끝난 dispatch(DISPATCH_GONE)이거나 코드를 읽지 못함  Run 메일함으로 대신 보낸다(아래 「대신 보내기」). 코드 없는 옛 출력도 여기다
//     그 밖의 코드  대신 보내지 않고 2 다. 살아 있는 dispatch 의 질문을 메일함으로 보내면 답이 ask 스레드에 오지 않는다(2026-11-02)
//
// 시간 초과: ask 출력의 timedOut 이나 `timed out`, 또는 이 명령이 ask 를 끊은 경우다. 질문 ID 가 있으면 질문이 남은 것이라 `ASKED` 로 끝난다.
// 없으면 닿았는지 몰라 `NO-ANSWER -` 와 2 이고, 실패로 보고 Run 메일함으로 대신 보내지 않는다. 질문이 이미 저장됐으면 같은 질문이 두 번 간다.
//
// 옵션은 고유 접두로 줄여 쓸 수 있고 `--question "- 선택지"` 처럼 값이 - 로 시작해도 받는다(lib/args.ts).
//
// orca 의 JSON 출력에서 값을 꺼내는 규칙:
//     답 본문       ask 결과의 answer, reply, response 차례. 값이 객체면 그 안의 answer, body, text 차례
//     질문 메시지 ID ask 결과의 messageId, 없으면 id
//     Run           check 결과의 runId
//     읽지 않은 메시지 check --peek 결과에서 heartbeat 와 자기가 보낸 것을 뺀 메시지. ORCH_ASK_SEEN 파일에 든 ID 는 건너뛰고,
//                   보인 ID 를 그 파일에 더한다. worker 가 `check` 로 읽어도 ack 하지 않으면 --peek 에 계속 남아(실측),
//                   한 번 보여 준 메시지로 다시 막지 않으려는 것이다.
//                   조회가 실패하면(0 이 아닌 종료, `ok: false`, JSON 없음) stderr 로 알리고 묻는다. 묻지 않고 끝내면 조회 한 번의 실패로
//                   worker 가 멈춘다. 못 본 메시지는 읽지 않은 채 남아 worker 가 `check` 로 읽을 수 있다
//     출력 앞뒤에 다른 줄이 섞여도 마지막 JSON 객체를 읽는다. JSON 이 없으면 값이 없는 것으로 본다(읽지 않은 메시지 조회는 실패로 본다)

import { objectOr } from "../core/json.ts"
import { isDecisionAck } from "../core/decisions.ts"
import { appendFileSync, existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { legacyHandoffRefusals } from "../lib/cleanup/legacy-handoff.ts"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { failureDetail, orcaBin, withFull } from "../lib/orca.ts"
import { run, runAsync } from "../lib/proc.ts"
import { short } from "../lib/output.ts"
import { sessionTempPaths } from "../lib/spec/temp-path.ts"
import { pyStr as text } from "../lib/py.ts"
import { senderOf } from "../core/message-fields.ts"
import { EXPIRY_PREFIX, expiryTime } from "../core/questions.ts"
import { decisionBlocks, decisionLines, decisionProblems as blockFormatProblems, LINE_BREAK, missingAnswers } from "../core/decision-blocks.ts"
import { renderHelp } from "../lib/help/format.ts"
import { ASK } from "../lib/help/worker.ts"

const decisionProblems = (question: string): string[] => blockFormatProblems(question, { isFile })

// 답을 받은 출력. 첫 줄이 `answer: <답>` 이고, 지금 출력은 그 뒤에 ask 의 출력을 잇는다. 짧은 출력은 첫 줄만이다

function answered(answer: string, output: string): void {
  process.stdout.write(short() ? `answer: ${answer}\n` : `answer: ${answer}\n${output}\n`)
}

// 질문만 보낸 출력. 첫 줄이 `ASKED <질문 id>` 이고, 지금 출력은 그 뒤에 ask 의 출력을 잇는다. 짧은 출력은 첫 줄만이다
function asked(id: string, output: string): void {
  process.stdout.write(short() ? `ASKED ${id}\n` : `ASKED ${id}\n${output}\n`)
}

const USAGE = renderHelp(ASK)
// ask 가 바로 돌아오게 주는 --timeout-ms. 끝난 worker 의 ask 는 Orca 가 답이 올 때까지 막아 두므로 짧게 끊는다(머리 주석).
// ORCH_ASK_RETURN_MS 는 이 값을 바꾼다. 테스트만 쓴다. 테스트가 main 을 같은 프로세스에서 부르므로 부를 때마다 읽는다
const askReturnMs = (): number => Number(process.env.ORCH_ASK_RETURN_MS) || 5_000
// ask 호출 제한은 askReturnMs 에 orca 자체의 여유를 더한 시간이다. ORCH_ASK_SLACK_MS 는 이 여유를 바꾼다. 테스트만 쓴다
const askSlackMs = (): number => Number(process.env.ORCH_ASK_SLACK_MS) || 120_000
// Python 의 str.splitlines 와 같은 줄 경계다. 결정 질문 형식 판정이 옛 명령과 같게 한다
// Orca 가 요청을 받지 않고 돌려보낸 바쁨 코드. 받지 않았으니 같은 질문을 다시 보내도 두 번 가지 않는다
const BUSY_CODES = new Set(["runtime_busy", "remote_runtime_busy", "runtime_rpc_queue_overloaded"])
// 이 코드로 실패한 ask 만 끝난 dispatch 로 보고 Run 메일함으로 대신 보낸다
const DISPATCH_GONE = new Set(["dispatch_inactive", "dispatch_not_found"])
const BUSY_TRIES = 5
// 바쁨 재시도의 첫 대기. ORCH_ASK_BUSY_MS 로 바꾼다(테스트가 줄인다)
const busyMs = (): number => Number(process.env.ORCH_ASK_BUSY_MS) || 5_000

type Json = Record<string, unknown>

// 출력 전체, 그다음 마지막 줄부터 차례로 JSON 객체를 찾는다. 그 result 를 낸다(없으면 객체 자체).
// orca --json 은 성공과 실패 모두 JSON 을 stdout 에 낸다. 부르는 쪽은 stdout 만 넘긴다.
// stderr 를 합치면 옛 설치본 경고(lib/bundle.ts 의 STALE-BUNDLE) 한 줄만 섞여도 질문 ID 를 놓쳐 같은 질문을 다시 보내게 된다(2026-12-07 실측)
function load(text: string): Json {
  const found = envelopeOf(text)
  return found ? (objectOr("result" in found ? found.result : found, null) ?? {}) : {}
}

// 출력에서 찾은 JSON 객체 자체. 없으면 null 이다
function envelopeOf(text: string): Json | null {
  const lines = text.split(LINE_BREAK)
  for (const candidate of [text, ...lines.reverse()]) {
    let data: unknown
    try {
      data = JSON.parse(candidate)
    } catch {
      continue
    }
    const found = objectOr(data, null)
    if (found) return found
  }
  return null
}

function bodyOf(value: unknown): string {
  if (typeof value === "string") return value
  const found = objectOr(value, null)
  if (found) {
    for (const key of ["answer", "body", "text"]) if (typeof found[key] === "string") return found[key] as string
  }
  return ""
}

function messages(result: Json): Json[] {
  const list = Array.isArray(result.messages) ? result.messages : []
  return list.map((value) => objectOr(value, null)).filter((m): m is Json => m !== null && m.type !== "heartbeat")
}

function answerOf(output: string): string {
  const result = load(output)
  for (const key of ["answer", "reply", "response"]) {
    const found = bodyOf(result[key])
    if (found) return found.trim()
  }
  return ""
}

function messageIdOf(output: string): string {
  const result = load(output)
  return String(result.messageId || result.id || "").trim()
}

// send 결과의 메시지 ID. 전체 기록은 message.id, 줄인 보기는 messageId 다
function sentIdOf(output: string): string {
  const result = load(output)
  return String(objectOr(result.message, null)?.id || result.messageId || result.id || "").trim()
}

// 실패한 ask 의 오류 코드. stdout JSON 의 error.code, 없으면 stdout 과 stderr 글 속의 알려진 코드 낱말이다. 못 읽으면 빈 문자열이다
function errorCodeOf(stdout: string, output: string): string {
  const code = objectOr(load(stdout).error, null)?.code
  if (typeof code === "string" && code) return code
  const word = /\b(?:remote_)?runtime_busy\b|\bruntime_rpc_queue_overloaded\b|\bdispatch_(?:inactive|not_found)\b/.exec(output)
  if (word) return word[0]
  return /retry with backoff/i.test(output) ? "runtime_busy" : ""
}

function runIdOf(output: string): string {
  return String(load(output).runId || "").trim()
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function unreadOf(output: string, sender: string, seenFile: string): string {
  const seen = new Set(isFile(seenFile) ? readFileSync(seenFile, "utf8").split(/\s+/).filter(Boolean) : [])
  const lines: string[] = []
  const shown: string[] = []
  for (const m of messages(load(output))) {
    if (senderOf(m) === sender || seen.has(String(m.id))) continue
    lines.push(`[${text(m.type)}] ${m.subject || ""} (${text(m.id)}, ${m.created_at || ""})`)
    lines.push(String(m.body || ""))
    shown.push(text(m.id))
  }
  if (shown.length) {
    try {
      appendFileSync(seenFile, shown.map((id) => `${id}\n`).join(""))
    } catch {
      // 기록하지 못해도 메시지는 보였다. 다음 호출이 같은 메시지로 한 번 더 멈출 뿐이다
    }
  }
  return lines.join("\n").trim()
}

function err(line: string): void {
  process.stderr.write(`${line}\n`)
}

export async function main(argv: string[]): Promise<number> {
  let values
  try {
    const optionSpec = {
      from: { type: "string" },
      question: { type: "string", default: "" },
      "question-file": { type: "string", default: "" },
      "check-answer": { type: "string" },
      // 없어진 옵션. 모르는 옵션 오류가 나지 않게 받기만 한다
      resume: { type: "string", default: "" },
      options: { type: "string", default: "" },
      run: { type: "string", default: "" },
      "timeout-ms": { type: "string" },
      "max-wait": { type: "string" },
      force: { type: "boolean", default: false },
      decision: { type: "boolean", default: false },
      "temp-ok": { type: "boolean", default: false },
      "expires-at": { type: "string" },
      help: { type: "boolean", short: "h" },
    } as const
    // `--question "- 선택지"` 처럼 값이 - 로 시작해도 값으로 받는다
    const joined = ["from", "question", "question-file", "check-answer", "resume", "options", "run", "timeout-ms", "max-wait", "expires-at"]
    values = parseArgs({ args: expandArgs(argv, optionSpec, joined), options: optionSpec }).values
  } catch (e) {
    err(`${USAGE}\nworker-ask: ${(e as Error).message}`)
    return 2
  }
  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  // 질문 본문은 --question 이나 --question-file 중 하나다. 파일은 끝 줄바꿈 하나만 뗀다
  let question = values.question as string
  const questionFile = values["question-file"] as string
  if (questionFile) {
    if (question) {
      err(`${USAGE}\nworker-ask: --question 과 --question-file 은 함께 줄 수 없다`)
      return 2
    }
    try {
      question = readFileSync(questionFile, "utf8").replace(/\r?\n$/, "")
    } catch {
      err(`${USAGE}\nworker-ask: --question-file 을 읽을 수 없다: ${questionFile}`)
      return 2
    }
    if (!question.trim()) {
      err(`${USAGE}\nworker-ask: --question-file 이 비었다: ${questionFile}`)
      return 2
    }
  }
  if (question && !question.trim()) {
    err(`${USAGE}\nworker-ask: --question 이 비었다`)
    return 2
  }
  const checked = values["check-answer"]
  if (checked !== undefined) {
    if (!question) {
      err(`${USAGE}\nworker-ask: --check-answer 는 보낸 질문(--question 이나 --question-file)과 함께 준다`)
      return 2
    }
    if (isDecisionAck(checked)) {
      process.stdout.write("ANSWER-PENDING\n")
      err("worker-ask: 사용자에게 올렸다는 알림이고 사용자 답은 아직 오지 않았다. 정하거나 다시 묻지 않고 턴을 끝낸다. 사용자의 답은 같은 질문에 다시 온다")
      return 4
    }
    const count = decisionBlocks(decisionLines(question)).length
    if (!checked.trim()) {
      process.stdout.write(`MISSING ${Array.from({ length: Math.max(count, 1) }, (_, i) => `D${i + 1}`).join(",")}\n`)
      err("worker-ask: 대조할 답이 비었다. orca orchestration check 로 답 본문을 다시 읽어 준다. 온 답이 정말 비었을 때만 코디네이터에게 다시 묻는다")
      return 2
    }
    const missing = missingAnswers(question, checked)
    if (missing.length) {
      process.stdout.write(`MISSING ${missing.join(",")}\n`)
      err(`worker-ask: 답에 빠진 결정이 있다(${missing.join(", ")}). 빠진 결정만 코디네이터에게 다시 묻는다`)
      return 2
    }
    process.stdout.write(`ANSWER-OK ${count}\n`)
    return 0
  }
  const sender = values.from || process.env.ORCA_TERMINAL_HANDLE?.trim() || undefined
  if (sender === undefined) {
    err(`${USAGE}\nworker-ask: --from 이 필요하다. dispatch 머리말의 값을 쓰거나 ORCA_TERMINAL_HANDLE 이 있는 터미널에서 부른다`)
    return 2
  }
  if (!values.from) err(`worker-ask: --from 을 ORCA_TERMINAL_HANDLE 로 채웠다: ${sender}`)
  if (values.resume) {
    err("worker-ask: --resume 은 없어졌다. 질문을 보낸 뒤 턴을 끝내면 Orca 가 답과 함께 깨운다. orch worker ask --help 에서 답을 확인하는 방법을 본다")
    return 2
  }
  if (values["timeout-ms"] !== undefined || values["max-wait"] !== undefined) {
    err("worker-ask: --timeout-ms, --max-wait 는 없어진 옵션이라 무시했다")
  }
  const options = values.options as string
  if (!question) {
    err(`${USAGE}\nworker-ask: --question 이나 --question-file 이 필요하다`)
    return 2
  }
  const temps = values["temp-ok"] ? [] : sessionTempPaths(question)
  if (temps.length) {
    for (const path of temps) err(`worker-ask: 질문에 세션 임시 폴더 경로가 있어 보내지 않았다: ${path}`)
    err(
      'worker-ask: 코디네이터는 세션 임시 폴더가 달라 그 파일을 열지 못한다. 코디네이터가 읽을 파일이면 "$(orch paths root)/from-workers/" 로 옮기고 그 절대경로로 다시 보낸다. 읽을 필요 없는 기록용 경로면 --temp-ok 를 붙인다',
    )
    return 2
  }
  // 옛 handoff/ 는 더 읽지 않는다. 질문의 옛 경로마다 옮긴 곳을 알리고 2 로 끝난다(lib/cleanup/legacy-handoff.ts)
  const legacy = legacyHandoffRefusals(question, process.cwd())
  if (legacy.length) {
    for (const line of legacy) err(`worker-ask: ${line}`)
    return 2
  }
  if (values.decision) {
    const problems = decisionProblems(question)
    if (problems.length) {
      for (const problem of problems) err(`worker-ask: --decision 형식 위반: ${problem}`)
      err(USAGE)
      return 2
    }
    // 보드는 첫 줄을 결정 제목으로 읽으므로 건너뛴 앞쪽 빈 줄은 보내지 않는다
    // 검사(decisionProblems)와 같이 trim() 으로 빈 줄을 본다. 전각 공백만 있는 줄도 지운다
    for (let m = LINE_BREAK.exec(question); m && question.slice(0, m.index).trim() === ""; m = LINE_BREAK.exec(question)) {
      question = question.slice(m.index + m[0].length)
    }
  }
  const expires = values["expires-at"]
  let deadline: number | null = null
  // 바쁨 재시도와 대신 보내기 앞에서도 다시 본다. 기다리는 동안 만료된 값을 보내고 ASKED 로 끝나지 않게 한다
  const expiredBeforeSend = (): boolean => {
    if (deadline === null || deadline > Date.now()) return false
    err(`worker-ask: --expires-at ${expires} 이 보내기 전에 지나 보내지 않았다. 새 값을 내기 전에 「준비되면 답해 달라」 는 준비 신호를 먼저 묻는다`)
    return true
  }
  if (expires !== undefined) {
    const at = expiryTime(expires)
    if (at === null) {
      err(`${USAGE}\nworker-ask: --expires-at 을 시각으로 읽지 못했다: ${expires}. 시간대를 붙인 ISO 8601(예: 2026-11-28T01:48:00Z)로 준다`)
      return 2
    }
    if (at <= Date.now()) {
      err(`worker-ask: --expires-at ${expires} 이 이미 지나 보내지 않았다. 새 값을 내기 전에 「준비되면 답해 달라」 는 준비 신호를 먼저 묻는다`)
      return 2
    }
    deadline = at
    question = `${question}\n${EXPIRY_PREFIX} ${new Date(at).toISOString()}`
  }
  const orca = orcaBin()
  const peek = () => run([orca, ...withFull(["orchestration", "check", "--terminal", sender, "--peek", "--json"])])
  const first = peek()
  if (!values.force) {
    const seen = process.env.ORCH_ASK_SEEN || join(process.env.TMPDIR || "/tmp", `orch-worker-ask-${sender}.seen`)
    const unread = unreadOf(first.stdout, sender, seen)
    if (unread) {
      process.stdout.write(`${unread}\n`)
      err("worker-ask: 읽지 않은 코디네이터 메시지가 있어 묻지 않았다. 위 메시지를 읽고도 물어야 하면 같은 명령을 다시 부른다")
      return 5
    }
    // 조회 실패는 메시지가 없다는 뜻이 아니다. 알리되 질문은 막지 않는다(머리 주석의 「읽지 않은 메시지」)
    const envelope = envelopeOf(first.stdout)
    if (first.code !== 0 || !envelope || envelope.ok === false) {
      err(
        `worker-ask: 읽지 않은 메시지를 조회하지 못했다(${failureDetail(first.stdout, first.stderr) || `종료 코드 ${first.code}`}). 이미 온 지시나 답이 있을 수 있으니 턴을 끝내기 전에 orca orchestration check 로 확인한다. 질문은 그대로 보낸다`,
      )
    }
  }
  let busy = 0
  while (true) {
    if (expiredBeforeSend()) return 2
    const askArgs = ["orchestration", "ask", "--from", sender, "--question", question, "--timeout-ms", String(askReturnMs()), "--json"]
    if (options) askArgs.push("--options", options)
    const limitMs = askReturnMs() + askSlackMs()
    // 동기 run 은 TERM 을 무시하는 자식을 끝까지 기다린다(lib/proc.ts). runAsync 는 유예 뒤 KILL 을 보내 시간 초과로 돌아온다
    const done = await runAsync([orca, ...withFull(askArgs)], { timeoutMs: limitMs })
    const output = done.stdout + done.stderr
    const messageId = messageIdOf(done.stdout)
    // 끊은 ask 는 질문을 이미 보냈을 수 있다. 아래 실패 경로(Run 메일함으로 대신 보내기)로 가지 않게 시간 초과를 먼저 본다.
    // run 이 끊으면 출력이 비어 코드 없는 실패로 보이기 때문이다
    if (done.timedOut) err(`worker-ask: ask 가 ${limitMs}ms 안에 끝나지 않아 끊었다`)
    const answer = done.code === 0 ? answerOf(done.stdout) : ""
    // 답을 받았으면 답 글에 든 timed out 을 시간 초과로 읽지 않는다
    if (done.timedOut || (!answer && /"timedOut"\s*:\s*true|timed out/.test(output))) {
      if (messageId) {
        asked(messageId, output)
        err(`worker-ask: 질문 ${messageId} 를 보냈다. 턴을 끝낸다. 답이 오면 Orca 가 깨우고, 깬 뒤 orca orchestration check 로 읽는다`)
        return 0
      }
      process.stdout.write(short() ? "NO-ANSWER -\n" : `${output}\n`)
      err("worker-ask: 질문이 닿았는지 알 수 없다. 코디네이터 답을 기다리지 말고 같은 명령을 다시 부르기 전에 orca orchestration check 로 확인한다")
      return 2
    }
    if (done.code === 0) {
      if (answer) {
        answered(answer, output)
        const missing = values.decision && !isDecisionAck(answer) ? missingAnswers(question, answer) : []
        if (missing.length) err(`worker-ask: 답에 빠진 결정이 있다(${missing.join(", ")}). 빠진 결정만 코디네이터에게 다시 묻는다`)
        return 0
      }
      if (messageId) {
        asked(messageId, output)
        err(`worker-ask: 질문 ${messageId} 를 보냈다. 턴을 끝낸다. 답이 오면 Orca 가 깨우고, 깬 뒤 orca orchestration check 로 읽는다`)
        return 0
      }
      process.stdout.write(short() ? "NO-ANSWER -\n" : `${output}\n`)
      err("worker-ask: ask 가 답도 질문 ID 도 내지 않았다. 질문이 코디네이터에 닿았는지 알 수 없어 실패로 끝낸다")
      return 2
    }
    const code = errorCodeOf(done.stdout, output)
    if (BUSY_CODES.has(code)) {
      if (busy < BUSY_TRIES) {
        const delay = busyMs() * 2 ** busy
        busy++
        err(`worker-ask: Orca 가 바빠(${code}) ask 를 받지 않았다. ${delay}ms 뒤 같은 ask 를 다시 부른다(${busy}/${BUSY_TRIES})`)
        await new Promise((resolve) => setTimeout(resolve, delay))
        continue
      }
      err(output)
      err(`worker-ask: Orca 가 ${BUSY_TRIES} 번 다시 불러도 바빠(${code}) 묻지 못했다. dispatch 는 살아 있어 메일함으로 보내지 않는다. 잠시 뒤 같은 명령을 다시 부른다`)
      return 2
    }
    err(output)
    if (code && !DISPATCH_GONE.has(code)) {
      err(`worker-ask: ask 가 ${code} 로 실패했다. 끝난 dispatch 의 오류가 아니라 Run 메일함으로 대신 보내지 않는다. 이유: ${failureDetail(done.stdout, done.stderr)}`)
      return 2
    }
    err(`worker-ask: ask 가 실패했다(${code || "코드 없음"}). Dispatch 가 끝났을 수 있어 Run 메일함으로 대신 보낸다`)
    const runId = (values.run as string) || runIdOf(peek().stdout)
    if (!runId) {
      err("worker-ask: Run 을 찾지 못했다. --run 으로 준다")
      return 2
    }
    if (expiredBeforeSend()) return 2
    const body = question + (options ? `\n선택지: ${options}` : "")
    const sent = run([orca, ...withFull(["orchestration", "send", "--from", sender, "--to", `run:${runId}`, "--type", "question", "--subject", "질문 (ask 대신 보냄)", "--body", body, "--json"])])
    if (!short()) process.stdout.write(sent.stdout)
    process.stderr.write(sent.stderr)
    if (sent.code !== 0) {
      err(`worker-ask: 대신 보내기도 실패했다: ${failureDetail(sent.stdout, sent.stderr)}`)
      return 2
    }
    const sentId = sentIdOf(sent.stdout)
    if (!sentId) {
      err("worker-ask: 대신 보낸 send 가 메시지 ID 를 내지 않았다. 질문이 코디네이터에 닿았는지 알 수 없어 실패로 끝낸다")
      return 2
    }
    if (short()) process.stdout.write(`SENT-RUN ${sentId}\n`)
    err(`worker-ask: run:${runId} 으로 보냈다(${sentId}). 답은 orca orchestration check --terminal ${sender} 로 읽는다`)
    return 3
  }
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (e: unknown) => {
      err(`worker-ask: ${(e as Error)?.stack ?? String(e)}`)
      process.exitCode = 2
    },
  )
}
