// Codex 의 답과 CLI 출력에서 환경 값, 계정 홈, 식별자를 가린다. PR 에 넣을 글은 주소까지 가리고 길이를 제한한 뒤 표시나 명령으로 읽히지 않게 바꾼다.
// 답에서 값이 줄바꿈으로 나뉘거나 대소문자가 바뀌어 올 수 있어 글자 사이의 줄바꿈을 건너뛰고 대소문자를 구분하지 않고 찾는다

import { isObject } from "../../core/json.ts"

const escape = (char: string) => char.replace(/[\\^$.*+?()[\]{}|/]/, "\\$&")

// 서로 겹치는 값도 원문에서 범위를 찾아 한 번에 가린다. 값의 공백과 줄바꿈은 무시한다
export function redactValues(text: string, values: (string | undefined)[], mask = "[가림]"): string {
  const matches: { start: number; end: number }[] = []
  for (const value of values) {
    const chars = Array.from(value?.replace(/\s+/g, "") ?? "")
    if (!chars.length) continue
    const pattern = new RegExp(`(?=(${chars.map(escape).join("\\s*")}))`, "giu")
    for (const found of text.matchAll(pattern)) matches.push({ start: found.index, end: found.index + found[1].length })
  }

  let masked = ""
  let end = 0
  for (const match of matches.sort((a, b) => a.start - b.start)) {
    if (match.start >= end) masked += text.slice(end, match.start) + mask
    end = Math.max(end, match.end)
  }
  return masked + text.slice(end)
}

// 글자 사이에 줄바꿈이 든 것까지 찾는다. 같은 줄의 빈칸은 다른 낱말로 본다
const GAP = "(?:[ \\t]*[\\r\\n\\u2028\\u2029]\\s*)?"
const spread = (atoms: string[]) => atoms.join(GAP)
const HEX = "[\\da-f]"
const UUID = [8, 4, 4, 4, 12].map((length) => spread(Array<string>(length).fill(HEX))).join(`${GAP}-${GAP}`)
// 다음 줄까지 잇는 것은 앞 조각에 숫자가 있고 다음 줄이 숫자 든 네 글자 이상으로 시작할 때다. thread-safe 뒤의 글은 남긴다
const BREAK = "[ \\t]*[\\r\\n\\u2028\\u2029]\\s*"
const TAIL = `(?:[\\w-]*\\d[\\w-]*(?:${BREAK}(?=[\\w-]*\\d)[\\w-]{4,})*|[\\w-]+)`
const ASSIGNED = new RegExp(`(\\b${spread([..."thread"])}${GAP}[_ ]${GAP}${spread([..."id"])}["']?\\s*[:=]\\s*["']?)${TAIL}`, "gi")
const NAMED = new RegExp(`\\b(?:(?:${spread([..."thread"])}${GAP}[_-]|${spread([..."task_e_"])})${GAP}${TAIL}|${UUID}\\b)`, "gi")

// digits 면 이름 꼴의 식별자 가운데 숫자가 든 것만 가린다. 사람이 읽을 설명에서 thread-safe 같은 낱말은 남긴다
export function redactIdentifiers(text: string, digits = false): string {
  return text.replace(ASSIGNED, "$1[식별자]").replace(NAMED, (found) => (digits && !/\d/.test(found) ? found : "[식별자]"))
}

function redactAddresses(text: string): string {
  return (
    text
      .replace(/\b[a-z][\w+.-]{0,30}:\/\/\S+/gi, "[주소]")
      // 끝이 글자인 도메인만 메일이다. typescript@5.4.2 같은 버전 표기는 남긴다
      .replace(/[\w.+-]{1,64}@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/gi, "[메일]")
      .replace(/(?<![\w.-])(?:www\.\S+|(?:[\w-]{1,63}\.){1,8}(?:com|net|org|io|ai|dev|app|kr|co|corp|internal|local|lan|intra)(?![\w-]|\.[a-z])(?::\d+)?(?:\/[^\s)\]"'`]*)?)/gi, "[주소]")
      .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[주소]")
      .replace(/(?<![\w.])(?:~|\/(?:Users|home))\/[^\s"'`)\]]*/g, "[경로]")
  )
}

// 주석 표시는 작업 표시로, # 번호는 이슈 연결로, @ 는 사람을 부르는 것으로 읽힌다
const inert = (text: string) =>
  text
    .replace(/<!--/g, "<! --")
    .replace(/#(?=\d)/g, "# ")
    .replace(/\bGH-(?=\d)/gi, "GH- ")
    .replace(/(?<![\w.])@(?=[\w-])/g, "@ ")

// 이보다 긴 칸은 싣지 않는다. 잘라서 가리면 경계에 걸린 값의 일부가 남는다
const INPUT_LIMIT = 20_000

function publicText(value: unknown, privateValues: (string | undefined)[], limit: number): string | undefined {
  const raw = Array.isArray(value) && value.every((item) => typeof item === "string") ? value.join("\n") : value
  if (typeof raw !== "string" || raw.length > INPUT_LIMIT) return undefined
  // 보이지 않는 글자를 먼저 빼야 그 글자로 끊은 값이 남지 않는다
  const plain = raw.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, "")
  const hidden = redactIdentifiers(redactAddresses(redactValues(plain, privateValues)), true)
  const text = inert(hidden).trim()
  return text ? Array.from(text).slice(0, limit).join("").trimEnd() : undefined
}

export type AnswerText = { title?: string; summary?: string; checks?: string }

const TITLE_LIMIT = 100
const BODY_LIMIT = 3000

// 완료 답의 설명. 쓸 칸이 하나도 없으면 undefined 다
export function answerText(answer: unknown, privateValues: (string | undefined)[]): AnswerText | undefined {
  if (!isObject(answer)) return undefined
  // 제목은 코드 블록에 넣을 수 없으므로 한 줄로 바꾸고 [skip ci] 같은 표시가 되지 않게 대괄호를 바꾼다
  const title = publicText(answer.title, privateValues, TITLE_LIMIT)?.replace(/\s+/g, " ").replace(/\[/g, "(").replace(/\]/g, ")")
  const summary = publicText(answer.summary, privateValues, BODY_LIMIT)
  const checks = publicText(answer.checks, privateValues, BODY_LIMIT)
  if (!title && !summary && !checks) return undefined
  return { ...(title ? { title } : {}), ...(summary ? { summary } : {}), ...(checks ? { checks } : {}) }
}

// 답의 글은 코드 블록 안의 인용으로만 넣는다. 닫는 낱말과 언급이 읽히지 않고, 줄 첫머리를 보는 검사가 그 줄을 읽지 않는다
export function quoted(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map(([run]) => run.length))
  const fence = "`".repeat(Math.max(3, longest + 1))
  return [`${fence}text`, ...text.split("\n").map((line) => `> ${line}`.trimEnd()), fence].join("\n")
}
