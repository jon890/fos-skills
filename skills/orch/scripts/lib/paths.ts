// orch 작업 폴더의 경로를 한 곳에서 정한다. orch 명령은 경로 문자열을 따로 갖지 않고 이 모듈에서 받는다.
//
// 루트는 ORCH_DIR 환경 변수다. 상대경로면 주 checkout 기준이다. 없으면 <주 checkout>/.orch 이고, 폴더를 옮긴 저장소면 .foreman 이다.
// 어느 이름인지는 lib/folder-place.ts 가 부를 때마다 정한다. 정하지 못하면 StateUnavailable 을 던지므로 경로를 기억해 두지 않는다.
// 주 checkout 은 lib/git.ts 의 mainCheckout 이 정한다. 워크트리에서 불러도 같은 폴더를 가리켜, 워크트리를 지울 때
// 지시서와 큐가 함께 사라지지 않는다. git 밖이거나 bare 저장소면 주어진 폴더를 그대로 쓴다.
// ORCH_DIR 을 쓰면 orch 명령을 부르는 모든 환경(코디네이터 셸, 훅)에 같은 값을 둔다.
//
// 이름과 경로 (루트 기준):
//   overlay      overlay.md         사람이 읽는 저장소 규칙
//   config       config.json        명령이 읽는 저장소 값. 읽기는 lib/config.ts 가 맡는다
//   reference    config.reference.jsonc  활성 설정 키의 기본값과 설명. orch 가 만들고 갱신한다(lib/setup/config-reference.ts)
//   specs        specs/             지시서와 spec-common.md. 옛 위치의 PR 본문 pr-<이름>.md 는 그 부모(루트)에 있다
//   queue        queue/             머지 큐와 마무리 출력, pid
//   hooks        hooks/             저장소의 이벤트 핸들러
//   bin          bin/               저장소 포장 스크립트
//   feedback     feedback/          worker 가 쌓은 스킬 개선 후보(orch feedback --help)
//   study        study/             일하다 생긴 공부 후보(orch study --help)
//   knowledge    knowledge/         맥락 문서 저장소로 넘길 지식 후보(orch knowledge --help)
//   previews     previews/          사용자가 볼 미리보기(승인 카드, content-preview 본문, /report 보고서). 승인 카드는 previews/<보드 항목 id>/
//   from-workers from-workers/      worker 가 코디네이터에게 돌려주는 파일. pr-<번호>/ 와 pending/<워크트리 이름>/ 두 꼴이다.
//                                   옛 handoff/ 는 첫 --apply 정리가 이리로 옮긴다(lib/cleanup/legacy-handoff.ts)
//   night-log    night-log/         밤사이 기록 <YYYY-MM-DD>.md. orch night add 만 쓰고 orch night morning 이 처리 뒤 휴지통으로 옮긴다(lib/records/night-log.ts)
//
// 명령이 기억하는 상태 파일은 여기 이름이 없다. 배치가 둘이라 lib/state-layout.ts 의 상태 구간에서만 경로를 받는다.
//
// 보드 기본 위치는 work-board 가 정한다. lib/board/board-file.ts 가 finish.board 와 함께 해석한다.
//
// 자기 폴더를 따로 두는 이유(사용자 결정 2026-10-23):
//     전에는 oh-my-claudecode 의 폴더인 .omc 아래에 파일을 두었다. 그 도구가 없는 저장소에서는 이름이 맞지 않았고,
//     정리 명령이 .omc 전체를 훑어 다른 도구의 파일까지 정리 후보로 삼았다. 설정도 .claude/ 의 두 파일로 흩어져 있었다.
//     고르지 않은 안:
//       - .omc/orch/ 를 표준으로 둔다. 이름만 정리되고 oh-my-claudecode 에 기대는 문제가 남는다
//       - 새 위치가 없으면 옛 위치를 읽는다. 두 위치에 파일이 함께 생기면 어느 쪽이 맞는지 알 수 없다
//       - 설정 이름을 .orch/AGENTS.md 로 한다. 에이전트가 그 폴더의 일반 지침으로 읽는 관례와 겹친다
//     git 이 이 폴더를 무시하므로, 규칙과 설정을 저장소에 커밋하려면 `git add -f` 로 추적한다.
//
// 옛 구조: .claude/orch-overlay.md, .claude/orch-finish.json, .omc/orch/, .omc/handoffs/specs/ 가 남아 있으면
// (폴더는 안에 파일이 있을 때만 센다) requireMigrated 가 옛 위치마다 옮길 새 자리(LEGACY_MOVES)를 알린다.
// 옛 위치를 읽는 분기와 옮기는 명령은 두지 않는다. 사용자가 직접 옮긴다.
//
// git 무시: 루트가 저장소 안에 있고 git 이 아직 무시하지 않으면 `git rev-parse --git-path info/exclude` 파일에
// /<루트>/ 한 줄을 더한다. 저장소의 .gitignore 는 바꾸지 않는다. 그 파일은 워크트리끼리 함께 쓴다.
// 같은 프로세스에서 무시됨을 확인한 루트와 저장소가 아님을 확인한 주 checkout 은 다시 git 에 묻지 않는다(ensureIgnored 위 주석).

import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { orchWord } from "./commands.ts"
import { inside, real } from "./fs.ts"
import { git, gitMemoKey, gitMayFind, mainCheckout } from "./git.ts"
import { folderReverted, makeFolder, trackedPath, workFolder, unavailable } from "./folder-place.ts"
import { FOLDER_MARK, NEW_FOLDER, OLD_FOLDER } from "./work-folder.ts"

export const NAMES: Readonly<Record<string, string>> = Object.freeze({
  overlay: "overlay.md",
  config: "config.json",
  reference: "config.reference.jsonc",
  specs: "specs",
  queue: "queue",
  hooks: "hooks",
  bin: "bin",
  feedback: "feedback",
  study: "study",
  knowledge: "knowledge",
  previews: "previews",
  "from-workers": "from-workers",
  "night-log": "night-log",
})

// 폴더가 아니라 파일인 이름. ensure 가 그 부모 폴더만 만든다.
export const FILES: ReadonlySet<string> = new Set(["overlay", "config", "reference"])

// 남아 있으면 명령을 막는 옛 위치(주 checkout 기준)와 옮길 새 자리(루트 기준, 빈 문자열은 루트 자신).
// 옛 보드는 명령을 막지 않고 doctor 의 OLD-BOARD 가 따로 알린다.
export const LEGACY_MOVES: ReadonlyArray<readonly [string, string]> = [
  [".claude/orch-overlay.md", "overlay.md"],
  [".claude/orch-finish.json", "config.json"],
  [".omc/orch", ""],
  [".omc/handoffs/specs", "specs"],
]

const DEFAULT_BYPASS = "설정 파일을 --config 로 직접 준다"

export function expandUser(value: string): string {
  if (value === "~") return homedir()
  return value.startsWith("~/") ? join(homedir(), value.slice(2)) : value
}

// ORCH_DIR 이나 넘겨받은 값이 정한 루트. 없거나 기본 위치를 그대로 적었으면 null 이다.
// moves 는 기본 위치를 다른 글자(끝의 /, 링크를 거친 저장소 경로)로 적은 것이다. 폴더를 옮기면 함께 움직이고, 옮기지 않은 동안에는 적힌 글자를 쓴다
export function givenRoot(main: string, env: string | undefined): { root: string; moves: boolean } | null {
  if (!env) return null
  const dir = expandUser(env)
  const root = isAbsolute(dir) ? dir : join(main, dir)
  if (root === join(main, OLD_FOLDER)) return null
  const own = resolve(root)
  const named = basename(own) === OLD_FOLDER || (basename(own) === NEW_FOLDER && (existsSync(join(own, FOLDER_MARK)) || folderReverted(dirname(own))))
  const moves = named && (dirname(own) === main || real(dirname(own)) === real(main))
  if (!moves) refuseMovedRoot(own)
  return { root, moves }
}

// 다른 저장소의 작업 폴더를 가리킨 ORCH_DIR. 그 저장소가 옮겨졌거나 되돌려졌으면 거기에는 기록이 없다. 빈 기록으로 읽거나 두 번째 기록을 만들지 않게 멈춘다
export function refuseMovedRoot(root: string): void {
  if (basename(root) === NEW_FOLDER && folderReverted(dirname(root))) {
    const old = join(dirname(root), OLD_FOLDER)
    throw unavailable(`STATE-FOLDER ORCH_DIR 이 가리키는 ${root} 는 ${old} 로 되돌려졌다. 읽거나 쓰지 않았다. ORCH_DIR 을 ${old} 로 바꿔 다시 부른다`)
  }
  if (basename(root) !== OLD_FOLDER || statSync(root, { throwIfNoEntry: false })?.isDirectory()) return
  const fresh = join(dirname(root), NEW_FOLDER)
  if (existsSync(join(fresh, FOLDER_MARK))) throw unavailable(`STATE-FOLDER ORCH_DIR 이 가리키는 ${root} 는 ${fresh} 로 옮겨졌다. 읽거나 쓰지 않았다. ORCH_DIR 을 ${fresh} 로 바꿔 다시 부른다`)
}

export function orchDir(repo: string, env = process.env.ORCH_DIR): string {
  const main = mainCheckout(repo)
  const given = givenRoot(main, env)
  if (given && !given.moves) return given.root
  const name = workFolder(main)
  return given && basename(given.root) === name ? given.root : join(main, name)
}

// git 이 추적할 수 있는 이름. 이름을 옮기는 PR 을 받은 때와 폴더를 옮긴 때가 달라 다른 이름의 폴더에 있을 수 있다.
// specs 는 추적하지 않는 지시서도 들어 폴더로는 루트를 따르고, spec-common.md 만 trackedFile 로 찾는다
const TRACKED: ReadonlySet<string> = new Set(["overlay", "config", "hooks", "bin"])

export function pathOf(name: string, repo: string, override?: string): string {
  if (!Object.hasOwn(NAMES, name)) throw new Error(`모르는 이름: ${name}. ${Object.keys(NAMES).join(", ")} 중 하나다`)
  return TRACKED.has(name) ? trackedFile(repo, NAMES[name], override) : join(orchDir(repo, override), NAMES[name])
}

// 추적할 수 있는 파일의 지금 자리(lib/folder-place.ts 의 trackedPath). rel 은 루트 기준이다
export function trackedFile(repo: string, rel: string, override = process.env.ORCH_DIR): string {
  const main = mainCheckout(repo)
  const given = givenRoot(main, override)
  if (given && !given.moves) return join(given.root, rel)
  const path = trackedPath(main, rel)
  return given && path === join(main, basename(given.root), rel) ? join(given.root, rel) : path
}

// 이름을 바꾸기 전에 두 폴더를 git 이 무시하게 한다. 무시하지 못하면 그 이유다.
// `/.orch/` 는 폴더에만 맞아, 옛 자리에 두는 표지 파일을 위한 `/.orch` 줄이 따로 필요하다. 저장소의 .gitignore 가 다시 살리는 이름이면 더해도 듣지 않는다
export function ignoreFolders(main: string): string | null {
  if (git(main, ["rev-parse", "--git-dir"]).code !== 0) return gitMayFind(main) ? "git 저장소를 읽지 못했다" : null
  const found = git(main, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"])
  const exclude = found.stdout.trim()
  if (found.code !== 0 || !exclude) return "git 의 info/exclude 자리를 읽지 못했다"
  addIgnoreLines(exclude, [`/${OLD_FOLDER}`, `/${NEW_FOLDER}/`])
  for (const path of [OLD_FOLDER, `${NEW_FOLDER}/`]) {
    if (git(main, ["check-ignore", "-q", "--no-index", path]).code !== 0) return `git 이 ${path} 를 무시하지 않는다. .gitignore 에 ${path} 를 다시 넣는 줄이 있는지 본다`
  }
  return null
}

function addIgnoreLines(exclude: string, lines: string[]): void {
  mkdirSync(dirname(exclude), { recursive: true })
  const text = existsSync(exclude) && statSync(exclude).isFile() ? readFileSync(exclude, "utf8") : ""
  const known = new Set(text.split(/\r\n|\r|\n/))
  const missing = lines.filter((line) => !known.has(line))
  if (missing.length > 0) appendFileSync(exclude, `${!text || text.endsWith("\n") ? "" : "\n"}${missing.join("\n")}\n`, "utf8")
}

const ignoredMemo = new Map<string, "ignored" | "no-git">()

// 루트를 git 이 무시하게 한다. 더한 줄이 있으면 그 줄, 없으면 null.
// 같은 프로세스에서 같은 주 checkout 과 루트를 다시 받으면 git 을 띄우지 않고 null 이다. 앞 결과를 쓰는 조건은 둘이다.
//   무시됨(이미 무시했거나, 같은 줄이 있었거나, 방금 더했다): 주 checkout 이 아직 있다.
//   저장소 아님(rev-parse --git-dir 실패): GIT_DIR 이 없고 주 checkout 과 조상에 .git 이 없다. git init 으로 .git 이 생기면 다시 묻는다.
// 그 사이에 무시 규칙이 바뀌거나(.gitignore 의 pull, checkout) 누가 무시 줄을 지우면 이 프로세스는 다시 더하지 않는다. 다음 명령이 더한다.
export function ensureIgnored(repo: string, override?: string): string | null {
  const root = orchDir(repo, override)
  const top = mainCheckout(repo)
  const rel = relative(top, root)
  // 루트가 저장소 밖이면 무시할 것이 없다. 루트가 주 checkout 자신이면 저장소 전체를 무시하게 되므로 더하지 않는다.
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
  const key = gitMemoKey(top, root)
  const memo = ignoredMemo.get(key)
  if (memo && (memo === "ignored" ? existsSync(top) : !gitMayFind(top))) return null
  ignoredMemo.delete(key)
  const relPosix = rel.split(sep).join("/")
  if (git(top, ["rev-parse", "--git-dir"]).code !== 0) {
    if (!gitMayFind(top)) ignoredMemo.set(key, "no-git")
    return null
  }
  if (git(top, ["check-ignore", "-q", "--no-index", `${relPosix}/`]).code === 0) {
    ignoredMemo.set(key, "ignored")
    return null
  }
  const found = git(top, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"])
  const exclude = found.stdout.trim()
  if (found.code !== 0 || !exclude) return null
  const line = `/${relPosix}/`
  mkdirSync(dirname(exclude), { recursive: true })
  const text = existsSync(exclude) && statSync(exclude).isFile() ? readFileSync(exclude, "utf8") : ""
  if (text.split(/\r\n|\r|\n/).includes(line)) {
    ignoredMemo.set(key, "ignored")
    return null
  }
  appendFileSync(exclude, `${!text || text.endsWith("\n") ? "" : "\n"}${line}\n`, "utf8")
  ignoredMemo.set(key, "ignored")
  return line
}

// 이름의 폴더(파일이면 부모 폴더)를 만들고 git 이 루트를 무시하게 한다. 경로를 돌려준다.
export function ensure(name: string, repo: string): string {
  const target = pathOf(name, repo)
  makeFolder(FILES.has(name) ? dirname(target) : target)
  ensureIgnored(repo)
  return target
}

// target 의 부모 폴더를 만든다. target 이 루트 안이면 git 이 루트를 무시하게 한다.
export function makeParent(target: string, repo: string): void {
  const parent = dirname(resolve(target))
  makeFolder(parent)
  // macOS 의 임시 폴더는 /var 와 /private/var 로 갈리므로 실경로로도 비교한다.
  const full = join(real(parent), basename(target))
  const root = orchDir(repo)
  if (inside(full, root) || inside(full, real(root))) ensureIgnored(repo)
}

// 파일이거나, 안에 파일이 하나라도 있는 폴더인지. 빈 폴더만 남은 옛 위치는 옮길 것이 없다.
// 심볼릭 링크는 따라가지 않고 파일로 센다.
function hasFiles(target: string): boolean {
  let stat
  try {
    stat = lstatSync(target)
  } catch {
    return false
  }
  if (stat.isSymbolicLink() || stat.isFile()) return true
  if (!stat.isDirectory()) return false
  let entries
  try {
    entries = readdirSync(target, { withFileTypes: true })
  } catch {
    return false
  }
  return entries.some((entry) => entry.isFile() || entry.isSymbolicLink() || (entry.isDirectory() && hasFiles(join(target, entry.name))))
}

// 남아 있는 옛 위치 목록(주 checkout 기준 상대경로).
export function legacyPaths(repo: string): string[] {
  const root = mainCheckout(repo)
  return LEGACY_MOVES.map(([old]) => old).filter((rel) => hasFiles(join(root, rel)))
}

// 옛 위치마다 옮길 새 자리 줄. 폴더는 안의 항목을 새 자리에 합친다
function moveLines(repo: string, left: string[]): string[] {
  const root = orchDir(repo)
  return left.map((old) => {
    const target = LEGACY_MOVES.find(([from]) => from === old)?.[1] ?? ""
    const note = old === ".omc/orch" ? ` (scripts 폴더는 ${join(root, NAMES.bin)} 로)` : ""
    return `    ${join(mainCheckout(repo), old)} -> ${target ? join(root, target) : root}${note}`
  })
}

// 옛 구조가 남아 있으면 옮길 자리를 stderr 로 알리고 false 를 돌려준다. 부르는 쪽은 종료 코드 2 로 끝난다.
// bypass 는 옮기기 전에 그 명령을 돌리는 방법이다. null 이나 빈 문자열이면 그 줄을 쓰지 않는다.
export function requireMigrated(repo: string, script: string, bypass: string | null = DEFAULT_BYPASS): boolean {
  const left = legacyPaths(repo)
  if (left.length === 0) return true
  const lines = [
    `${script}: 옛 위치가 남아 있다: ${left.join(", ")}`,
    `  새 위치(${orchDir(repo)})의 설정과 지시서만 읽으므로 이대로 돌면 저장소 값이 빠진다.`,
    "  옮기는 명령은 없다. 머지 큐와 worker 가 돌지 않을 때 아래 자리로 직접 옮긴다(폴더는 안의 항목을 합친다).",
    ...moveLines(repo, left),
  ]
  if (bypass) lines.push(`  옮기기 전에 꼭 돌려야 하면 ${bypass}.`)
  process.stderr.write(`${lines.join("\n")}\n`)
  return false
}

// 옛 구조가 남아 있으면 알리기만 한다. 대기처럼 멈추면 옮길 수도 없게 되는 명령이 쓴다.
export function warnLegacy(repo: string, script: string): void {
  const left = legacyPaths(repo)
  if (left.length === 0) return
  process.stderr.write(`${script}: 옛 위치가 남아 있다(${left.join(", ")}). 대기가 끝나면 ${orchWord()} paths check 가 알리는 자리로 직접 옮긴다\n`)
}
