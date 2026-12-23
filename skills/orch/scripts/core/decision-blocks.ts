// 사용자 결정 질문 블록의 나누기, 형식 검사, 답 줄 대조. 파일을 읽지 않는다. 시안 파일이 있는지는 부르는 쪽이 isFile 로 넘긴다.
// 형식의 원본은 docs/data-schema.md "사용자 결정 질문 형식" 이다. worker/worker-ask.ts 의 --decision 과 orch relay(lib/distribution/relay.ts)가 함께 쓴다.
// 설계: docs/features/orch/instance-distribution/design.md "책임과 경계" 의 core/decision-blocks.ts.

import { isAbsolute } from "node:path"

// 결정 질문 하나에 담는 블록의 상한. 사용자에게 묻는 AskUserQuestion 이 한 번에 4개까지다
export const MAX_DECISION_BLOCKS = 4
// Python 의 str.splitlines 와 같은 줄 경계다. 결정 질문 형식 판정이 옛 명령과 같게 한다
export const LINE_BREAK = /\r\n|[\n\r\u000b\u000c\u001c-\u001e\u0085\u2028\u2029]/u

export function decisionLines(question: string): string[] {
  return question === ""
    ? []
    : question
        .replace(new RegExp(`(?:${LINE_BREAK.source})$`, "u"), "")
        .split(LINE_BREAK)
        .map((line) => line.trim())
}

// `결정:` 줄마다 블록을 나눈다. 첫 `결정:` 줄 앞의 줄은 어느 블록에도 넣지 않는다
export function decisionBlocks(lines: string[]): string[][] {
  const blocks: string[][] = []
  for (const line of lines) {
    if (line.startsWith("결정:")) blocks.push([line])
    else if (blocks.length) blocks[blocks.length - 1].push(line)
  }
  return blocks
}

export type FileCheck = { isFile: (path: string) => boolean }

export function decisionProblems(question: string, check: FileCheck): string[] {
  const lines = decisionLines(question)
  const first = lines.findIndex((line) => line.startsWith("결정:"))
  // `결정:` 줄이 없으면 블록이 없다. 본문 전체를 한 블록으로 보면 엉뚱한 선택지, 권장 오류가 함께 나온다
  if (first < 0) return ["첫 줄이 `결정:` 으로 시작해야 한다"]
  // 빈 줄은 건너뛰고, 첫 `결정:` 앞에 남은 줄만 알린다
  const problems = lines
    .slice(0, first)
    .filter((line) => line !== "")
    .map((line) => `첫 \`결정:\` 앞에 다른 줄이 있다. 지우거나 블록 안으로 옮긴다: ${line}`)
  // 결정 블록 여러 개를 한 질문으로 보낼 수 있다(spec 인터뷰). `결정:` 줄마다 블록을 나눠 각각 검사한다
  const blocks = decisionBlocks(lines)
  if (blocks.length > MAX_DECISION_BLOCKS) {
    problems.push(`결정 블록이 ${blocks.length}개다. 한 질문에는 ${MAX_DECISION_BLOCKS}개까지 담는다. ${MAX_DECISION_BLOCKS}개씩 나눠 질문마다 보내고, 앞 질문의 답이 온 뒤 다음 질문을 보낸다`)
  }
  if (blocks.length === 1) return problems.concat(blockProblems(blocks[0], check))
  blocks.forEach((block, i) => {
    for (const problem of blockProblems(block, check)) problems.push(`결정 블록 ${i + 1}: ${problem}`)
  })
  return problems
}

function blockProblems(lines: string[], check: FileCheck): string[] {
  const problems: string[] = []
  if (lines[0]?.startsWith("결정:") && !lines[0].slice("결정:".length).trim()) problems.push("`결정:` 뒤에 무엇을 정하는지 제목이 있어야 한다")
  const choices = lines.filter((line) => line.startsWith("- ")).length
  if (choices < 2) problems.push(`\`- \` 로 시작하는 선택지 줄이 둘 이상이어야 한다(지금 ${choices}개)`)
  const advice = lines.filter((line) => line.startsWith("권장:")).length
  if (advice !== 1) problems.push(`\`권장:\` 줄이 정확히 하나여야 한다(지금 ${advice}개)`)
  if (lines.some((line) => /^종류:\s*화면$/.test(line))) {
    const previews = lines.filter((line) => line.startsWith("시안:"))
    const preview = previews[0]?.slice("시안:".length).trim() ?? ""
    if (previews.length !== 1 || !isAbsolute(preview)) {
      problems.push("화면 결정에는 HTML 파일의 절대경로를 담은 `시안:` 줄이 하나 있어야 한다")
    } else if (!check.isFile(preview)) {
      problems.push(`시안 파일을 찾을 수 없다: ${preview}`)
    }
  }
  return problems
}

// 블록 안에 `시안:` 줄이 있는지. 원격 인스턴스의 파일은 맥이 읽지 못하므로 질문 전달이 거절한다
export function hasPreviewLine(question: string): boolean {
  return decisionLines(question).some((line) => line.startsWith("시안:"))
}

// 블록이 둘 이상인 결정 질문의 답에서 `D<번호>=<값>` 줄이 없는 블록 번호. 값이 빈 `D2=` 도 빠진 것으로 센다. 블록이 하나면 자유로운 답도 받으니 보지 않는다
export function missingAnswers(question: string, answer: string): string[] {
  const count = decisionBlocks(decisionLines(question)).length
  if (count < 2) return []
  const given = new Set([...answer.matchAll(/^[ \t]*D(\d+)[ \t]*[=:][ \t]*\S/gimu)].map((m) => Number(m[1])))
  const missing: string[] = []
  for (let n = 1; n <= count; n++) if (!given.has(n)) missing.push(`D${n}`)
  return missing
}
