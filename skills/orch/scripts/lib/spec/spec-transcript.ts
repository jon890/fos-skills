// Claude Code 대화 기록(JSONL)에서 이 세션이 다룬 스펙과 그 독립 검토 상태를 읽는다. 사용처: lib/spec/spec-card-raise.ts.
//
// 다룬 스펙: Write, Edit, MultiEdit 가 고쳤거나 검토 에이전트의 지시에 경로가 적힌 docs/ 아래의 spec.md 다.
// 검토 호출: 에이전트 타입이 critic 으로 끝나거나, 지시에 spec 의 독립 검토자 문장(references/interview.md)이 있는 Agent 호출이다.
// 상태는 그 스펙을 적은 마지막 검토 호출의 것이다.
//   running: 결과가 아직 없거나, 비동기로 띄우고 완료 알림(<task-notification>)이 아직 없다
//   done: 결과를 받았거나 완료 알림의 status 가 completed 다
//   none: 검토 호출이 없거나 실패했다

import { closeSync, openSync, readSync } from "node:fs"
import { normalize, resolve } from "node:path"
import { StringDecoder } from "node:string_decoder"
import { isObject } from "../../core/json.ts"
import { isSpecPath } from "./spec-card.ts"

export type Review = "none" | "running" | "done"

const REVIEW_SENTENCE = "이 스펙만 읽고 기술 설계에 들어간다고 가정한다"
const SPEC_TOOL = /"name":\s*"(?:Write|Edit|MultiEdit|Agent|Task)"/
const SPEC_MENTION = /[^\s`'"()<>[\]{}|,]*spec\.md/g

export function specMentions(text: string): string[] {
  return (text.match(SPEC_MENTION) ?? []).map((path) => path.replace(/^(?:[^/]*(?:[@*=→‘《〈「『“]|:(?!\/\/)))?_*/u, ""))
}

// 검토 지시에 적은 경로가 그 파일을 가리키는지. 워크트리마다 앞부분이 달라 docs/ 아래로 비교한다.
// 이름만 찾으면 `social-login/spec.md` 의 검토를 `login/spec.md` 의 검토로 센다
function mentions(prompt: string, file: string): boolean {
  return specMentions(prompt).some((path) => {
    const written = normalize(path)
    const docs = [...written.matchAll(/(?<![A-Za-z0-9._-])docs\//g)].map((m) => written.slice(m.index))
    const tails = docs.length ? docs : [written.replace(/^(?:\.{0,2}\/)+/, "")]
    return tails.some((tail) => tail.includes("/") && file.endsWith(`/${tail}`))
  })
}

type Call = { id: string; prompt: string; state: Review }

const CHUNK_BYTES = 1024 * 1024

// 대화 기록은 512MB 를 넘기도 해 문자열 하나로 읽지 못한다(2026-12-24 실측). 조각으로 읽어 한 줄씩 낸다. 읽지 못하면 던진다
export function* transcriptLines(file: string, chunkBytes = CHUNK_BYTES): Generator<string> {
  const fd = openSync(file, "r")
  try {
    const buffer = Buffer.alloc(chunkBytes)
    const decoder = new StringDecoder("utf8")
    let rest = ""
    for (let size = readSync(fd, buffer, 0, chunkBytes, null); size > 0; size = readSync(fd, buffer, 0, chunkBytes, null)) {
      const lines = (rest + decoder.write(buffer.subarray(0, size))).split("\n")
      rest = lines.pop() ?? ""
      yield* lines
    }
    rest += decoder.end()
    if (rest) yield rest
  } finally {
    closeSync(fd)
  }
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((block) => (isObject(block) && typeof block.text === "string" ? block.text : "")).join("\n")
}

// 파일 경로(절대경로)마다 검토 상태. 읽지 못하는 줄은 건너뛴다
export function specActivity(lines: Iterable<string>, cwd: string): Map<string, Review> {
  const written = new Set<string>()
  const calls: Call[] = []
  const byId = new Map<string, Call>()
  for (const line of lines) {
    // 긴 기록에서 턴마다 도는 시간을 줄이려고 스펙을 적은 도구 호출과 검토 호출의 결과가 든 줄만 푼다
    const interesting = (line.includes("spec.md") && SPEC_TOOL.test(line)) || calls.some((call) => line.includes(call.id))
    if (!interesting) continue
    let record: unknown
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (!isObject(record)) continue
    const base = typeof record.cwd === "string" && record.cwd ? record.cwd : cwd
    const message = isObject(record.message) ? record.message : null
    for (const block of Array.isArray(message?.content) ? message.content : []) {
      if (!isObject(block)) continue
      if (block.type === "tool_use" && isObject(block.input)) {
        const { file_path: file, prompt, subagent_type: type } = block.input
        if ((block.name === "Write" || block.name === "Edit" || block.name === "MultiEdit") && typeof file === "string" && isSpecPath(file)) written.add(resolve(base, file))
        if ((block.name === "Agent" || block.name === "Task") && typeof block.id === "string" && typeof prompt === "string") {
          if (!/(^|:)critic$/.test(String(type ?? "")) && !prompt.includes(REVIEW_SENTENCE)) continue
          const call: Call = { id: block.id, prompt, state: "running" }
          calls.push(call)
          byId.set(call.id, call)
          for (const path of specMentions(prompt)) if (isSpecPath(path)) written.add(resolve(base, path))
        }
      } else if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
        const call = byId.get(block.tool_use_id)
        if (call) call.state = block.is_error === true ? "none" : resultText(block.content).startsWith("Async agent launched") ? "running" : "done"
      }
    }
    // 완료 알림은 줄 종류(queue-operation, attachment, user)가 여럿이라 원문에서 읽는다
    if (line.includes("<task-notification>")) {
      for (const notice of line.split("<task-notification>").slice(1)) {
        const call = byId.get(/<tool-use-id>([^<]+)<\/tool-use-id>/.exec(notice)?.[1] ?? "")
        const status = /<status>([^<]+)<\/status>/.exec(notice)?.[1]
        if (call && status) call.state = status === "completed" ? "done" : "none"
      }
    }
  }
  return new Map(
    [...written].map((file) => {
      const last = calls.findLast((call) => mentions(call.prompt, file))
      return [file, last?.state ?? "none"]
    }),
  )
}
