// 모델이 낸 JSON 을 검사하고 GitHub 리뷰 한 건으로 바꾼다. 네트워크를 쓰지 않는다.
// 등급의 뜻과 표시, P3 의 상한은 docs/code-review.md 가 정한다.
import { folded, inline, plain } from "./review-markdown.ts"
import { nearestSpot, type DiffFile, type Spot } from "./review-range.ts"

export const SEVERITIES = ["P0", "P1", "P2", "P3"] as const
export type Severity = (typeof SEVERITIES)[number]
export type Finding = { severity: Severity; path: string; line: number | null; title: string; body: string }
export type PreviousStatus = "fixed" | "answered" | "open"
export type Result = {
  complete: boolean
  summary: string
  findings: Finding[]
  previous: { id: number; status: PreviousStatus; note: string }[]
  // 끝까지 보지 못한 부분의 파일
  unfinished: string[]
  // 리뷰를 시작한 뒤 생겨 아무 부분도 맡지 않은 앞 지적의 수
  late: number
}
// 큰 PR 을 나눈 한 부분. threads 는 이 부분이 확인할 앞 지적이다
export type Part = { number: number; threads: number[] }
/** 부분 하나의 모델 출력과 그 부분이 맡은 파일. error 는 모델이 답하지 못한 이유이고 답했으면 비어 있다 */
export type Output = { result: string; files: string[]; error: string }
// 앞 리뷰가 단 줄 댓글 하나. id 는 스레드 첫 댓글의 번호다
export type Thread = {
  id: number
  url: string
  path: string
  line: number | null
  resolved: boolean
  body: string
  replies: { author: string; body: string }[]
}
// 리뷰 본문 끝에 숨겨 두는 기록. 다음 실행이 어디까지 봤는지 읽는다.
// reviewed 는 끝까지 본 마지막 커밋이고, 아직 없으면 null 이다. ancestor 는 그때의 공통 조상이다. settled 는 확인이 끝난 앞 지적이다.
// key 는 게시한 실행의 번호다. 게시 job 만 다시 돌린 실행이 같은 리뷰를 또 달지 않게 한다
export type Mark = { reviewed: string | null; ancestor: string | null; key: string; settled: number[] }

const COLORS: Record<Severity, string> = { P0: "🔴", P1: "🔴", P2: "🟠", P3: "🟡" }
const STATUS: Record<PreviousStatus, string> = { fixed: "✅ 반영됨", answered: "💬 답글의 근거를 확인함", open: "⏳ 남아 있음" }
const ADVICE_SHOWN = 3
// docs/code-review.md 의 "보고 형식" 이 요약 첫 줄에 적게 한 말
const GUIDE_READ = "리뷰 지침 확인"

/** P0, P1, P2 는 머지를 막는다. P3 은 수를 줄이고, 닫힌 뒤에는 다시 보지 않는다. */
const blocks = (severity: Severity) => severity !== "P3"

const rank = ({ severity }: Finding) => SEVERITIES.indexOf(severity)

// claude_args 는 작은따옴표로 감싸 넘기므로 설명에 작은따옴표를 쓰지 않는다
export const RESULT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["complete", "summary", "findings", "previous"],
  properties: {
    complete: { type: "boolean", description: "diff.txt 를 끝까지 읽고 previous.json 의 지적을 모두 봤으면 true" },
    summary: { type: "string", description: "첫 줄은 리뷰 지침 확인. 빈 줄 뒤에 변경 전체의 평가 한두 문장. complete 가 false 면 못 본 범위" },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "path", "line", "title", "body"],
        properties: {
          severity: { enum: [...SEVERITIES] },
          path: { type: "string", description: "저장소 root 기준 경로" },
          line: { type: ["integer", "null"], description: "diff.txt 에 적힌 새 파일의 줄 번호. 정할 수 없으면 null" },
          title: { type: "string", description: "무엇이 깨지는지 알 수 있는 짧은 제목. 40자 안팎" },
          body: { type: "string", description: "실패하는 상황과 고칠 방향. 합쳐 네 문장 안. 다른 파일은 경로:줄 로 쓴다" },
        },
      },
    },
    previous: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "status", "note"],
        properties: {
          id: { type: "integer", description: "previous.json 의 id" },
          status: {
            enum: ["fixed", "answered", "open"],
            description: "fixed: 코드가 고쳐졌다. answered: 답글의 근거가 코드나 문서와 맞아 고칠 것이 없다. open: 결함이 남아 있다",
          },
          note: { type: "string", description: "판단한 근거 한 문장" },
        },
      },
    },
  },
}

function filled(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== ""
}

/** 스키마를 지킨 출력인지 다시 본다. 빈 출력이나 빠진 앞 지적을 통과로 읽지 않으려는 것이다. */
export function parseResult(text: string, threads: Thread[]): Result {
  if (!text.trim()) throw new Error("모델이 구조화 출력을 내지 않았다")
  const value = JSON.parse(text) as Result
  const valid =
    typeof value?.complete === "boolean" &&
    typeof value.summary === "string" &&
    Array.isArray(value.findings) &&
    Array.isArray(value.previous) &&
    value.findings.every(
      (finding) =>
        SEVERITIES.includes(finding.severity) && typeof finding.path === "string" && (finding.line === null || Number.isInteger(finding.line)) && filled(finding.title) && filled(finding.body),
    ) &&
    value.previous.every(({ status, note }) => typeof status === "string" && Object.hasOwn(STATUS, status) && typeof note === "string")
  if (!valid) throw new Error("모델 출력이 정한 모양과 다르다")
  const answered = new Set(value.previous.map(({ id }) => id))
  return { ...value, complete: value.complete && threads.every(({ id }) => answered.has(id)), unfinished: [], late: 0 }
}

/**
 * 부분마다 낸 출력을 하나로 합친다. 모든 부분이 끝까지 봤을 때만 전체를 끝까지 본 것이다.
 * 출력이 없거나 틀린 부분이 있으면 그 이유를 모아 실패한다. 나머지만 게시하면 다시 돌릴 때 같은 지적이 두 번 달린다.
 * 이유는 ` | ` 로 나눈다. 머지 큐는 한도 문구 뒤의 초기화 시각을 이 기호 앞까지 읽는다(skills/orch/scripts/core/merge-readiness.ts 의 reviewQuotaReset).
 */
export function mergeResults(parts: Part[], outputs: Map<number, Output>, threads: Thread[]): Result {
  if (parts.length === 0) throw new Error("리뷰한 부분이 없다")
  const many = parts.length > 1
  const failed: string[] = []
  const results = parts.flatMap(({ number, threads: ids }) => {
    try {
      const output = outputs.get(number)
      if (!output) throw new Error("모델 job 의 결과를 받지 못했다. 같은 실행의 claude-review-run 로그를 본다")
      if (output.error) throw new Error(output.error)
      const result = parseResult(
        output.result,
        threads.filter(({ id }) => ids.includes(id)),
      )
      // 다른 부분이 맡은 앞 지적의 상태는 받지 않는다
      return [{ ...result, previous: result.previous.filter(({ id }) => ids.includes(id)), files: output.files }]
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      failed.push(many ? `${number}/${parts.length} 부분: ${reason}` : reason)
      return []
    }
  })
  if (failed.length > 0) throw new Error(failed.join(" | "))

  const assigned = new Set(parts.flatMap((part) => part.threads))
  const late = threads.filter(({ id }) => !assigned.has(id)).length
  const files = results.flatMap((result) => result.files)
  const findings = results.flatMap((result) => result.findings).toSorted((a, b) => rank(a) - rank(b))
  const guideRead = results.every(({ summary }) => summary.trimStart().startsWith(GUIDE_READ))
  return {
    late,
    complete: late === 0 && results.every(({ complete }) => complete),
    summary: many ? `${guideRead ? `${GUIDE_READ}\n\n` : ""}파일 ${files.length}개를 ${parts.length}번에 나눠 봤다.` : results[0].summary,
    findings: [...findings.filter(({ severity }) => blocks(severity)), ...findings.filter(({ severity }) => !blocks(severity)).slice(0, ADVICE_SHOWN)],
    previous: results.flatMap(({ previous }) => previous),
    unfinished: results.flatMap((result) => (result.complete ? [] : result.files)),
  }
}

export type ReviewComment = Spot & { body: string }
type Input = {
  result: Result
  threads: Thread[]
  last: Mark | null
  files: DiffFile[]
  head: string
  ancestor: string
  key: string
  /** 지난 리뷰 뒤의 변경만 봤으면 그 범위. 전체를 봤으면 비어 있다 */
  scope: string
  model: string
}
type Previous = Result["previous"][number] & { thread: Thread }

/** 지적은 줄 댓글로 달고, 달 줄이 없는 P3 만 본문에 쓴다. blocking 은 머지 전에 고칠 지적의 수(남은 앞 지적 포함)다. */
export function buildReview(input: Input): { body: string; comments: ReviewComment[]; blocking: number } {
  const { result, last } = input
  const byId = new Map(input.threads.map((thread) => [thread.id, thread]))
  const previous = result.previous.flatMap((entry) => {
    const thread = byId.get(entry.id)
    return thread ? [{ ...entry, thread }] : []
  })
  const findings = result.findings.toSorted((a, b) => rank(a) - rank(b))
  const left = previous.filter(({ status }) => status === "open").map(({ thread }) => gradeOf(thread.body) ?? "P2")
  const severities = [...findings.map(({ severity }) => severity), ...left]
  // 새 댓글로 다시 연 지적은 그 댓글이 이어받는다. 원래 스레드까지 남기면 실행마다 같은 댓글이 늘어난다
  const settled = previous.filter(({ status, thread }) => status !== "open" || thread.resolved).map(({ id }) => id)
  // 확인이 끝났다고 했다가 다시 남아 있다고 본 열린 지적은 기록에서 뺀다. 남기면 다음 실행이 확인하지 않고 통과시킨다
  const reverted = new Set(previous.filter(({ status, thread }) => status === "open" && !thread.resolved).map(({ id }) => id))
  const placed = findings.map((finding) => place(finding, input.files))
  const outside = placed.filter((entry) => typeof entry === "string")
  const sections = [
    plain(result.summary),
    `리뷰 모델: ${plain(input.model)}.${input.scope ? ` ${plain(input.scope)}만 봤다.` : ""}`,
    verdict(severities, left.length, result.complete),
    ...(result.complete ? [] : [unfinishedSection(result)]),
    ...previousSection(previous),
    ...(outside.length > 0 ? ["### 줄에 달 수 없는 지적", ...outside] : []),
    // 끝까지 못 본 리뷰는 본 커밋을 앞으로 옮기지 않아 다음 실행이 같은 범위를 다시 본다.
    // 확인한 앞 지적은 그대로 남긴다. 버리면 다시 연 지적을 실행마다 또 연다
    mark({
      reviewed: result.complete ? input.head : (last?.reviewed ?? null),
      ancestor: result.complete ? input.ancestor : (last?.ancestor ?? null),
      key: input.key,
      settled: [...new Set([...(last?.settled ?? []), ...settled])].filter((id) => !reverted.has(id)),
    }),
  ]
  return {
    body: sections.join("\n\n"),
    comments: [...placed.filter((entry) => typeof entry !== "string"), ...reopened(previous, input.files)],
    blocking: severities.filter(blocks).length,
  }
}

/**
 * 막는 지적은 그 줄이 PR 에 없으면 가까운 줄에 단다. 스레드가 있어야 해결할 때까지 머지를 막는다.
 * P3 은 그 줄이 없으면 본문에 둘 글을 돌려준다.
 */
function place(finding: Finding, files: DiffFile[]): ReviewComment | string {
  const { severity, path, line } = finding
  const spot = nearestSpot(files, path, line)
  const exact = spot?.path === path && spot.line === line
  const where = `\`${(line === null ? path : `${path}:${line}`).replaceAll("`", "")}\``
  const text = (location: string[]) => comment(severity, inline(finding.title), [...location, plain(finding.body)])
  if (spot && (exact || blocks(severity))) return { ...spot, body: text(exact ? [] : [where]) }
  if (blocks(severity)) throw new Error("막는 지적을 달 줄이 PR 에 없다")
  return text([where])
}

/** 첫 줄의 등급 표시는 docs/code-review.md 가 정한 모양이다. 머지 도구가 이 표시로 등급을 읽는다. */
function comment(severity: Severity, title: string, rest: string[]): string {
  return [`${COLORS[severity]} **${severity}** ${title}`, ...rest].join("\n\n")
}

/** 해결로 닫혔지만 코드에 남은 결함은 새 댓글로 다시 연다. 열린 스레드는 이미 머지를 막고 있다. */
function reopened(previous: Previous[], files: DiffFile[]): ReviewComment[] {
  return previous
    .filter(({ status, thread }) => status === "open" && thread.resolved)
    .map(({ note, thread }) => {
      const spot = nearestSpot(files, thread.path, thread.line)
      if (!spot) throw new Error("막는 지적을 달 줄이 PR 에 없다")
      return { ...spot, body: comment(gradeOf(thread.body) ?? "P2", titleOf(thread), [`해결로 닫힌 [앞 지적](${thread.url})이 코드에 남아 있다. ${inline(note)}`]) }
    })
}

// 우리가 단 댓글의 첫 줄. 등급은 색이 아니라 글자로 읽는다
const FIRST_LINE = /^(?:🔴|🟠|🟡) \*\*(P[0-3])\*\*(.*)$/u

export function gradeOf(body: string): Severity | null {
  return (FIRST_LINE.exec(body.split("\n")[0].trim())?.[1] as Severity | undefined) ?? null
}

/** 우리가 단 제목은 이미 이스케이프한 글이라 그대로 쓴다. */
function titleOf({ body, path }: Thread): string {
  return FIRST_LINE.exec(body.split("\n")[0].trim())?.[2].trim() || inline(path)
}

/** 등급을 읽지 못한 지적은 막는 것으로 본다. */
function blocksMerge(body: string): boolean {
  return blocks(gradeOf(body) ?? "P2")
}

/** 닫힌 P3 은 고칠지를 작성자가 정한 것이라 다시 확인하지 않는다. */
export function needsCheck({ body, resolved }: Pick<Thread, "body" | "resolved">): boolean {
  return !resolved || blocksMerge(body)
}

/** 모델을 부르지 않은 실행에서 아직 머지를 막는 앞 지적. 고쳐졌다고 확인한 것은 열려 있어도 뺀다. */
export function stillBlocking(threads: Thread[], settled: number[]): Thread[] {
  return threads.filter(({ id, resolved, body }) => !resolved && !settled.includes(id) && blocksMerge(body))
}

/** 머지 판단은 모델에게 묻지 않고 건수로 정한다. 덜 본 리뷰라도 이미 찾은 지적은 고쳐야 한다. */
function verdict(severities: Severity[], left: number, complete: boolean): string {
  const head = severities.some(blocks) ? "머지 전에 고쳐야 한다" : complete ? "머지를 막는 지적이 없다" : "판단을 미룬다"
  const counts = SEVERITIES.map((grade) => `${grade} ${severities.filter((severity) => severity === grade).length}건`).join(", ")
  return `**${head}**: ${counts}${left > 0 ? ` (남은 앞 지적 ${left}건 포함)` : ""}`
}

function unfinishedSection({ unfinished: files, late }: Result): string {
  const text = `⚠️ 볼 범위를 끝까지 보지 못했다. 체크를 실패로 두고 다음 실행이 다시 본다.${late > 0 ? ` 리뷰를 시작한 뒤 생긴 앞 지적 ${late}건은 확인하지 않았다.` : ""}`
  if (files.length === 0) return text
  return `${text}\n\n${folded(`끝까지 보지 못한 부분의 파일 ${files.length}개`, files.map((file) => `- ${inline(`\`${file}\``)}`).join("\n"))}`
}

function previousSection(previous: Previous[]): string[] {
  if (previous.length === 0) return []
  const list = previous.map(({ status, note, thread }) => `- ${STATUS[status]}: [${titleOf(thread)}](${thread.url}) ${inline(note)}`)
  return [folded(`앞 지적 ${previous.length}건을 확인한 결과`, list.join("\n"))]
}

function mark(value: Mark): string {
  return `<!-- claude-review ${JSON.stringify(value)} -->`
}

/** 본문 맨 끝의 기록만 읽는다. */
export function readMark(body: string): Mark | null {
  const match = /<!-- claude-review (\{"reviewed":(?:"[0-9a-f]{40}"|null),"ancestor":(?:"[0-9a-f]{40}"|null),"key":"[0-9a-f-]*","settled":\[[\d,]*\]\}) -->\s*$/.exec(body)
  return match ? (JSON.parse(match[1]) as Mark) : null
}
