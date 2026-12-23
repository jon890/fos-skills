// CI(GitHub Actions)에서 실패한 단계 로그의 실패 부분을 job 로그에 낼 줄로 만든다. scripts/run-tests.ts 가 끝 줄 앞에 낸다.
//
// job 로그에 실패 파일 이름만 있으면 어떤 테스트가 왜 실패했는지 알려고 산출물을 따로 내려받아야 한다.
// 머리 줄은 `실패 로그 ` 로 시작해 `orch ci log` 가 실패 줄로 고른다(skills/orch/scripts/core/ci-log.ts 의 FAILURE_PATTERNS).
//
// node.log 는 spec 출력의 `✖ failing tests:` 부터 낸다. 통과한 테스트의 출력은 그 앞에 있어 들어가지 않는다.
//   실행이 끊겨 그 부분이 없으면, 통과한 테스트가 있을 때는 `✖` 줄만, 하나도 없을 때는(시작하다 죽은 실행) 로그를 그대로 낸다.
// 다른 로그(tsc.log)는 오류만 들어 있어 그대로 낸다.
// 상한을 넘으면 앞부분을 남긴다. 첫 실패의 이름과 오류가 앞에 있다.

import { readFileSync } from "node:fs"
import { basename } from "node:path"

export const CI_LOG_LINES = 400

// .github/workflows/ci.yml 의 "Upload test logs" 단계가 올리는 이름. 맞는지는 ci-workflow.spec.ts 가 본다
export function logArtifact(log: string, shard?: { index: number }): string | null {
  if (basename(log) === "tsc.log") return "run-tests-logs-checks"
  return shard && basename(log) === "node.log" ? `run-tests-logs-${shard.index}` : null
}

function failurePart(log: string, lines: string[]): string[] {
  if (basename(log) !== "node.log") return lines
  const at = lines.findLastIndex((line) => line.startsWith("✖ failing tests:"))
  if (at >= 0) return lines.slice(at)
  return lines.some((line) => /^\s*✔ /u.test(line)) ? lines.filter((line) => /^\s*✖ /u.test(line)) : lines
}

export function ciFailureLog(log: string, artifact: string | null, max = CI_LOG_LINES): string[] {
  const head = `실패 로그 ${basename(log)}:`
  const whole = artifact ? `전체는 산출물 ${artifact} 에 있다` : `전체는 ${log} 에 있다`
  let text: string
  try {
    text = readFileSync(log, "utf8")
  } catch (e) {
    return [`${head} 읽지 못했다(${(e as Error).message})`]
  }
  const part = text.trim() ? failurePart(log, text.trimEnd().split("\n")) : []
  if (part.length === 0) return [`${head} 실패 내용을 찾지 못했다. ${whole}`]
  if (part.length <= max) return [`${head} ${whole}`, ...part]
  return [`${head} ${part.length}줄 가운데 앞 ${max}줄만 낸다. ${whole}`, ...part.slice(0, max)]
}
