// 짧은 출력(진입점의 orch cleanup sweep, 머지 큐가 이어 준 신호, lib/output.ts):
//     지운 것은 REMOVED <대상>, dry-run 의 지울 것은 WOULD-REMOVE <대상>, 남긴 것은 KEPT <대상> <이유>, 실패는 FAILED <대상> [<이유>] 이다.
//     대상은 워크트리 경로, branch:<브랜치>, remote:<브랜치>, terminal:<터미널>, dispatch:<id>, verify-record:<검증 워크트리 기록 이름>, 지시서 경로 같은 것이다.
//     워크트리 자리에 남은 폴더(cleanup/steps/worktrees.ts)는 휴지통으로 옮기면 REMOVED <경로>, 남기면 KEPT <경로> 워크트리 자리에 남은 폴더다. <이유> 다.
//     옛 handoff/ 를 새 자리로 옮긴 파일은 MOVED <옛 경로> <새 경로>(dry-run 은 WOULD-MOVE), 다시 생긴 옛 폴더 경고는 LEGACY-HANDOFF-REAPPEARED 다.
//     기준 브랜치 fast-forward 는 UPDATED base:<브랜치>(dry-run 은 WOULD-UPDATE) 다. FINISH-MISSING 같은 판정 줄은 그대로다.
//     끝 줄은 SWEEP <지운 수> <남긴 수>, dry-run 은 SWEEP-DRY <지울 수> <남길 수> 다. 줄 규칙은 sweepLine 이 소유한다

import { dockerShortLine } from "../../lib/cleanup/docker.ts"
import { isVerdict } from "../../lib/output.ts"

// 짧은 출력(진입점의 orch cleanup sweep, 머지 큐가 이어 준 신호, lib/output.ts)의 줄 하나. output.ts 파일 맨 위 설명의 「짧은 출력」 이다.
// 워크트리 경로에는 공백이 들 수 있어 `/` 로 시작하면 뒤의 구분자까지 읽는다.
// ctx.path 는 마지막 `정리 <경로>` 줄의 워크트리다. 그 뒤의 `건너뜀:`, `거부:`, 지울 것 줄이 이 경로를 쓴다.
// 남김 줄, 실패 줄, 지움 줄 차례로 본다. `원격 브랜치 삭제 실패 b: e` 가 REMOVED 로, `남김 x: 조회 실패` 가 FAILED 로 읽히지 않게 한다
export type SweepContext = { path: string | null }

const SWEEP_RULES: [RegExp, (m: RegExpExecArray, ctx: SweepContext) => string | null][] = [
  [/^정리 (\/.+?|\S+) \(\S+, /, (m, ctx) => ((ctx.path = m[1]), null)],
  // 남긴 것. 이유에 「실패」 가 들어도 남김이라 실패 규칙보다 먼저 본다
  // 리뷰, 검증 워크트리는 경로 뒤에 (#<PR>), (<지시서 이름>), (기록 <이름>) 이 붙는다(cleanup/steps/worktrees.ts 의 sweepThrowaway, sweepRecordedVerify)
  [/^건너뜀 (?:리뷰 워크트리|검증 워크트리|브랜치) (\/.+?|\S+)(?: \((?:#\d+|기록 [^)]*|[^/]*\.md)\))?: (.*)/, (m) => `KEPT ${m[1]} ${m[2]}`],
  [/^주인 없음 지우지 않음 (\/.+?|\S+): (.*)/, (m) => `KEPT ${m[1]} ${m[2]}`],
  [/^주인 없음 지움 (\/.+?|\S+)(?: \(브랜치 \S+\))?: (.*)/, (m) => `REMOVED ${m[1]} ${m[2]}`],
  [/^남김 표시 풂 (\/.+?|\S+): (.*)/, (m) => `UNMARKED ${m[1]} ${m[2]}`],
  [/^남김 표시를 풀 것 (\/.+?|\S+): (.*)/, (m) => `WOULD-UNMARK ${m[1]} ${m[2]}`],
  [/^남김 표시 풀기 실패 (\/.+?|\S+): (.*)/, (m) => `FAILED unmark:${m[1]} ${m[2]}`],
  [/^남김 검증 워크트리 (\/.+?|\S+) \([^)]*\): (.*)/, (m) => `KEPT ${m[1]} ${m[2]}`],
  [/^(?:원격 브랜치|리뷰 브랜치|검증 브랜치|브랜치) 남김 (\S+): (.*)/, (m) => `KEPT branch:${m[1]} ${m[2]}`],
  [/^리뷰 흔적 남김 (#\d+): (.*)/, (m) => `KEPT review:${m[1]} ${m[2]}`],
  [/^(?:지시서를|PR 본문을) 남긴다 (\/.+?|\S+): (.*)/, (m) => `KEPT ${m[1]} ${m[2]}`],
  [/^지시서 남김: (.*)/, (m) => `KEPT specs ${m[1]}`],
  [/^지시서 첨부를 남긴다 (\/.+?|\S+): (.*)/, (m) => `KEPT ${m[1]} ${m[2]}`],
  [/^건너뜀: (.*?)\. 다음 실행에서/, (m, ctx) => `KEPT ${ctx.path ?? "-"} ${m[1]}`],
  // remove-worktree 의 거부 줄은 대개 경로로 시작한다. 경로를 두 번 내지 않는다
  [/^거부: (.*)/, (m, ctx) => (ctx.path && m[1].startsWith(ctx.path) ? `KEPT ${m[1]}` : `KEPT ${ctx.path ?? "-"} ${m[1]}`)],
  [/^없음: (\/.+|\S+)/, (m) => `KEPT ${m[1]} 없음`],
  [/^git worktree 가 아니다: (\/.+|\S+)/, (m) => `KEPT ${m[1]} git worktree 가 아니다`],
  [/^남김: (남김 표시 \(.*\)|.*?) \((\/.+?|\S+)\)(?:\. 근거: (.*))?$/, (m) => `KEPT ${m[2]} ${m[1]}${m[3] ? ` 근거: ${m[3]}` : ""}`],
  [/^남김 (\/.+?|\S+): (.*)/, (m) => `KEPT ${m[1]} ${m[2]}`],
  [/^건너뜀 (\/.+?|\S+): (.*)/, (m) => `KEPT ${m[1]} ${m[2]}`],
  [/^원격 브랜치 정리 건너뜀: (.*)/, (m) => `KEPT remote ${m[1]}`],
  [/^(?:이 저장소 밖에서 읽지 못한 지시서 경로 |저장소를 확인하지 못한 worker )/, (m) => m.input],
  [/^기준 브랜치를 맞추지 않는다: (.*)/, (m) => `KEPT base ${m[1]}`],
  [/^(?:보존 기한이 지난 파일을|머지 큐 로그를) 남긴다 (.*): (.*)/, (m) => `KEPT ${m[1]} ${m[2]}`],
  [/^(?:from-workers 산출물을|data 자료를|미리보기를) 남긴다 (.*?): (.*)/, (m) => `KEPT ${m[1]} ${m[2]}`],
  [/^개선 후보를 남긴다 (.*?\.md): (.*)/, (m) => `KEPT ${m[1]} ${m[2]}`],
  // 옛 handoff 옮기기(lib/cleanup/legacy-handoff.ts 머리 주석의 줄)
  [/^경고: 옛 handoff\/ 가 다시 생겼다/, () => "LEGACY-HANDOFF-REAPPEARED"],
  [/^옛 handoff 를 남긴다 (.*?): (.*)/, (m) => `KEPT ${m[1]} ${m[2]}`],
  [/^옛 handoff 옮김 (.*) -> (.*)$/, (m) => `MOVED ${m[1]} ${m[2]}`],
  [/^옛 handoff 휴지통으로 옮김 (.*?) -> /, (m) => `REMOVED ${m[1]}`],
  [/^옛 handoff 를 옮길 것 (.*) -> (.*)$/, (m) => `WOULD-MOVE ${m[1]} ${m[2]}`],
  [/^옛 handoff 를 휴지통으로 옮길 것 (.*): [^:]*$/, (m) => `WOULD-REMOVE ${m[1]}`],
  [/닫기 실패:? (\S+)(?: (.*))?$/, (m) => `FAILED terminal:${m[1]}${m[2] ? ` ${m[2]}` : ""}`],
  [/^dispatch release 실패 (\S+)/, (m) => `FAILED dispatch:${m[1]}`],
  [/^.*? 실패 ([^\s:]+)(?::? (.*))?$/, (m) => `FAILED ${m[1]}${m[2] ? ` ${m[2]}` : ""}`],
  // 지운 것
  [/^(?:보존 기한이 지난 파일|머지 큐 로그) 옮김 (.*) -> /, (m) => `REMOVED ${m[1]}`],
  [/^(?:from-workers 산출물|data 자료|미리보기) 옮김 (.*?) -> /, (m) => `REMOVED ${m[1]}`],
  [/^개선 후보 옮김 (.*?\.md) -> /, (m) => `REMOVED ${m[1]}`],
  [/^빈 폴더 삭제 (.*)/, (m) => `REMOVED ${m[1]}`],
  [/^남은 폴더 옮김 (\/.+?|\S+) -> /, (m) => `REMOVED ${m[1]}`],
  [/^(?:removed|리뷰 워크트리 삭제|검증 워크트리 삭제) (\/.+?|\S+)(?: \((?:#\d+|기록 [^)]*|[^/]*\.md)\))?$/, (m) => `REMOVED ${m[1]}`],
  [/^(?:deleted branch|브랜치 삭제|리뷰 브랜치 삭제|검증 브랜치 삭제) (\S+)/, (m) => `REMOVED branch:${m[1]}`],
  [/^검증 워크트리 기록 정리 (\S+): /, (m) => `REMOVED verify-record:${m[1]}`],
  [/^원격 브랜치 삭제 (\S+) \([^)]+\) (\S+)\. 복원 명령 (.*)/, (m) => `REMOVED remote:${m[1]} ${m[2]}. 복원 명령 ${m[3]}`],
  [/^원격 브랜치 삭제 (\S+)/, (m) => `REMOVED remote:${m[1]}`],
  [/(?:^|\s)닫음 (\S+)/, (m) => `REMOVED terminal:${m[1]}`],
  [/^dispatch release (\S+)/, (m) => `REMOVED dispatch:${m[1]}`],
  [/^(?:지시서|PR 본문) (?:삭제|옮김) (\/.+?|\S+)(?: -> .*)?$/, (m) => `REMOVED ${m[1]}`],
  [/^지시서 첨부 옮김 (\/.+?|\S+)(?: -> .*)?$/, (m) => `REMOVED ${m[1]}`],
  [/^기준 브랜치 fast-forward (\S+)/, (m) => `UPDATED base:${m[1]}`],
  // 지울 것(dry-run)
  [/^(?:보존 기한이 지난 파일을|머지 큐 로그를) 휴지통으로 옮길 것 (.*)/, (m) => `WOULD-REMOVE ${m[1]}`],
  // from-workers·data·미리보기 줄 끝에는 `: <이유>` 가 붙는다. 이유에는 `:` 가 없다(lib/cleanup/folder-retention.ts 의 reasonText)
  [/^(?:from-workers 산출물을|data 자료를|미리보기를) 휴지통으로 옮길 것 (.*): [^:]*$/, (m) => `WOULD-REMOVE ${m[1]}`],
  [/^개선 후보를 휴지통으로 옮길 것 (.*?\.md): /, (m) => `WOULD-REMOVE ${m[1]}`],
  [/^빈 폴더를 지울 것 (.*)/, (m) => `WOULD-REMOVE ${m[1]}`],
  [/^남은 폴더를 휴지통으로 옮길 것 (\/.+|\S+)/, (m) => `WOULD-REMOVE ${m[1]}`],
  [/^worktree 와 로컬 브랜치를 지울 것 (\S+)/, (m, ctx) => `WOULD-REMOVE ${ctx.path ?? `branch:${m[1]}`}`],
  [/^(?:리뷰 워크트리|검증 워크트리)를 지울 것 (\/.+?|\S+)(?: \((?:#\d+|기록 [^)]*|[^/]*\.md)\))?$/, (m) => `WOULD-REMOVE ${m[1]}`],
  [/^검증 워크트리 기록을 지울 것 (\S+)/, (m) => `WOULD-REMOVE verify-record:${m[1]}`],
  [/^(?:리뷰 브랜치|브랜치)를 지울 것 (\S+)/, (m) => `WOULD-REMOVE branch:${m[1]}`],
  [/^원격 브랜치를 지울 것 (\S+)/, (m) => `WOULD-REMOVE remote:${m[1]}`],
  [/닫을 것:? (\S+)/, (m) => `WOULD-REMOVE terminal:${m[1]}`],
  [/^dispatch 를 release 할 것 (\S+)/, (m) => `WOULD-REMOVE dispatch:${m[1]}`],
  [/^(?:지시서를|PR 본문을) (?:지울 것|휴지통으로 옮길 것) (\/.+|\S+)/, (m) => `WOULD-REMOVE ${m[1]}`],
  [/^지시서 첨부를 휴지통으로 옮길 것 (\/.+|\S+)/, (m) => `WOULD-REMOVE ${m[1]}`],
  [/^기준 브랜치를 fast-forward 할 것 (\S+)/, (m) => `WOULD-UPDATE base:${m[1]}`],
  // 주인 없이 남은 것(--orphans)의 판정. 지운 것은 위의 `주인 없음 지움` 이다
  [/^주인 없음 (지울 대상|지울 예정) (.*)/, (m) => `ORPHAN-${m[1] === "지울 대상" ? "DELETABLE" : "PLANNED"} ${m[2]}`],
  [/^주인 없음 알림 대상 (.*)/, (m) => `ORPHAN-NOTIFY ${m[1]}`],
  [/^주인 없음 남김 (.*)/, (m) => `ORPHAN-HOLD ${m[1]}`],
  [/^주인 없음 합계 (.*)/, (m) => `ORPHAN-SUM ${m[1]}`],
  [/^주인 없음 (?:지우지 않고 기록만 한다|삭제 멈춤|다음 차례로 넘김): (.*)/, (m) => `ORPHAN-HOLD ${m[1]}`],
  [/^주인 없음 건너뜀: (.*)/, (m) => `ORPHAN-SKIP ${m[1]}`],
]

export function sweepLine(line: string, ctx: SweepContext): string | null {
  const text = line.trim()
  const docker = dockerShortLine(text)
  if (docker !== undefined) return docker
  for (const [pattern, make] of SWEEP_RULES) {
    const m = pattern.exec(text)
    if (m) return make(m, ctx)
  }
  return isVerdict(text) ? text : null
}
