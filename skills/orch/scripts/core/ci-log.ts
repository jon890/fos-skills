// orch ci log 의 순수 함수. 인자 풀기, job 로그 정리, 실패 줄 고르기, 롤업 행 나누기를 둔다.
// 파일과 프로세스를 건드리지 않는다. 진입점은 scripts/ci/ci-log.ts 다.
// 계약은 docs/features/merge/orch-ci-log/spec.md 와 design.md 의 「인터페이스와 데이터」 다.
//
// 지금 실행을 고르는 규칙과 실패 판정은 core/checks.ts 의 currentChecks, judgeChecks, failedCheck 를 그대로 쓴다.
// 이 파일은 새 판정 규칙을 만들지 않는다.

import { currentChecks, failedCheck, judgeChecks } from "./checks.ts"

export type Target = { kind: "branch" } | { kind: "pr"; number: string } | { kind: "job"; host: string; slug: string; run: string; job: string } | { kind: "job-id"; job: string }

const JOB_PATH = /^\/([^/]+\/[^/]+)\/actions\/runs\/([0-9]+)\/job\/([0-9]+)\/?$/u

// 위치 인자와 --job 값을 대상으로 푼다. 숫자는 PR 번호, job 주소는 그 job 하나, --job 숫자는 job 번호다.
// PR 번호와 job 번호는 둘 다 숫자라 job 번호는 --job 으로만 받는다(설계 DECISION1). 풀지 못하면 오류 문자열이다.
export function parseTarget(arg: string | undefined, job: string | undefined): Target | string {
  if (arg !== undefined && job !== undefined) return "위치 인자와 --job 은 함께 쓰지 않는다"
  if (job !== undefined) {
    if (/^[0-9]+$/u.test(job)) return { kind: "job-id", job }
    const parsed = jobUrl(job)
    return parsed ?? `--job 은 job 번호나 job 주소다: ${job}`
  }
  if (arg === undefined || arg === "") return { kind: "branch" }
  if (/^#?[0-9]+$/u.test(arg)) return { kind: "pr", number: arg.replace(/^#/u, "") }
  const parsed = jobUrl(arg)
  return parsed ?? `PR 번호나 job 주소(…/actions/runs/<실행>/job/<job>)가 아니다: ${arg}`
}

export function jobUrl(text: string): Extract<Target, { kind: "job" }> | null {
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return null
  }
  const m = JOB_PATH.exec(url.pathname)
  return m ? { kind: "job", host: url.host, slug: m[1], run: m[2], job: m[3] } : null
}

// 터미널 제어 문자와 GitHub 의 줄 머리 시각 도장을 지운다. 줄바꿈과 탭은 남긴다.
// CSI(ESC [ … 끝 글자), OSC(ESC ] … BEL 또는 ESC \), 문자 집합 지정(ESC ( B 같은 것), 그 밖의 ESC 두 글자, 남은 C0 제어 문자와 DEL 차례로 지운다.
export function cleanLog(text: string): string {
  return text
    .replace(/\r\n?/gu, "\n")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, "")
    .replace(/\x1b[()*+][0-9A-Za-z]/gu, "")
    .replace(/\x1b[@-_]/gu, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/gu, "")
    .replace(/^﻿/u, "")
    .replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/gmu, "")
}

// 실패로 고를 줄의 꼴. 설계 「인터페이스와 데이터」 의 표와 같은 차례다. 줄마다 하나라도 맞으면 고른다.
export const FAILURE_PATTERNS: readonly RegExp[] = [
  /^##\[error\]/u,
  /^\s*not ok \d+/u,
  /^\s*✖ /u,
  /^\s*실패 \S/u,
  /^\s*(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError)\b/u,
  /^\s*Error: /u,
  /\berror TS\d+:/u,
  /^\s*FAIL\s+\S/u,
  /^\s*● /u,
  /^\s*결과: .*실패 [1-9]/u,
  /^# fail [1-9]/u,
  // Gradle 과 JUnit. 실패한 테스트 줄(`XxxTest > saves action() FAILED`, 괄호가 없는 JUnit 4 의 이름도), 실패가 1 건 이상인 요약 줄, 단언 오류 줄(org.opentest4j.AssertionFailedError 같은 것)
  /^(?!\s*> Task ).*\S > .*\S FAILED$/u,
  /\d+ tests completed, [1-9]\d* failed/u,
  /\w*Assertion\w*Error/u,
]

// GitHub 가 실패한 step 마다 남기는 끝맺음 줄. 거의 모든 실패 job 에 있어 원인을 알려 주지 못한다.
// 보이기는 하되 고른 줄로 세지 않는다. 이 줄만 있으면 끝 줄을 낸다(스펙 REQ3).
const EXIT_LINE = /^##\[error\]Process completed with exit code \d+\.?$/u

// node:test spec 출력의 실패 모음. 오류 내용은 여러 줄(`1 !== 2`, 객체 차이)이라 줄 꼴로는 첫 줄만 남는다.
// 모음 안에서는 테스트마다 위치, 이름, 오류 내용을 고르고 스택부터 다음 테스트 앞까지는 버린다. 원인 오류(`[cause]:`)는 남긴다.
// 오류 내용과 스택은 들여 쓰므로, 위치와 이름이 아닌 들여 쓰지 않은 줄이 나오면 모음이 끝난 것이다.
const FAILING_START = /^✖ failing tests:/u
const FAILING_TEST = /^(?:test at |✖ )/u
// `at least 2` 같은 오류 문장과 나누려고 줄 끝의 위치 꼴까지 본다
const STACK_LINE = /^\s+at .*(?::\d+:\d+\)?|\((?:<anonymous>|native|index \d+)\))(?: \{)?$/u
const CAUSE_LINE = /^\s*\[cause\]: /u
// 테스트 하나의 오류 내용 줄 수. 고른 줄이 상한을 넘으면 다음 값으로 줄여 모든 테스트의 이름을 먼저 남긴다
const MESSAGE_LINES = [12, 6, 3, 1, 0]

function failureLines(all: string[], limit: number): string[] {
  const hits: string[] = []
  let inside = false
  let stack = false
  let message = 0
  for (const line of all) {
    if (FAILING_START.test(line)) inside = true
    else if (/^\S/u.test(line) && !FAILING_TEST.test(line)) inside = false
    if (!inside) {
      if (FAILURE_PATTERNS.some((p) => p.test(line))) hits.push(line)
    } else if (FAILING_TEST.test(line)) {
      stack = false
      message = 0
      hits.push(line)
    } else if (STACK_LINE.test(line)) stack = true
    else if (line.trim() !== "" && (!stack || CAUSE_LINE.test(line))) {
      message++
      if (message <= limit) hits.push(line)
      else if (message === limit + 1 && limit > 0) hits.push("  … 오류 내용이 더 있다(LOG 파일)")
    }
  }
  return hits.map((line) => line.trimEnd())
}

export type Picked = { tail: boolean; lines: string[] }

// 정리한 로그에서 실패 줄을 고른다(node:test 실패 모음은 failureLines). max 를 넘으면 앞 max 줄과 남은 수 한 줄로 줄인다.
// 고른 줄이 없거나 끝맺음 줄뿐이면 끝 tail 줄을 tail 표시와 함께 낸다(스펙 REQ3). 빈 줄은 끝 줄에서도 뺀다.
export function pickLines(clean: string, { max = 60, tail = 40 }: { max?: number; tail?: number } = {}): Picked {
  const all = clean.split("\n")
  let hits: string[] = []
  for (const limit of MESSAGE_LINES) {
    hits = failureLines(all, limit)
    if (hits.length <= max) break
  }
  if (hits.every((line) => EXIT_LINE.test(line.trim())))
    return {
      tail: true,
      lines: all
        .map((line) => line.trimEnd())
        .filter((line) => line.trim() !== "")
        .slice(-tail),
    }
  if (hits.length <= max) return { tail: false, lines: hits }
  return { tail: false, lines: [...hits.slice(0, max), `… ${hits.length - max}줄 더(LOG 파일)`] }
}

export type FailedJob = { name: string; conclusion: string; url: string; run: string; job: string }
export type Split = { failedJobs: FailedJob[]; external: { name: string; url: string }[]; pending: string[] }

// 체크 실행과 커밋 상태가 끝난 값. 이 밖의 status 는 진행 중이다.
// core/checks.ts 의 pendingRow 와 같은 뜻이다(체크 실행은 COMPLETED 가 아니면, 커밋 상태는 PENDING·EXPECTED 면 아직).
// 그 함수는 원래 행을 받고 내보내지 않아, judgeChecks 가 만든 CiCheck 의 status 로 같은 판정을 한다.
const DONE_STATUSES = new Set(["COMPLETED", "SUCCESS", "FAILURE", "ERROR"])

// 지금 실행의 롤업 행을 실패 job, 외부 실패, 진행 중으로 나눈다.
// job 행은 주소의 호스트와 저장소가 PR 과 같고 경로가 /<저장소>/actions/runs/<n>/job/<n> 인 행이다(lib/github/gh.ts 의 baseWorkflowFailed 와 같은 기준).
// 실패인데 job 행이 아니면 Actions 가 아닌 앱의 체크나 외부 CI 의 커밋 상태라 외부 실패다.
export function splitChecks(rollup: unknown, head: string | undefined, host: string, slug: string): Split {
  const rows = currentChecks(rollup, head)
  const { checks } = judgeChecks(rows, { required: [], allowNoChecks: true })
  const split: Split = { failedJobs: [], external: [], pending: [] }
  for (const check of checks) {
    if (failedCheck(check)) {
      const parsed = check.url ? jobUrl(check.url) : null
      if (parsed && parsed.host === host && parsed.slug === slug)
        split.failedJobs.push({ name: check.name, conclusion: check.conclusion ?? check.status ?? "", url: check.url ?? "", run: parsed.run, job: parsed.job })
      else split.external.push({ name: check.name, url: check.url ?? "" })
    } else if (!DONE_STATUSES.has(check.status ?? "COMPLETED")) {
      split.pending.push(check.name)
    }
  }
  return split
}
