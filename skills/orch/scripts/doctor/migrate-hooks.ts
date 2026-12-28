// config.json 의 옛 셸 명령 칸을 같은 일을 하는 핸들러 파일(<orch 루트>/hooks/<이벤트>.ts)로 바꾼다.
//
// 기본은 미리보기다. 만들 핸들러와 설정에서 지울 키를 보이고 아무것도 바꾸지 않는다.
// `--apply` 를 주면 핸들러를 쓰고 설정에서 그 키를 지운다. 다 끝난 뒤 다시 돌리면 「옮길 칸이 없다」 로 끝난다.
//
// 사용법:
//     migrate-hooks.ts [--repo DIR] [--run RUN] [--apply]
//
//     --repo   대상 저장소. 기본은 현재 디렉터리. 주 checkout 의 orch 작업 폴더 설정을 본다
//     --run    진입점이 문맥으로 채우는 값이다. 이 명령은 쓰지 않는다
//     --apply  핸들러를 쓰고 설정에서 그 키를 지운다
//
// 순서:
//     1. 옛 위치(.omc, .claude)가 남아 있으면(lib/paths.ts 의 requireMigrated) 아무것도 고치지 않고 옮길 자리를 알린 뒤 2 다
//     2. <orch 루트>/config.json 의 아래 키를 읽어 만들 핸들러를 정한다. 옮길 것이 없으면 「옮길 칸이 없다」 를 내고 0 이다
//          queue.before                          hooks/before-merge.ts   PR, BRANCH, OWNER, REPO, GH_HOST 를 채워 bash -c
//          queue.verify_merged                   hooks/verify-merged.ts  위에 더해 TMPDIR(실경로), MERGE_COPY, PR_HEAD, BASE_HEAD,
//                                                                        CHANGED_FILES, OVERLAP_FILES 를 채워 사본에서
//                                                                        bash -c <명령> verify-merged <사본>. verify_merged_when 은 남긴다
//          queue.after_merged                    hooks/after-queue.ts    MERGED_PRS, CODE_PRS(공백으로 잇는다)를 채워 bash -c
//          finish.complete_cmd, task_pattern     hooks/after-deploy.ts   last_of_task 이고 deploy 가 success 나 none 일 때만 돈다.
//                                                                        pr.title 에서 번호를 뽑아 NUMBER_OK 로 검사하고, 셸 없이 인자 목록으로 돌린다
//        만든 핸들러는 머지 큐와 finish-pr 이 옛 칸을 돌리던 것과 같은 argv, 환경 변수, 작업 디렉터리, stdin 으로 옛 명령을 부르고
//        그 종료 코드로 끝난다. 작업 디렉터리는 verify-merged 가 사본이고, 나머지는 부른 명령이 --repo 로 받은 경로(ORCH_CHECKOUT)다.
//        핸들러 자신은 주 checkout 에서 돌지만, 옛 칸은 연결된 워크트리를 --repo 로 주면 그 워크트리에서 돌았기 때문이다.
//        사용자 저장소에 남고 설치 캐시의 경로가 바뀌므로 이 스킬의 lib/ 를 import 하지 않는다.
//        after-deploy.ts 의 정규식은 lib/py.ts 의 pyRegExp 로 바꾼 결과를, 인자 목록은 shSplit 으로 나눈 결과를 파일에 적는다.
//        finish.task_pattern 은 마지막 PR 판정(lib/pr/last-pr.ts)도 읽으므로 설정에서 지우지 않는다
//     3. --apply 이고 옮길 것이 있으면 머지 큐나 마무리 프로세스만 확인한다. 돌고 있거나 pgrep 을 돌리지 못하면
//        `막음 <이유>` 를 stderr 에 내고 3 이다. dispatch, worker, orca 조회 실패는 막지 않는다.
//        worker 는 지시서와 폴더 위치만 쓰므로, 머지 큐와 마무리만 읽는 옛 설정 칸을 바꿔도 작업을 이어 갈 수 있다.
//        머지 큐나 마무리(merge-queue, merge_queue, merge-with-finish, finish-pr 의 .sh, .py, .ts)는 확장자를 가리지 않고 찾는다.
//        명령줄의 `--repo <경로>`(`--repo=<경로>`)가 절대경로이고 주 checkout 이 대상 저장소와 다르면 막지 않고 stderr 에 한 줄 알린다.
//        `--repo` 가 없거나 여럿이거나, 상대경로이거나 없는 경로면 어느 저장소인지 알 수 없어 막는다
//     4. 핸들러 파일을 쓰고 쓴 키만 설정에서 지운다. 설정의 나머지 키와 순서는 그대로 둔다. 비게 된 절도 남긴다.
//        설정 파일이나 hooks/ 를 git 이 추적하면 `git add -f` 명령을 보인다. 공개 저장소에 올리면 안 되는 값이 있을 수 있어 커밋하지 않는다
//     옮기지 못하는 칸은 설정에 남기고 이유를 보인다(종료 코드 1). 다른 칸은 옮긴다.
//       - 같은 이름의 핸들러 파일이 이미 있다(겹침). 덮지 않는다. 내용이 만들 것과 같으면 앞서 하다 멈춘 것이라 설정에서 키만 지운다
//       - hooks 자리에 폴더가 아닌 것이 있다
//       - 핸들러를 쓰는 사이 설정의 값이 바뀌었다
//       - 값이 비지 않은 문자열이 아니다
//       - complete_cmd 는 있는데 task_pattern 이 없다, complete_cmd 를 나누지 못하거나 {number} 가 없다
//       - task_pattern 을 JS 정규식으로 바꾸지 못했거나 그룹이 없다. JS 정규식으로 고쳐 task_pattern 에 다시 적고 다시 돌린다
//
// 짧은 출력(진입점의 orch doctor migrate-hooks, lib/output.ts): HANDLER, WOULD-HANDLER, CONFIG-REMOVED, WOULD-CONFIG-REMOVE,
// CONFLICT, NOT-MOVED, TRACKED <명령>, NOTHING 줄만 낸다(SHORT_RULES).
// 종료 코드: 0 옮겼거나 옮길 것이 없다, 1 옮기지 못한 칸이 있거나 설정에서 키를 지우지 못했다, 2 사용법 오류(--repo 가 없는 폴더이거나, 옛 위치가 남았거나, 설정 파일이 깨졌다), 3 막는 조건이 있다
//
// GIT, PGREP 환경 변수로 실행 파일을 바꾼다.

import { LockTimeout } from "../../../../modules/file-lock.ts"
import { ConfigError, updateConfig } from "../lib/config.ts"
import { gitBin, mainCheckout } from "../lib/git.ts"
import { isObject } from "../core/json.ts"
import { existsSync, lstatSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, relative } from "node:path"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { isFile, realPath } from "../lib/fs.ts"
import { ensureIgnored, NAMES, orchDir, requireMigrated } from "../lib/paths.ts"
import { run } from "../lib/proc.ts"
import { pyRegExp, shQuote, shSplit } from "../lib/py.ts"
import { emit } from "../lib/output.ts"
import type { Rule as ShortRule } from "../lib/output.ts"
import { renderHelp } from "../lib/help/format.ts"
import { MIGRATE_HOOKS } from "../lib/help/doctor.ts"
import { makeFolder } from "../lib/folder-place.ts"

// pgrep -f 의 확장 정규식이다. 옮긴 명령은 ps 의 명령줄이 `node … <이름>.ts` 이고, merge-queue.sh 는 남은 옛 경로다
const BUSY = "(merge-queue|merge_queue|merge-with-finish|finish-pr)\\.(sh|py|ts)"
// finish-pr.ts 의 NUMBER_OK 와 같다. 만든 after-deploy.ts 에 그대로 적는다
const NUMBER_OK = "^[A-Za-z0-9._/-]+$"

class Usage extends Error {}

// 짧은 출력(진입점의 orch doctor migrate-hooks)의 줄 규칙. 옮기지 못한 칸과 겹침은 실패라 판정 낱말을 붙여 남긴다(설계 DECISION21)
const SHORT_RULES: ShortRule[] = [
  [/^겹침 (\S+) 이 이미 있다\. (.*) 를 옮기지 않았다/, (m) => `CONFLICT ${m[1]} ${m[2]}`],
  [/^옮기지 못함 (.*?): (.*)$/, (m) => `NOT-MOVED ${m[1]} ${m[2]}`],
  [/^핸들러를 만듦 (\S+)/, (m) => `HANDLER ${m[1]}`],
  [/^만들 핸들러 (\S+)/, (m) => `WOULD-HANDLER ${m[1]}`],
  [/^설정에서 지움 (\S+)$/, (m) => `CONFIG-REMOVED ${m[1]}`],
  [/^설정에서 지울 키 (\S+)$/, (m) => `WOULD-CONFIG-REMOVE ${m[1]}`],
  [/^옮길 칸이 없다$/, () => "NOTHING"],
  [/^추적 파일 (.*?) {2}\(/, (m) => `TRACKED ${m[1]}`],
]

function out(line: string): void {
  emit(line, SHORT_RULES)
}

function err(line: string): void {
  process.stderr.write(`${line}\n`)
}

function git(root: string, args: string[]): { code: number; stdout: string } {
  return run([gitBin(), "-C", root, ...args])
}

function rel(target: string, root: string): string {
  return relative(root, target) || "."
}

function lexists(target: string): boolean {
  if (existsSync(target)) return true
  try {
    return lstatSync(target).isSymbolicLink()
  } catch {
    return false
  }
}

// 명령줄의 --repo 가 self 와 다른 저장소인 것이 분명한지. pgrep 은 인자를 따옴표 없이 빈칸으로 이어 보여 값이 어디서 끝나는지 모른다.
// 그래서 --repo 가 하나뿐이고, 빈칸으로 이어 붙여 본 있는 경로가 모두 다른 저장소일 때만 그렇다고 본다
function otherRepo(command: string, self: string): boolean {
  const values = command.split(/(?:^|\s)--repo(?:=|\s+)/).slice(1)
  if (values.length !== 1 || !isAbsolute(values[0])) return false
  const words = values[0].split(" ")
  const paths = words.map((_, i) => words.slice(0, i + 1).join(" ")).filter((path) => existsSync(path))
  return paths.length > 0 && paths.every((path) => mainCheckout(realPath(path)) !== self)
}

// --repo 가 root 와 다른 저장소를 가리키는 프로세스는 막지 않는다.
// --repo 가 없거나 상대경로면(옛 sh, py 큐는 작업 폴더로 저장소를 정한다) 어느 저장소인지 알 수 없어 막는다
function processBlockers(root: string): string[] {
  const found: string[] = []
  const done = run([process.env.PGREP || "pgrep", "-fl", BUSY])
  if (done.code === 0 && done.stdout.trim()) {
    const self = mainCheckout(root)
    const lines: string[] = []
    const skipped: string[] = []
    for (const raw of done.stdout.split("\n")) {
      const line = raw.trim()
      if (!line) continue
      if (otherRepo(line, self)) skipped.push(line)
      else lines.push(line)
    }
    if (lines.length > 0) found.push(`머지 큐나 마무리가 돌고 있다: ${lines.slice(0, 5).join("; ")}`)
    if (skipped.length > 0) err(`다른 저장소의 머지 큐나 마무리는 막지 않는다: ${skipped.slice(0, 5).join("; ")}`)
  } else if (done.code !== 0 && done.code !== 1) {
    found.push(`pgrep 으로 머지 큐와 마무리 프로세스를 확인하지 못했다(종료 코드 ${done.code})`)
  }
  return found
}

type HookWrite = { event: string; keys: [string, string][]; file: string; body: string }

// 만든 핸들러가 옛 명령을 띄우고 그 종료 코드로 끝나는 부분. 이벤트 실행기(lib/coordinator/events.ts)가 옛 칸을 돌릴 때와 같게
// stdin 의 입력을 옛 명령에 그대로 넘기고, 시그널로 죽으면 128 + 신호 번호, 띄우지 못하면 127(없음)이나 1 이다.
// 옛 명령이 stdin 을 읽기 전에 끝나면 EPIPE 가 붙지만 종료 코드는 채워지므로 실패로 보지 않는다
const HANDLER_RUN = `function runOld(argv: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): number {
  const done = spawnSync(argv[0], argv.slice(1), { input: raw, stdio: ['pipe', 'inherit', 'inherit'], env: opts.env ?? process.env, cwd: opts.cwd })
  if (done.error && (done.error as NodeJS.ErrnoException).code !== 'EPIPE') {
    process.stderr.write(\`\${argv[0]} 를 실행하지 못했다: \${done.error.message}\\n\`)
    return (done.error as NodeJS.ErrnoException).code === 'ENOENT' ? 127 : 1
  }
  if (done.signal) return 128 + ((constants.signals as Record<string, number>)[done.signal] ?? 0)
  return done.status ?? 1
}`

function handlerHead(keys: string[], what: string, fsNames: string[] = ["readFileSync"]): string {
  return [
    `// orch doctor migrate-hooks 가 ${keys.map((k) => `\`${k}\``).join(", ")} 에서 만들었다.`,
    `// ${what}`,
    "// 옛 칸을 돌리던 것과 같은 argv, 환경 변수, 작업 디렉터리로 옛 명령을 부르고 그 종료 코드로 끝난다. stdin 의 입력도 그대로 넘긴다.",
    "// 이 파일은 저장소의 것이라 고쳐 써도 된다. 설치 캐시의 경로가 바뀌므로 foreman 의 모듈을 import 하지 않는다.",
    "",
    "import { spawnSync } from 'node:child_process'",
    `import { ${fsNames.join(", ")} } from 'node:fs'`,
    "import { constants } from 'node:os'",
    "",
    "const raw = readFileSync(0, 'utf8')",
    "const input = JSON.parse(raw)",
    "const pr = input.pr ?? {}",
    "",
    HANDLER_RUN,
    "",
  ].join("\n")
}

// 옛 칸이 돌던 작업 디렉터리. 이벤트 실행기가 부른 명령의 --repo 경로를 ORCH_CHECKOUT 으로 준다(lib/coordinator/events.ts 머리 주석)
const CHECKOUT = `// 옛 명령은 --repo 로 준 경로에서 돌았다. 이벤트 실행기가 그 경로를 ORCH_CHECKOUT 으로 준다
const checkout = process.env.ORCH_CHECKOUT || undefined`

// PR URL(https://<호스트>/<owner>/<repo>/pull/<번호>)에서 호스트, owner, 저장소 이름을 뽑는다. 머지 큐와 같은 규칙이다
const URL_PARTS = `const url = String(pr.url ?? '')
const scheme = url.indexOf('://')
const [host = '', owner = '', name = ''] = scheme >= 0 ? url.slice(scheme + 3).split('/') : []`

function beforeMergeBody(command: string): string {
  return `${handlerHead(["queue.before"], "머지 큐의 --before 와 같이 PR 마다 머지 직전에 bash -c 로 돈다. 10 으로 끝나면 거부, 그 밖의 실패도 멈춘다.")}
// PR별 명령이나 빈 PR:은 옛 기본 before를 대체했다. 수동 핸들러의 실행 여부는 바꾸지 않는다.
if (input.has_pr_command === true) process.exit(0)
const COMMAND = ${JSON.stringify(command)}
${URL_PARTS}
${CHECKOUT}
const env = { ...process.env, PR: String(pr.number ?? ''), BRANCH: String(pr.branch ?? ''), OWNER: String(input.owner ?? owner), REPO: String(input.name ?? name), GH_HOST: host }
process.exitCode = runOld(['bash', '-c', COMMAND], { env, cwd: checkout })
`
}

function verifyMergedBody(command: string): string {
  return `${handlerHead(["queue.verify_merged"], "머지 큐의 --verify-merged 와 같이 base 와 합친 사본에서 bash -c 로 돈다. 첫 인자($1)와 MERGE_COPY 가 사본 경로다.", ["readFileSync", "realpathSync"])}
const COMMAND = ${JSON.stringify(command)}
${URL_PARTS}
const copy = String(input.copy ?? '')
const list = (value: unknown): string => (Array.isArray(value) ? value.map(String).join('\\n') : '')
// 머지 큐는 옛 칸에 TMPDIR 를 실경로로 넘겼다. 실경로를 요구하는 검사가 /var 와 /private/var 로 갈린 경로를 거부한다
let tmp = process.env.TMPDIR || '/tmp'
try {
  tmp = realpathSync(tmp)
} catch {
  // 머지 큐가 시작할 때 이미 확인한 폴더다. 읽지 못하면 받은 값을 그대로 넘긴다
}
const env = {
  ...process.env,
  PR: String(pr.number ?? ''),
  BRANCH: String(pr.branch ?? ''),
  OWNER: owner,
  REPO: name,
  TMPDIR: tmp,
  GH_HOST: host,
  MERGE_COPY: copy,
  PR_HEAD: String(pr.head ?? ''),
  BASE_HEAD: String(input.base_head ?? ''),
  CHANGED_FILES: list(input.changed_files),
  OVERLAP_FILES: list(input.overlap_files),
}
process.exitCode = runOld(['bash', '-c', COMMAND, 'verify-merged', copy], { env, cwd: copy })
`
}

function afterQueueBody(command: string): string {
  return `${handlerHead(["queue.after_merged"], "머지 큐의 --after-merged 와 같이 PR 을 하나라도 머지한 큐가 끝난 뒤 한 번 bash -c 로 돈다.")}
const COMMAND = ${JSON.stringify(command)}
${CHECKOUT}
const join = (value: unknown): string => (Array.isArray(value) ? value.map(String).join(' ') : '')
const env = { ...process.env, MERGED_PRS: join(input.merged_prs), CODE_PRS: join(input.code_prs) }
process.exitCode = runOld(['bash', '-c', COMMAND], { env, cwd: checkout })
`
}

function afterDeployBody(argv: string[], pattern: RegExp): string {
  return `${handlerHead(["finish.complete_cmd", "finish.task_pattern"], "finish-pr 의 업무 완료와 같이 업무의 마지막 PR 이고 배포가 성공했거나 배포 워크플로가 없을 때만 돈다.")}
// 업무 완료 명령 틀을 shlex 처럼 나눈 인자 목록이다. 조각마다 {number} 를 업무 번호로 바꾸고 셸을 거치지 않는다
const ARGV: string[] = ${JSON.stringify(argv)}
// PR 제목에서 업무 번호를 뽑는 정규식. 첫 번째 그룹이 번호다
const PATTERN = /${pattern.source}/
// 번호에 셸이나 경로를 바꾸는 글자가 들어가지 않게 막는다
const NUMBER_OK = /${NUMBER_OK}/
${CHECKOUT}

function main(): number {
  if (input.last_of_task !== true || !['success', 'none'].includes(String(input.deploy))) return 0
  const title = String(pr.title ?? '')
  // finish-pr 가 판정에 쓴 업무 번호(제목, 브랜치 이름, 보드 task-ref 순)를 먼저 쓴다
  const number = typeof input.task_number === 'string' && input.task_number ? input.task_number : PATTERN.exec(title)?.[1]
  if (!number) {
    process.stderr.write(\`PR 제목에서 업무 번호를 찾지 못했다: \${title}\\n\`)
    return 1
  }
  if (!NUMBER_OK.test(number)) {
    process.stderr.write(\`업무 번호에 쓸 수 없는 글자가 있다: \${number}\\n\`)
    return 1
  }
  return runOld(ARGV.map((part) => part.replaceAll('{number}', number)), { cwd: checkout })
}

process.exitCode = main()
`
}

// 정규식의 잡는 그룹 수. 빈 문자열에 늘 맞는 대안을 붙여 exec 결과의 길이로 센다(finish-pr.ts 와 같다)
function groupCount(re: RegExp): number {
  return (new RegExp(`(?:${re.source})|`).exec("") as RegExpExecArray).length - 1
}

const QUEUE_HOOKS: ReadonlyArray<{ key: string; event: string; body: (command: string) => string }> = [
  { key: "before", event: "before-merge", body: beforeMergeBody },
  { key: "verify_merged", event: "verify-merged", body: verifyMergedBody },
  { key: "after_merged", event: "after-queue", body: afterQueueBody },
]

function keyNames(w: HookWrite): string[] {
  return w.keys.map(([s, k]) => `${s}.${k}`)
}

function overlapLine(file: string, root: string, keys: string[]): string {
  return `겹침 ${rel(file, root)} 이 이미 있다. ${keys.join(", ")} 를 옮기지 않았다. 둘을 비교해 하나만 남긴 뒤 다시 돌린다`
}

function hookFile(orch: string, event: string): string {
  return join(orch, NAMES.hooks, `${event}.ts`)
}

// 이 명령이 앞서 쓰고 설정을 지우지 못한 채 멈춘 핸들러인지
function sameHandler(file: string, body: string): boolean {
  return isFile(file) && readFileSync(file, "utf8") === body
}

// [쓸 핸들러, 옮기지 못한 칸의 이유]. 절의 꼴이 틀리면 Usage
function hookPlan(config: Record<string, unknown>, root: string, orch: string): { writes: HookWrite[]; problems: string[] } {
  const writes: HookWrite[] = []
  const problems: string[] = []
  const sectionOf = (name: string): Record<string, unknown> => {
    const body = config[name] ?? {}
    if (!isObject(body)) throw new Usage(`설정 파일의 "${name}" 절은 객체여야 한다`)
    return body
  }
  const hooks = join(orch, NAMES.hooks)
  const blocked = lexists(hooks) && !statSync(hooks, { throwIfNoEntry: false })?.isDirectory()
  const conflict = (file: string, keys: string[], body: string): boolean => {
    if (blocked) problems.push(`옮기지 못함 ${keys.join(", ")}: ${rel(hooks, root)} 가 폴더가 아니다`)
    else if (lexists(file) && !sameHandler(file, body)) problems.push(overlapLine(file, root, keys))
    else return false
    return true
  }
  const queue = sectionOf("queue")
  for (const { key, event, body } of QUEUE_HOOKS) {
    const value = queue[key]
    if (value === undefined) continue
    const name = `queue.${key}`
    if (typeof value !== "string" || !value) {
      problems.push(`옮기지 못함 ${name}: 비지 않은 문자열이어야 한다`)
      continue
    }
    const file = hookFile(orch, event)
    const text = body(value)
    if (conflict(file, [name], text)) continue
    writes.push({ event, keys: [["queue", key]], file, body: text })
  }

  const finishSection = sectionOf("finish")
  const command = finishSection.complete_cmd
  const pattern = finishSection.task_pattern
  // task_pattern 은 마지막 PR 판정(lib/pr/last-pr.ts)도 읽어 설정에 남긴다. 업무 완료 명령이 없으면 옮길 것이 없다
  if (command === undefined) return { writes, problems }
  const names = ["finish.complete_cmd", "finish.task_pattern"]
  const fail = (reason: string) => problems.push(`옮기지 못함 ${names.join(", ")}: ${reason}`)
  if (pattern === undefined) {
    fail("task_pattern 이 없다. PR 제목에서 업무 번호를 뽑을 정규식을 task_pattern 에 적고 다시 돌린다")
  } else if (typeof command !== "string" || !command || typeof pattern !== "string" || !pattern) {
    fail("둘 다 비지 않은 문자열이어야 한다")
  } else {
    let argv: string[] | null = null
    let regexp: RegExp | null = null
    try {
      argv = shSplit(command)
    } catch (e) {
      fail(`complete_cmd 를 나누지 못했다: ${(e as Error).message}`)
    }
    if (argv !== null && !argv.some((part) => part.includes("{number}"))) {
      fail("complete_cmd 에 {number} 가 없다")
      argv = null
    }
    if (argv !== null) {
      try {
        regexp = pyRegExp(pattern)
      } catch (e) {
        fail(`${(e as Error).message}. JS 정규식으로 고쳐 task_pattern 에 다시 적고 다시 돌린다`)
      }
    }
    if (regexp !== null && groupCount(regexp) < 1) {
      fail("task_pattern 에 업무 번호를 담을 그룹이 없다")
      regexp = null
    }
    if (argv !== null && regexp !== null) {
      const file = hookFile(orch, "after-deploy")
      const body = afterDeployBody(argv, regexp)
      if (!conflict(file, names, body)) {
        writes.push({ event: "after-deploy", keys: [["finish", "complete_cmd"]], file, body })
      }
    }
  }
  return { writes, problems }
}

function trackedUnder(root: string, target: string): boolean {
  const done = git(root, ["ls-files", "--", target])
  return done.code === 0 && done.stdout.trim() !== ""
}

function migrateHooks(repo: string, apply: boolean): number {
  // 없는 폴더는 설정이 없는 저장소처럼 보인다
  if (!statSync(repo, { throwIfNoEntry: false })?.isDirectory()) {
    err(`migrate-hooks: --repo 가 디렉터리가 아니다: ${repo}`)
    return 2
  }
  const root = mainCheckout(repo)
  if (!requireMigrated(root, "migrate-hooks", null)) return 2
  const orch = orchDir(root)
  const configPath = join(orch, NAMES.config)
  if (!lexists(configPath)) {
    out("옮길 칸이 없다")
    return 0
  }
  let config: unknown
  try {
    config = JSON.parse(readFileSync(configPath, "utf8"))
  } catch (e) {
    err(`설정 파일을 읽지 못했다: ${configPath}: ${(e as Error).message}`)
    return 2
  }
  if (!isObject(config)) {
    err(`${configPath} 의 최상위는 객체여야 한다`)
    return 2
  }
  const { writes, problems } = hookPlan(config, root, orch)
  if (writes.length === 0 && problems.length === 0) {
    out("옮길 칸이 없다")
    return 0
  }
  if (!apply) {
    for (const w of writes) {
      if (!isFile(w.file)) out(`만들 핸들러 ${rel(w.file, root)} <- ${keyNames(w).join(", ")}`)
      for (const key of keyNames(w)) out(`설정에서 지울 키 ${key}`)
    }
    for (const line of problems) out(line)
    if (writes.length > 0) out("--apply 로 핸들러를 쓰고 설정에서 그 키를 지운다")
    return problems.length > 0 ? 1 : 0
  }
  if (writes.length > 0) {
    const found = processBlockers(root)
    if (found.length > 0) {
      for (const reason of found) err(`막음 ${reason}`)
      err("머지 큐와 마무리 프로세스가 끝나고 pgrep 으로 확인할 수 있을 때 다시 돌린다")
      return 3
    }
  }
  const written: HookWrite[] = []
  for (const w of writes) {
    makeFolder(dirname(w.file))
    try {
      // 계획한 뒤 그 사이에 생긴 파일도 덮지 않는다
      writeFileSync(w.file, w.body, { encoding: "utf8", flag: "wx" })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
      if (sameHandler(w.file, w.body)) {
        written.push(w)
        continue
      }
      problems.push(overlapLine(w.file, root, keyNames(w)))
      continue
    }
    written.push(w)
    out(`핸들러를 만듦 ${rel(w.file, root)} <- ${keyNames(w).join(", ")}`)
  }
  if (written.length > 0) {
    ensureIgnored(root)
    const planned = config as Record<string, Record<string, unknown>>
    const removed: string[] = []
    try {
      // 잠금 밖의 config 를 쓰지 않고, 실제로 옮긴 키만 최신 객체에서 지운다.
      updateConfig(root, (raw) => {
        if (!isObject(raw)) throw new Usage("설정 파일의 최상위는 객체여야 한다")
        const fresh = structuredClone(raw)
        for (const w of written)
          for (const [s, k] of w.keys) {
            if (!isObject(fresh[s])) throw new Usage(`설정 파일의 ${s} 절은 객체여야 한다`)
            // 키가 이미 없으면 함께 돌던 다른 실행이 먼저 옮긴 것이다. after-deploy 는 설정에 남는 task_pattern 도 핸들러에 적는다
            const changed = fresh[s][k] !== undefined && (fresh[s][k] !== planned[s][k] || (k === "complete_cmd" && fresh[s].task_pattern !== planned[s].task_pattern))
            if (changed) {
              problems.push(`옮기지 못함 ${s}.${k}: 옮기는 사이 설정 값이 바뀌어 ${rel(w.file, root)} 와 다르다. 둘을 비교해 하나만 남긴 뒤 다시 돌린다`)
              continue
            }
            delete fresh[s][k]
            removed.push(`${s}.${k}`)
          }
        return fresh
      })
    } catch (e) {
      if (!(e instanceof ConfigError || e instanceof LockTimeout)) throw e
      err(`migrate-hooks: 핸들러는 만들었지만 설정에서 키를 지우지 못했다: ${e.message}. 풀고 다시 돌리면 이어서 지운다`)
      return 1
    }
    for (const key of removed) out(`설정에서 지움 ${key}`)
    const hooksDir = join(orch, NAMES.hooks)
    const trackedConfig = trackedUnder(root, configPath)
    if (trackedConfig || trackedUnder(root, hooksDir)) {
      const paths = [...written.map((w) => rel(w.file, root)), ...(trackedConfig ? [rel(configPath, root)] : [])]
      out(`추적 파일 git -C ${shQuote(root)} add -f ${paths.map(shQuote).join(" ")}  (공개 저장소에 올리면 안 되는 값이 없는지 본 뒤 커밋한다)`)
    }
  }
  for (const line of problems) out(line)
  return problems.length > 0 ? 1 : 0
}

export function main(argv: string[]): number {
  const options = {
    repo: { type: "string", default: "." },
    run: { type: "string" },
    apply: { type: "boolean", default: false },
    help: { type: "boolean", short: "h" },
  } as const
  let values
  try {
    values = parseArgs({ args: expandArgs(argv, options, ["repo", "run"]), options }).values
  } catch (e) {
    err(`migrate-hooks: ${(e as Error).message}. --help 로 사용법을 본다`)
    return 2
  }
  if (values.help) {
    process.stdout.write(`${renderHelp(MIGRATE_HOOKS)}\n`)
    return 0
  }
  try {
    return migrateHooks(values.repo as string, values.apply as boolean)
  } catch (e) {
    if (!(e instanceof Usage)) throw e
    err(`migrate-hooks: ${e.message}`)
    return 2
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
