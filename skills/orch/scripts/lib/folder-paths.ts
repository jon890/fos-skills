// 저장된 경로와 세션이 넘긴 경로를 작업 폴더의 지금 이름에 맞춘다. 설계: docs/features/orch/foreman-folder/design.md 「이동 앞뒤의 경로」.
//
// 파일을 열거나 있는지 볼 경로는 livePath, 비교할 키는 keyPath 로 바꾼다. 저장한 글자는 고치지 않는다.
// 바꾸기는 양쪽으로 한다. 저장소마다 옮기는 순서가 다르고 되돌릴 수도 있어, 경로가 가리키는 저장소를 판단해 그 이름으로 바꾼다.
// 폴더를 옮기지 않은 저장소의 경로와, 작업 폴더가 아닌 경로는 그대로다.

import { existsSync, readFileSync } from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { folderState, isWorktree, StateUnavailable, trackedPath, workFolder, worktreeFolder } from "./folder-place.ts"
import { realPath } from "./fs.ts"
import { mainCheckout } from "./git.ts"
import { expandUser } from "./paths.ts"
import { FOLDER_MARK, isWorkFolderName, NEW_FOLDER, OLD_FOLDER, otherFolderName, workFolderNamePattern, type WorkFolderName } from "./work-folder.ts"

const HAS_FOLDER = new RegExp(`(?:^|/)${workFolderNamePattern()}(?:/|$)`)

// 워크트리에서 주 checkout 과 따로 움직이는 폴더(lib/folder-place.ts 의 worktreeFolder)
const WORKTREE_PARTS = new Set(["worker-specs", "scratch"])

function nameIn(top: string, segment: WorkFolderName, inner: string[], soft: boolean): WorkFolderName {
  if (!existsSync(top)) return segment
  if (isWorktree(top)) {
    if (inner[0] !== undefined && WORKTREE_PARTS.has(inner[0])) return soft && !settled(mainCheckout(top)) ? segment : worktreeFolder(top, inner[0])
    return existsSync(join(top, segment)) || !existsSync(join(top, otherFolderName(segment))) ? segment : otherFolderName(segment)
  }
  if (soft && !settled(top)) return segment
  const name = workFolder(top)
  // 옮긴 자리가 없으면 작업 폴더가 아니거나 아직 만들지 않은 것이라 그대로 둔다
  if (!existsSync(join(top, name))) return segment
  if (segment === NEW_FOLDER && name === OLD_FOLDER && othersPath(top, inner)) return segment
  // 추적 파일만 다른 이름의 폴더에 있을 수 있다
  return inner.length > 0 && trackedPath(top, join(...inner), name) !== join(top, name, ...inner) ? otherFolderName(name) : name
}

// 옛 위치를 쓰는 저장소에 있는 .foreman 은 다른 도구의 폴더이거나 추적 파일만 든 폴더다. 거기 있는 파일의 경로는 적힌 대로 둔다.
// 되돌린 저장소의 기록은 .orch 쪽에만 있는 것으로 알아본다. 두 쪽에 모두 없으면 첫 폴더(specs, queue)가 .orch 에만 있을 때만 바꾼다
function othersPath(top: string, inner: string[]): boolean {
  const [old, fresh] = [join(top, OLD_FOLDER), join(top, NEW_FOLDER)]
  if (!existsSync(fresh)) return false
  if (existsSync(join(fresh, ...inner))) return true
  if (existsSync(join(old, ...inner))) return false
  return !existsSync(join(old, inner[0] ?? "")) || existsSync(join(fresh, inner[0] ?? ""))
}

const settled = (main: string): boolean => folderState(main).kind === "use"

// 절대 경로의 지금 자리. 폴더를 옮기는 중이면 기다리고, 정할 수 없으면 StateUnavailable 을 던진다.
// soft 는 기다리거나 던지지 않고 받은 경로를 그대로 낸다. 그 경로를 쓰지 않을 수도 있는 설정 읽기가 쓴다
export function livePath(path: string, options: { soft?: boolean } = {}): string {
  if (!isAbsolute(path) || !HAS_FOLDER.test(path)) return path
  const parts = path.split(sep)
  for (let i = 1; i < parts.length; i++) {
    const segment = parts[i]
    if (isWorkFolderName(segment)) parts[i] = nameIn(parts.slice(0, i).join(sep) || sep, segment, parts.slice(i + 1).filter(Boolean), options.soft === true)
  }
  return parts.join(sep)
}

// 저장된 기록의 칸을 읽을 때 쓴다. 값이 없으면 그대로 둔다. 다른 저장소의 폴더를 정하지 못하면 기다리지 않고 받은 경로를 그대로 낸다.
// 던지거나 기다리면 그 줄 하나 때문에 이 저장소의 기록 전체를 읽지 못하거나 줄마다 멈춘다. 그 파일을 열 때는 readLive 를 쓴다
export function livePathOr<T extends string | null | undefined>(path: T): T {
  if (typeof path !== "string") return path
  try {
    return livePath(path, { soft: true }) as T
  } catch (error) {
    if (error instanceof StateUnavailable) return path
    throw error
  }
}

// 경로가 가리키는 저장소의 폴더를 지금 정하지 못하는지
export function unsettled(path: string): boolean {
  const parts = path.split(sep)
  return parts.some((segment, i) => {
    if (i === 0 || !isWorkFolderName(segment)) return false
    const top = parts.slice(0, i).join(sep) || sep
    return existsSync(top) && !settled(isWorktree(top) ? mainCheckout(top) : top)
  })
}

// 저장된 경로의 파일을 연다. 폴더 이름은 한 번에 바뀌므로, 정하지 못하는 동안에도 그 파일은 적힌 자리나 다른 이름의 자리에 있다.
// 둘 다 없을 때만 livePath 로 기다리거나 던진다. 멈춘 이동을 파일이 없는 것으로 보고 다르게 처리하지 않게 하려는 것이다
export function readLive(path: string): string {
  const places = [livePath(path, { soft: true })]
  if (unsettled(path))
    places.push(
      places[0]
        .split(sep)
        .map((segment) => (isWorkFolderName(segment) ? otherFolderName(segment) : segment))
        .join(sep),
    )
  for (const place of places) {
    try {
      return readFileSync(place, "utf8")
    } catch (error) {
      if (!gone(error)) throw error
    }
  }
  return readMoved(livePath(path))
}

// 폴더를 옮기면 옛 자리는 표지 파일이라 ENOTDIR, 되돌리면 새 자리가 없어 ENOENT 다
const gone = (error: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")

// 방금 구한 경로의 파일을 읽는다. 다른 저장소가 그사이 폴더를 옮기면 있는 파일도 없다고 나오므로, 없으면 지금 자리를 다시 구해 달라졌을 때 다시 읽는다.
// 지금 자리에도 없을 때만 그 오류를 던진다. 읽은 결과로 다른 기록을 지우거나 고치면 이 함수 대신 withFolderFile(lib/usage-mark.ts) 안에서 읽는다
export function readMoved(path: string): string {
  for (let at = path; ;) {
    try {
      return readFileSync(at, "utf8")
    } catch (error) {
      if (!gone(error)) throw error
      const live = livePath(path)
      if (live === at) throw error
      at = live
    }
  }
}

// 방금 구한 경로에 파일이 있는지. readMoved 처럼 옮긴 자리까지 본다
export function existsMoved(path: string): boolean {
  for (let at = path; !existsSync(at);) {
    const live = livePath(path)
    if (live === at) return false
    at = live
  }
  return true
}

// 대기 목록의 줄. 기다리는 사이 폴더를 옮겼으면 지시서, 다시 부를 인자, 등록한 루프의 작업 폴더가 옛 이름이다. 클라우드 기록에 든 사본에는 칸이 없을 수 있다
export function liveWait<T extends { spec?: string | null; args?: string[]; cwd?: string; originRoot?: string }>(row: T): T {
  return {
    ...row,
    ...(row.spec ? { spec: livePathOr(row.spec) } : {}),
    ...(row.args && row.cwd ? { args: liveArgs(row.args, row.cwd) } : {}),
    ...(row.originRoot ? { originRoot: livePathOr(row.originRoot) } : {}),
  }
}

// 주 checkout 기준 상대 경로나 절대 경로로 적은 설정 값. 적은 꼴을 지킨다
export function liveSetting(main: string, value: string): string {
  const expanded = expandUser(value)
  const full = resolve(main, expanded)
  const live = livePath(full, { soft: true })
  return live === full ? value : isAbsolute(expanded) ? live : relative(main, live)
}

// 비교할 때만 쓰는 꼴. 작업 폴더를 늘 .orch 로 적는다. 파일을 여는 데 쓰지 않는다
export function keyPath(path: string): string {
  if (!path.includes(NEW_FOLDER)) return path
  const parts = path.split(sep)
  for (let i = 1; i < parts.length; i++) {
    if (parts[i] !== NEW_FOLDER) continue
    // 이동 표시 없이 있는 .foreman 은 다른 도구의 폴더다. 폴더가 없으면 되돌렸거나 저장소가 사라진 것이라 바꾼다
    const folder = parts.slice(0, i + 1).join(sep)
    if (!existsSync(folder) || existsSync(join(folder, FOLDER_MARK))) parts[i] = OLD_FOLDER
  }
  return parts.join(sep)
}

// 두 경로가 같은 파일인지 볼 때의 키. 지금 자리의 실경로를 키 꼴로 바꾼다
export const fileKey = (path: string): string => keyPath(realPath(livePath(resolve(path))))

// 세션이 넘긴 인자 가운데 경로뿐인 것(값 하나나 `--이름=값`)을 지금 자리로 바꾼다. 받은 경로가 있으면 그대로 둔다.
// 상대 경로에 공백이 있으면 문장으로 본다. 절대 경로는 폴더 이름에 공백이 있을 수 있다
export function liveArgs(args: readonly string[], cwd: string): string[] {
  return args.map((arg) => {
    const [, head = "", value = arg] = /^(--?[A-Za-z][\w-]*=)([^]*)$/.exec(arg) ?? []
    if (!HAS_FOLDER.test(value) || /[\r\n]/.test(value)) return arg
    const expanded = expandUser(value)
    if (!isAbsolute(expanded) && (/\s/.test(value) || !/^[\w.@-]/.test(value))) return arg
    const given = resolve(cwd, expanded)
    if (existsSync(given)) return arg
    const live = livePath(given, { soft: true })
    if (live === given) return arg
    return head + (isAbsolute(expanded) ? live : relative(cwd, live))
  })
}
