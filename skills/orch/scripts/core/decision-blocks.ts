// 사용자 결정 질문 블록의 나누기, 형식 검사, 답 줄 대조. 파일을 읽지 않는다. 시안 파일이 있는지는 부르는 쪽이 isFile 로 넘긴다.
// worker/worker-ask.ts 의 --decision 과 orch relay(lib/distribution/relay.ts)가 함께 쓴다.
// 설계: docs/features/orch/instance-distribution/design.md "책임과 경계" 의 core/decision-blocks.ts.
//
// 형식(이 주석이 원본이다). worker 가 worker-ask 로, 코디네이터가 사용자에게 묻는 결정 질문의 본문이다. 보드가 이 형식을 읽어 결정 필요 항목을 그린다.
//     결정: <무엇을 정하는지 한 줄>
//     배경: <왜 지금 정해야 하는지>
//     선택지:
//     - <선택지 이름>: <고르면 생기는 결과>
//     - <선택지 이름>: <고르면 생기는 결과>
//     권장: <선택지 이름>. <이유>
//
//     첫 줄      `결정:` 으로 시작하고 그 뒤에 제목이 있다. 보드가 이 줄을 항목 제목으로 쓴다. 제목이 비면 보드는 형식이 없는 질문처럼 본문 앞부분을 보인다
//     화면 시안  사용자에게 보이는 화면이 바뀌는 결정에는 `결정:` 아래에 `종류: 화면` 과 `시안: <HTML 파일 절대경로>` 를 한 줄씩 둔다.
//                `종류: 화면` 이 있는 블록에는 실제 파일을 가리키는 `시안:` 줄이 정확히 하나 있어야 한다. 표지가 없는 블록에는 시안 검사를 하지 않는다
//     선택지     `- ` 로 시작하는 줄이 둘 이상이다
//     권장       `권장:` 으로 시작하는 줄이 하나다. 보드가 제목 아래에 이 줄을 보인다
//     여러 결정  `결정:` 줄마다 블록이 나뉘고, 블록마다 위 규칙을 따른다. 보드는 첫 결정 제목에 "외 N개" 를 붙이고 첫 권장안을 보인다.
//                spec 인터뷰가 한 라운드의 결정을 한 질문으로 보낼 때 쓴다. 한 질문에는 MAX_DECISION_BLOCKS 개까지 담는다
//     답         블록이 둘 이상이면 답은 블록 순서대로 `D1=<고른 답>` 한 줄씩이다
//     만료 줄    질문에 담은 값이 쓸 수 없게 되는 시각이다. 본문 끝에 `만료: <UTC ISO 시각>` 한 줄로 붙는다. 형식이 없는 질문에도 붙일 수 있다.
//                상주 루프의 질문 알림 줄은 그 시각이 지나면 질문 앞에 `[만료됨]` 을 붙인다
//     형식이 없는 질문은 기술 질문이나 막힘 보고다. 보드는 본문 앞부분을 보인다.
//     보내는 옵션(--question-file, --decision, --check-answer, --expires-at)과 종료 코드는 worker/worker-ask.ts 의 머리 주석에 있다.

import { isAbsolute } from "node:path"

// worker 가 보내는 결정 질문 하나에 담는 블록의 상한. 사용자에게 묻는 도구의 한도는 더 작을 수 있다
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
