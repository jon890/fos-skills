// 모듈 코드를 바꾼 PR 의 통합 테스트 기록 판정. 머지 전 검사(queue/steps/gate.ts)와 설정 검사표(config-schema.ts)가 쓴다.
// 꼴과 근거는 docs/features/merge/gate-integration-evidence/design.md 가 소유한다.
//
// 설정: config.json 의 queue.integration_tests. 규칙 하나는 { paths, command, modules? } 다.
//   paths   바뀐 파일 경로 glob(문자열이나 목록). `<모듈>` 이 꼭 하나 있어야 하고 경로 조각 하나에 맞는다.
//           `**` 는 `/` 를 넘는 아무 글자, `*` 는 조각 안의 아무 글자, `?` 는 조각 안의 한 글자다. 경로 전체가 맞아야 한다
//   command 그 모듈의 통합 테스트 명령. `<모듈>` 을 모듈 이름으로 바꾼다
//   modules 설정하면 이름이 목록에 있는 모듈만 본다
// 설정이 없거나 빈 목록이면 규칙이 없다. 머지 전 검사는 바뀐 파일을 읽지 않고 지금과 같다.
//
// PR 본문(코드 블록 밖):
//   「검증」 절(제목이 `검증` 으로 시작하는 Markdown 제목부터 같거나 높은 단계 제목 앞까지)의
//     `통합 테스트 통과: <모듈> | <명령> | <40자리 커밋>` 줄이 기록이다. 앞에 목록 표시(`- `, `* `)를 붙여도 된다
//   본문 어디든 `통합 테스트 생략: <모듈> <이유>` 줄은 그 모듈을 넘긴다. 이유가 비면 생략으로 보지 않는다
//   HTML 주석 안의 줄은 읽지 않는다. 칸 양끝의 백틱은 벗긴다. 목록 표시(번호, 체크박스 포함)를 앞에 붙여도 된다
//
// 판정(integrationProblems): 필요한 (모듈, 명령)마다
//   생략한 모듈이면 notes 에 `통합 테스트 생략 <모듈>: <이유>`
//   모듈과 명령이 같은 기록 중 커밋이 head 이거나 accept 가 받아들이면 통과
//   기록의 커밋이 모두 40자리가 아니면 `통합 테스트 기록의 커밋이 40자리가 아니다: <모듈>`
//   기록은 있는데 그 커밋이 아니면 `통합 테스트 기록이 head 가 아니다: <모듈>`
//   기록이 없으면 `통합 테스트 기록 없음: <모듈> (<명령>)`. 검증 절에 `통합 테스트 통과:` 로 시작하지만 꼴이 틀린 줄이 있으면
//     그 줄마다 `통합 테스트 기록 형식이 틀렸다: <줄>` 을 함께 낸다(줄 끝에 설명을 붙인 경우가 흔하다)
//   맞는 기록이 「검증」 절 밖에만 있으면 `통합 테스트 기록이 검증 절 밖에 있다: <모듈> (<명령>)`
// accept 는 기록 커밋 뒤의 예외(base 만 합친 merge, 계획 폴더 삭제, 규칙의 paths 밖만 바꾼 커밋.
//   lib/pr/feature-evidence.ts 의 acceptsVerifiedCommit)를 받는다.

import { lineKinds, withoutCode } from "../../../../modules/kit/code-fence.ts"
import { readKeys } from "./config-zone.ts"
import type { Config } from "./config.ts"
import { MODULE_MARK } from "./config-keys.ts"
import type { IntegrationRule } from "./config-keys.ts"

// 규칙의 꼴과 판정은 키 정의 표(config-keys.ts 의 QUEUE.integration_tests)가 갖는다
export { MODULE_MARK }
export type { IntegrationRule }
export type IntegrationNeed = { module: string; command: string }

// 규칙 목록. 꼴이 틀리면 ConfigError 다
export function integrationRules(config: Config): IntegrationRule[] {
  return readKeys(config, "queue", ["integration_tests"]).integration_tests ?? []
}

// 바뀐 파일이 맞는 (모듈, 명령). 모듈 이름 순서이고 겹치지 않는다
export function integrationNeeds(files: readonly string[], rules: readonly IntegrationRule[]): IntegrationNeed[] {
  const found = new Map<string, IntegrationNeed>()
  for (const file of files) {
    for (const rule of rules) {
      for (const path of rule.paths) {
        const module = path.exec(file)?.[1]
        if (!module || (rule.modules && !rule.modules.has(module))) continue
        const command = rule.command.split(MODULE_MARK).join(module)
        found.set(`${module}\n${command}`, { module, command })
      }
    }
  }
  return [...found.values()].sort((a, b) => (a.module === b.module ? (a.command < b.command ? -1 : 1) : a.module < b.module ? -1 : 1))
}

const LINE_END = /\r\n|\n|\r/

// 앞에 붙은 줄이 HTML 이면 GitHub 가 그 줄의 백틱을 코드로 보지 않는다. 빈 줄로 끝나지 않는 태그도 있다
const HTML_LINE = /^\s{0,3}</
const LONG_HTML = /<(?:pre|script|style|textarea|\?|![^-])/i

// GFM 의 빈 줄에는 스페이스와 탭만 있다. 다른 공백은 글이다
const BLANK = /^[ \t]*$/

// 문단의 첫 줄에서 그 줄 안에서 닫히는 인라인 코드의 자리. 태그, 역슬래시, 닫지 않은 백틱 뒤는 확실하지 않아 내지 않는다
function inlineCode(line: string): [number, number][] {
  const limit = line.includes("\\") ? line.indexOf("\\") : line.length
  const runs = [...line.matchAll(/`+/g)]
  const spans: [number, number][] = []
  let end = 0
  for (let i = 0; i < runs.length; i++) {
    const open = runs[i]
    const close = runs.findIndex((run, at) => at > i && run[0].length === open[0].length)
    if (close < 0 || open.index >= limit || line.slice(end, open.index).includes("<")) break
    spans.push([open.index, Math.min(runs[close].index, limit)])
    end = runs[close].index + open[0].length
    i = close
  }
  return spans
}

// 코드 블록과 HTML 주석 밖의 줄. 확실한 코드 안의 `<!--` 는 주석을 열지 않는다.
// 숨은 기록을 인정하지 않도록, 첫 칸에서 여닫는 코드 블록과 문단 첫 줄의 인라인 코드만 코드로 보고 나머지 `<!--` 는 모두 주석으로 지운다
function plainLines(body: string): string[] {
  const lines = body.split(LINE_END)
  const kinds = lineKinds(lines)
  let comment = false
  let trusted = true
  let html = false
  const plain = lines.map((line, i) => {
    const first = i === 0 || BLANK.test(lines[i - 1])
    const text = kinds[i] === "text"
    if (first) html = false
    if (text && HTML_LINE.test(line)) html = true
    if ((text && LONG_HTML.test(line)) || (["open", "close"].includes(kinds[i]) && (comment || html || !(kinds[i] === "open" ? /^[`~]/ : /^[`~]+[ \t]*$/).test(line)))) trusted = false
    const spans = trusted && first && !comment && text && line.includes("<!--") ? inlineCode(line) : []
    let out = ""
    let at = 0
    while (true) {
      if (comment) {
        const end = line.indexOf("-->", at)
        if (end < 0) return out
        comment = false
        at = end + 3
      }
      const start = line.indexOf("<!--", at)
      if (start < 0) return out + line.slice(at)
      const next = start + 4
      if (trusted && (!text || spans.some(([from, to]) => from < start && start < to))) out += line.slice(at, next)
      else {
        out += line.slice(at, start)
        comment = true
      }
      at = next
    }
  })
  return withoutCode(plain)
}

// 각 줄이 「검증」 절에 속하는지 표시한다. 같은 제목이 여럿이면 모두 인정한다
function verificationLines(lines: string[]): { line: string; inside: boolean }[] {
  let level = 0
  return lines.map((line) => {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      if (level && heading[1].length <= level) level = 0
      if (!level && heading[2].replace(/[*_]/g, "").trim().startsWith("검증")) {
        level = heading[1].length
      }
    }
    return { line, inside: level !== 0 }
  })
}

// 앞에 붙여도 되는 목록 표시: `- `, `* `, `+ `, `1. `, `1) `, 체크박스 `[ ] `, `[x] `
const LIST = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\[[ xX]\]\s+)?/

// 칸 양끝의 백틱을 벗긴다
const cell = (text: string): string =>
  text
    .trim()
    .replace(/^`+|`+$/g, "")
    .trim()

// 본문의 생략 줄, 검증 절의 통과 기록, 검증 절에서 통과 접두만 맞고 꼴이 틀린 줄
function evidenceLines(body: string): {
  skips: Map<string, string>
  records: { module: string; command: string; commit: string; inside: boolean }[]
  malformed: string[]
} {
  const lines = plainLines(body)
  const skips = new Map<string, string>()
  for (const line of lines) {
    const m = new RegExp(`${LIST.source}통합 테스트 생략:\\s*(\\S+)(?:\\s+(.*))?$`).exec(line)
    const reason = m?.[2]?.trim()
    if (m && reason && !skips.has(cell(m[1]))) skips.set(cell(m[1]), reason)
  }
  const malformed: string[] = []
  const records = verificationLines(lines).flatMap(({ line, inside }) => {
    const m = new RegExp(`${LIST.source}통합 테스트 통과:\\s*(\\S+)\\s*\\|\\s*(.+?)\\s*\\|\\s*(\\S+)\\s*$`).exec(line)
    if (m) return [{ module: cell(m[1]), command: cell(m[2]), commit: cell(m[3]).toLowerCase(), inside }]
    // 줄 끝에 설명을 붙이는 식으로 꼴만 틀린 기록을 「기록 없음」 과 따로 알린다
    if (inside && new RegExp(`${LIST.source}통합 테스트 통과:`).test(line)) malformed.push(line.trim())
    return []
  })
  return { skips, records, malformed }
}

const FULL_COMMIT = /^[0-9a-f]{40}$/

// integrationProblems 가 accept 로 물을 수 있는 커밋. head 가 아닌 40자리 커밋 가운데 생략하지 않은 모듈의 검증 절 기록이다.
// 부르는 쪽은 이 커밋만 git 으로 확인해 accept 에 넘긴다(merge-readiness 의 acceptedCommits)
export function integrationCandidates(body: string, head: string, needs: readonly IntegrationNeed[]): string[] {
  const { skips, records } = evidenceLines(body)
  const found = new Set<string>()
  for (const need of needs) {
    if (skips.has(need.module)) continue
    for (const r of records) {
      if (r.inside && r.module === need.module && r.command === need.command && FULL_COMMIT.test(r.commit) && r.commit !== head.toLowerCase()) found.add(r.commit)
    }
  }
  return [...found]
}

export function integrationProblems(body: string, head: string, needs: readonly IntegrationNeed[], accept: (commit: string) => boolean = () => false): { reasons: string[]; notes: string[] } {
  const { skips, records, malformed } = evidenceLines(body)
  const reasons: string[] = []
  const notes: string[] = []
  const noted = new Set<string>()
  const judged = new Map<string, boolean>()
  const passes = (commit: string): boolean => {
    if (!/^[0-9a-f]{40}$/.test(commit)) return false
    if (commit === head.toLowerCase()) return true
    if (!judged.has(commit)) judged.set(commit, accept(commit))
    return judged.get(commit) as boolean
  }
  for (const need of needs) {
    const skip = skips.get(need.module)
    if (skip !== undefined) {
      if (!noted.has(need.module)) notes.push(`통합 테스트 생략 ${need.module}: ${skip}`)
      noted.add(need.module)
      continue
    }
    const matching = records.filter((r) => r.module === need.module && r.command === need.command)
    const mine = matching.filter((r) => r.inside)
    if (mine.some((r) => passes(r.commit))) continue
    if (mine.length === 0 && matching.length > 0) reasons.push(`통합 테스트 기록이 검증 절 밖에 있다: ${need.module} (${need.command})`)
    else if (mine.length === 0) {
      reasons.push(`통합 테스트 기록 없음: ${need.module} (${need.command})`)
      for (const line of malformed) reasons.push(`통합 테스트 기록 형식이 틀렸다: ${line}`)
    } else if (mine.every((r) => !/^[0-9a-f]{40}$/.test(r.commit))) reasons.push(`통합 테스트 기록의 커밋이 40자리가 아니다: ${need.module}`)
    else reasons.push(`통합 테스트 기록이 head 가 아니다: ${need.module}`)
  }
  return { reasons: [...new Set(reasons)], notes }
}
