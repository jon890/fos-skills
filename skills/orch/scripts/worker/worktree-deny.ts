// 워크트리의 `.claude/settings.local.json` 에 다른 worker 의 자원을 빼앗는 명령과 PR 머지의 deny 규칙을 더한다.
// worker 가 자기 PR 의 리뷰 스레드에 회신하는 `orch pr reply` 는 allow 규칙으로 더한다. `gh api` 로 직접 단 회신은
// auto mode 분류기가 거부해 코디네이터가 대신 달았다(PR #1118). 명령 하나만 허용해 허락 범위를 좁힌다.
//
// 한 머신에서 worker 여럿이 같은 이름의 프로세스와 같은 브라우저를 쓴다.
// 하위 에이전트가 `pkill -f 'node server/local-host.cjs'` 로 자기 호스트를 끄다 다른 worker 의 호스트까지 껐고,
// 지시서 문장으로는 하위 에이전트까지 닿지 않아 권한 규칙으로 막는다. 자기가 띄운 프로세스는 PID 로 `kill` 한다.
// `browser-driver reset` 은 여기서 막지 않는다. 권한 규칙은 `BROWSER_EGO_SPACE=<이름>` 접두로 이름 준 공간과
// 기본 공간을 구분하지 못해, 이름 준 공간의 reset 까지 거부당했다(2026-10-29). 다른 worker 의 탭을 닫은 것(실측 5건)은
// 기본 공간 reset 이었고, 그건 browser-driver 가 거절한다.
// `gh pr merge` 도 막는다. 머지는 코디네이터가 하는데, 지시서에 「머지하지 않는다」 를 적어도 worker 가 PR 다섯 개를
// 직접 머지했다(실측). 코디네이터는 기본 체크아웃에서 머지 큐로 머지하므로 이 규칙에 닿지 않는다.
//
// 사용법:
//     worktree-deny.ts <워크트리>
//
//     기존 설정의 다른 키와 규칙은 그대로 두고, 없는 deny 규칙과 allow 규칙만 더한다. 몇 번을 돌려도 같다.
//     예전에 더했다가 이제 막지 않는 규칙(STALE)이 이미 있으면 그 줄만 지운다.
//     그 파일을 git 이 추적하면 쓰지 않고 종료 코드 1 을 낸다. 고치면 워크트리가 dirty 해져 정리가 거부된다.
//     새로 만든 설정 파일은 git 이 무시하게 공통 git 폴더의 info/exclude 에 한 줄을 더한다.
//     untracked 로 남으면 remove-worktree 가 커밋 안 된 변경으로 거부하기 때문이다.
//
// 종료 코드: 0 썼거나 이미 있다, 1 추적되는 파일이라 쓰지 않았다, 2 사용법 오류나 JSON 을 읽지 못했다
//
// `--help` 는 고유 접두(`--he`)로 줄여 쓸 수 있다(lib/args.ts).

import { isObject } from "../core/json.ts"
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { expandArgs } from "../lib/args.ts"
import { isFile } from "../lib/fs.ts"
import { git } from "../lib/git.ts"
import { renderHelp, usageError } from "../lib/help/format.ts"
import { DENY as HELP } from "../lib/help/worker.ts"

const DENY = ["Bash(pkill:*)", "Bash(killall:*)", "Bash(gh pr merge:*)"]
const ALLOW = ["Bash(orch pr reply:*)"]
// 이미 만들어진 워크트리 설정에 남은 낡은 규칙. 이름 준 공간의 reset 까지 막는다
const STALE = ["Bash(browser-driver reset:*)"]
export const SETTINGS_REL = ".claude/settings.local.json"
// 이 명령이 설정 파일에 더하는(더했던) 규칙. 워크트리 정리가 주 checkout 에 없어도 버려도 되는 값으로 본다
export const WORKTREE_RULES: Record<string, readonly string[]> = { "permissions.deny": [...DENY, ...STALE], "permissions.allow": ALLOW }

export function main(raw: string[]): number {
  // 옵션이 --help 하나라 접두가 겹칠 일이 없다
  const argv = expandArgs(raw, { help: { type: "boolean" } })
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    process.stdout.write(`${renderHelp(HELP)}\n`)
    return 0
  }
  if (argv.length !== 1) {
    process.stderr.write(`${usageError(HELP, "worktree-deny: 워크트리 하나를 준다")}\n`)
    return 2
  }
  return addDenyRules(argv[0], (line) => process.stderr.write(`${line}\n`))
}

// 워크트리 wt 에 deny 규칙을 더한다. 종료 코드는 CLI 와 같고, 이유 한 줄은 err 로 낸다. make-worktree 가 같은 프로세스에서 부른다
export function addDenyRules(wt: string, err: (line: string) => void): number {
  if (git(wt, ["ls-files", "--error-unmatch", SETTINGS_REL]).code === 0) {
    err(`worktree-deny: ${SETTINGS_REL} 를 git 이 추적해 쓰지 않는다. deny 규칙은 저장소 설정에 둔다`)
    return 1
  }
  const file = join(wt, SETTINGS_REL)
  let settings: unknown = {}
  if (isFile(file)) {
    try {
      settings = JSON.parse(readFileSync(file, "utf8"))
    } catch (e) {
      err(`worktree-deny: ${file} 를 JSON 으로 읽지 못했다: ${(e as Error).message}`)
      return 2
    }
  }
  if (!isObject(settings)) {
    err(`worktree-deny: ${file} 의 최상위가 객체가 아니다`)
    return 2
  }
  const permissions = settings.permissions ?? (settings.permissions = {})
  if (!isObject(permissions)) {
    err(`worktree-deny: ${file} 의 permissions 가 객체가 아니다`)
    return 2
  }
  const deny = permissions.deny ?? (permissions.deny = [])
  if (!Array.isArray(deny)) {
    err(`worktree-deny: ${file} 의 permissions.deny 가 목록이 아니다`)
    return 2
  }
  const allow = permissions.allow ?? []
  if (!Array.isArray(allow)) {
    err(`worktree-deny: ${file} 의 permissions.allow 가 목록이 아니다`)
    return 2
  }
  const added = DENY.filter((rule) => !deny.includes(rule))
  const allowed = ALLOW.filter((rule) => !allow.includes(rule))
  const stale = deny.filter((rule) => STALE.includes(rule as string))
  if (added.length > 0 || stale.length > 0 || allowed.length > 0) {
    permissions.deny = [...deny.filter((rule) => !STALE.includes(rule as string)), ...added]
    if (allowed.length > 0) permissions.allow = [...allow, ...allowed]
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, "utf8")
  }
  if (git(wt, ["check-ignore", "-q", SETTINGS_REL]).code !== 0) {
    const common = git(wt, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim()
    // git 밖이면 무시할 곳이 없다. 빈 값으로 상대경로 info/exclude 를 만들면 작업 디렉터리에 엉뚱한 파일이 생긴다
    if (!common) return 0
    const exclude = join(common, "info", "exclude")
    mkdirSync(dirname(exclude), { recursive: true })
    const text = existsSync(exclude) ? readFileSync(exclude, "utf8") : ""
    appendFileSync(exclude, `${!text || text.endsWith("\n") ? "" : "\n"}/${SETTINGS_REL}\n`, "utf8")
  }
  return 0
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
