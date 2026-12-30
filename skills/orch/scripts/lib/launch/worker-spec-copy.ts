// 지시서와 명시적으로 가리킨 로컬 파일을 worker 워크트리의 git 무시 폴더에 복사해 외부 읽기 확인 창을 피한다.
// 공통 지시서는 복사하지 않는다. 합친 문서(lib/spec/common-document.ts)를 .orch/worker-specs/spec-common.md 에 쓰고 지시서가 그 파일을 가리키게 한다.
// 워크트리마다 worker 는 한 번에 하나라 자리도 하나다. 틀과 설정은 모른다.
// `spec-common.md` 의 상대 경로는 공통 지시서의 자리를 가리킬 때만 합친 문서로 바꾼다. 저장소에도 같은 이름의 추적 파일(틀)이 있을 수 있어 이름으로 바꾸지 않는다.
// 다른 파일이면 후보 경로(저장소 루트, 지시서 폴더 순)마다 워크트리의 자리를 구해, 있으면 그 파일을 가리킨다.
// 적은 그대로 그 파일이 열리면 글자를 두고 아니면 절대 경로로 쓴다. 워크트리에 없으면 복사한다.
// 복사는 파일마다 한 자리에 모으므로, 보고서 옆의 `eval/` 처럼 원본 폴더를 기준으로 적은 상대 경로는 사본에서 열리지 않는다.
// 옆 폴더의 크기와 쓰임을 알 수 없어 함께 복사하지 않고, 띄우기 전에 besideWarnings 가 알린다.
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, extname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { makeFolder, worktreeFolder } from "../folder-place.ts"
import { keyPath, livePath } from "../folder-paths.ts"
import { ensure, ensureIgnored, orchDir } from "../paths.ts"
import { workFolderNamePattern } from "../work-folder.ts"
import { COMMON_FILE, commonFile, commonRefOf, isOwn, keptOriginal, ownMark } from "../spec/common-document.ts"
import { WORKER_ARTIFACT_GUIDE } from "../spec/spec.ts"
import { readSpecFrontmatter, updateSpecFrontmatter } from "../spec/spec-frontmatter.ts"

const TEXT_EXTENSIONS = new Set([".md", ".txt", ".json", ".yaml", ".yml", ".ts", ".tsx", ".js", ".py", ".sh"])
// `/` 가 든 상대 경로로 적은 공통 지시서. 절대경로 안의 조각은 앞 글자가 `/` 라 잡지 않는다
const COMMON_RELATIVE = /(^|[\s`'"(<[:])((?:\.{1,2}\/)?(?:[\w.-]+\/)+spec-common\.md)(?![\w.-])/gm
// 주 checkout 의 orch 폴더에만 있는 자료(`.orch/data/`), worker 반환 파일(`.orch/from-workers/`), 지시서 첨부(`.orch/specs/<지시서 이름>/`)를
// 상대 경로로 적은 낱말. 첨부는 주 checkout 절대경로로 바꾼 뒤 아래 절대경로 처리가 복사한다.
// `.orch/scratch/` 처럼 워크트리 안에 두라는 자리는 건드리지 않는다
export const ORCH_RELATIVE = new RegExp(`(^|[\\s\`'"(<[:=])(?:\\.\\/)?${workFolderNamePattern()}\\/(?=(?:data|from-workers|specs(?=\\/(?!spec-common\\.md)))\\/)`, "gm")

function inside(file: string, directory: string): boolean {
  const rel = relative(directory, file)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function fileAt(file: string): boolean {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

// 처음 쓰는 저장소의 파일을 정리 표시만 넣어 만든다. 뒤에 스킬이 새 값을 추가해도 정리한 저장소로 보여 막히지 않는다. 이미 있으면 그대로 둔다
export function writeOwnFile(repo: string, file: string): boolean {
  ensure("specs", repo)
  makeFolder(dirname(file))
  try {
    writeFileSync(file, `${ownMark()}\n`, { flag: "wx" })
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false
    throw e
  }
}

// 워크트리의 지시서 폴더. 폴더를 옮기기 전에 띄운 워크트리에는 옛 이름으로 남아 있어 있는 쪽을 쓴다
const workerSpecs = (worktree: string): string => join(worktree, worktreeFolder(worktree, "worker-specs"), "worker-specs")

export const workerCommonPath = (worktree: string): string => join(workerSpecs(worktree), COMMON_FILE)

// 합친 문서를 워크트리에 쓴다. 쓰다 만 파일을 worker 가 읽지 않게 임시 파일에서 옮긴다
export function writeWorkerCommon(worktree: string, text: string): string {
  const file = workerCommonPath(worktree)
  // orch 루트를 다른 폴더로 옮긴 저장소에서도 worker 가 이 폴더를 커밋하지 않게 한다
  ensureIgnored(worktree, worktreeFolder(worktree, "worker-specs"))
  mkdirSync(dirname(file), { recursive: true })
  writeFileAtomic(file, text)
  return file
}

// 이 워크트리의 worker 가 처음 받은 공통 지시서(설계의 「후속 지시」). 없으면 null 이고 새 worker 처럼 합친다.
// 합친 문서, 이전 버전이 만든 복사본 가운데 가장 최근 것, 정리하지 않은 저장소 파일, 정리 표시가 가리키는 보관한 원본 순서다.
// 뒤의 둘은 워크트리 밖의 파일이라 워크트리에 옮겨 쓴다
export function receivedCommon(worktree: string, repo: string, spec: string): string | null {
  const merged = workerCommonPath(worktree)
  if (fileAt(merged)) return merged
  const folder = dirname(merged)
  let copies: string[] = []
  try {
    copies = readdirSync(folder)
      .map((name) => join(folder, name, COMMON_FILE))
      .filter(fileAt)
  } catch {
    // 복사본 폴더가 없다
  }
  const latest = copies.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]
  if (latest) return latest
  const own = commonRefOf(spec, repo)
  if (!fileAt(own)) return null
  const text = readFileSync(own, "utf8")
  if (!isOwn(text)) return writeWorkerCommon(worktree, text)
  const original = keptOriginal(text)
  return original && fileAt(original) ? writeWorkerCommon(worktree, readFileSync(original, "utf8")) : null
}

// 글에서 절대경로로 볼 낱말과, 그 낱말에서 문장 부호와 줄 번호를 뗀 경로. 복사와 besideWarnings 가 함께 쓴다
const ABSOLUTE = "/[^\\s`'\"<>()[\\]]+"

// roots 는 저장소와 지시서 폴더다. 그 경로에 공백이 있어도 거기서 시작하는 경로는 한 낱말로 읽는다
function absoluteIn(roots: string[]): RegExp {
  const known = [...new Set(roots)].sort((a, b) => b.length - a.length).map((root) => root.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"))
  return new RegExp(`(?:${known.join("|")})?${ABSOLUTE}`, "g")
}

const pathOfToken = (token: string): string => token.replace(/[.,;:]$/, "").replace(/(?:#.*|:\d+(?::\d+)?)$/, "")

// 낱말이 가리키는 경로. 그대로는 없고 뒤에 붙은 조사나 굵은 글씨 표시를 떼면 있으면 뗀 경로다
function pathIn(token: string, exists: (path: string) => boolean): string {
  const plain = pathOfToken(token)
  const bare = pathOfToken(token.replace(/(?:\*|[^\x21-\x7e])+[.,;:]?$/, ""))
  return !exists(plain) && exists(bare) ? bare : plain
}

// 복사할 수 있는 자리. 저장소와 지시서 폴더 안이고 worker 반환 자리(from-workers)가 아니다.
// ORCH_DIR 로 옮긴 orch 폴더의 반환 파일도 worker 가 주 checkout 의 원본을 고치게 복사하지 않는다
function copyable(root: string, sourceDir: string): (resolved: string) => boolean {
  const handoffDirs = [join(orchDir(root, ""), "from-workers"), join(orchDir(root), "from-workers")]
  return (resolved) => (inside(resolved, root) || inside(resolved, sourceDir)) && !handoffDirs.some((dir) => inside(resolved, dir))
}

// 글에서 상대 경로로 적은 낱말의 원본 옆 자리. 옆에 없으면 null 이다. `cases/를` 처럼 조사가 붙었으면 떼고 다시 본다
function besideOf(word: string, dir: string): { word: string; target: string } | null {
  if (/^[/~$-]|:\/\/|[*{}$]/.test(word)) return null
  const trimmed = pathOfToken(word)
  for (const rel of [trimmed, /^[\x21-\x7e]*/.exec(trimmed)?.[0] ?? ""]) {
    if ((rel.includes("/") || /[^.]\.[A-Za-z]\w{0,5}$/.test(rel)) && existsSync(join(dir, rel))) return { word: normalize(rel), target: join(dir, rel) }
  }
  return null
}

// 복사할 지시서와 자료가 상대 경로로 적은 옆 파일과 폴더 가운데 worker 쪽에 없는 것. 문서마다 한 줄이고 line 은 지시서의 줄이다.
// inWorktree 는 저장소 상대 경로가 worker 워크트리에 있는지 답한다. 지시서나 자료에 그 자리나 그것이 든 폴더의 절대 경로가 이미 있으면 뺀다.
// 지시서 폴더에는 다른 지시서가 함께 있어, 지시서가 파일 이름만 적은 것은 보지 않는다
export function besideWarnings(spec: string, repo: string, inWorktree: (rel: string) => boolean): { line: number; text: string }[] {
  const source = realpathSync(spec)
  const root = realpathSync(repo)
  const canCopy = copyable(root, dirname(source))
  const absolute = absoluteIn([root, resolve(repo), orchDir(root), dirname(source), dirname(resolve(spec))])
  const stated = new Set<string>()
  const found: { line: number; file: string; paths: Map<string, string> }[] = []
  const seen = new Set<string>()
  const visit = (file: string, from: number): void => {
    if (seen.has(file)) return
    seen.add(file)
    if (!TEXT_EXTENSIONS.has(extname(file).toLowerCase())) return
    const dir = dirname(file)
    const lines = readFileSync(file, "utf8").split("\n")
    for (const [index, raw] of lines.entries()) {
      const line = from || index + 1
      const text = raw.replace(ORCH_RELATIVE, (_token: string, lead: string) => `${lead}${orchDir(root)}/`).replace(absolute, (token) => livePath(token, { soft: true }))
      const paths = new Map<string, string>()
      for (const word of text.split(/[\s`'"<>()[\]|,]+/)) {
        const beside = besideOf(word, dir)
        if (!beside || basename(beside.target) === COMMON_FILE || inside(file, beside.target)) continue
        if (file === source && !beside.word.includes("/")) continue
        if (inWorktree(beside.word) || (inside(beside.target, root) && inWorktree(relative(root, beside.target)))) continue
        const first = beside.word.startsWith("..") ? beside.word : beside.word.replace(/\/.*$/, "/")
        paths.set(first, join(dir, first))
      }
      if (paths.size) found.push({ line, file, paths })
      for (const [token] of text.matchAll(absolute)) {
        const candidate = pathIn(token, existsSync)
        stated.add(candidate.replace(/\/+$/, ""))
        if (!fileAt(candidate)) continue
        const resolved = realpathSync(candidate)
        if (basename(resolved) !== COMMON_FILE && canCopy(resolved) && !(inside(resolved, root) && inWorktree(relative(root, resolved)))) visit(resolved, line)
      }
    }
  }
  visit(source, 0)
  // 자료가 든 폴더를 적었어도 worker 가 찾는다. 저장소 폴더 자체를 적은 것은 자료의 자리를 알려 주지 않아 세지 않는다
  const isStated = (target: string): boolean => {
    for (let dir = target.replace(/\/+$/, ""); dir !== root && dir !== dirname(dir); dir = dirname(dir)) if (stated.has(dir)) return true
    return false
  }
  const byFile = new Map<string, { line: number; paths: Map<string, string> }>()
  for (const { line, file, paths } of found) {
    const entry = byFile.get(file) ?? { line, paths: new Map<string, string>() }
    for (const [word, target] of paths) if (!isStated(target)) entry.paths.set(word, target)
    if (entry.paths.size) byFile.set(file, entry)
  }
  const list = (values: Iterable<string>) => [...values].map((value) => `\`${value}\``).join(", ")
  return [...byFile].map(([file, { line, paths }]) => ({
    line,
    text: `\`${basename(file)}\` 옆의 ${list(paths.keys())} 는 worker 쪽 사본 옆에 없다. worker 가 읽을 파일이나 폴더면 지시서에 절대 경로로 적는다: ${list(paths.values())}`,
  }))
}

// 지시서를 워크트리에 복사한다. 공통 지시서를 가리키는 자리는 모두 common 으로 바꾼다
export function copyWorkerSpec(spec: string, repo: string, worktree: string, common: string): string {
  const source = realpathSync(spec)
  const sourceDir = dirname(source)
  const root = realpathSync(repo)
  // 폴더 이름이 바뀐 뒤 같은 지시서를 다시 보내도 같은 자리에 쓴다
  const targetDir = join(workerSpecs(worktree), createHash("sha256").update(keyPath(source)).digest("hex").slice(0, 12))
  mkdirSync(targetDir, { recursive: true })
  const copied = new Map<string, string>()
  // 공통 지시서의 자리. 아직 없는 저장소 파일을 가리켜도 합친 문서로 본다
  const places = [commonRefOf(spec, repo), commonFile(repo), join(sourceDir, COMMON_FILE), join(orchDir(root), "specs", COMMON_FILE), join(orchDir(root, ""), "specs", COMMON_FILE)]
  const commons = new Set(places.flatMap((file) => (fileAt(file) ? [file, realpathSync(file)] : [file])))
  // 그 파일이 워크트리에서 놓이는 자리. 워크트리 안의 파일은 그대로고, 저장소의 파일은 같은 상대 경로다. 둘 다 아니면 없다
  const realWorktree = realpathSync(worktree)
  const placeInWorktree = (file: string): string | null => {
    if (inside(file, realWorktree)) return join(worktree, relative(realWorktree, file))
    return inside(file, root) ? join(worktree, relative(root, file)) : null
  }
  const canCopy = copyable(root, sourceDir)
  const absolute = absoluteIn([root, resolve(repo), orchDir(root), sourceDir, dirname(resolve(spec))])
  const copy = (file: string): string => {
    const real = realpathSync(file)
    if (real !== source && commons.has(real)) return common
    const existing = copied.get(real)
    if (existing) return existing
    const destination = join(targetDir, createHash("sha256").update(keyPath(real)).digest("hex").slice(0, 12) + "-" + basename(real))
    copied.set(real, destination)
    if (!TEXT_EXTENSIONS.has(extname(real).toLowerCase())) {
      copyFileSync(real, destination)
      return destination
    }
    let contents = readFileSync(real, "utf8")
    const document = real === source ? readSpecFrontmatter(contents) : null
    // `.orch/` 는 git 이 무시해 워크트리에 없다. 주 checkout 의 절대 경로로 바꾸면 아래 절대 경로 처리가
    // 있는 파일은 복사하고, 인계 출력 경로와 폴더는 주 checkout 을 가리킨 채로 둔다
    contents = contents.replace(ORCH_RELATIVE, (_token: string, lead: string) => `${lead}${orchDir(root)}/`)
    // 폴더를 옮기기 전에 쓴 지시서의 절대 경로는 옛 이름이다. worker 는 직접 여는 경로를 고치지 못하므로 사본에서 바꾼다
    contents = contents.replace(absolute, (token) => livePath(token, { soft: true }))
    // from-workers 출력 경로는 그대로 둔다. 각 경로 낱말을 한 번씩 바꿔 접두사가 같은 경로를 건드리지 않는다.
    contents = contents.replace(absolute, (token) => {
      const candidate = pathIn(token, (path) => commons.has(path) || fileAt(path))
      // 처음 쓰는 저장소에는 저장소 파일이 아직 없을 수 있다
      if (candidate !== real && commons.has(candidate)) return common + token.slice(candidate.length)
      if (!candidate || candidate === real || !fileAt(candidate)) return token
      const resolved = realpathSync(candidate)
      if (!canCopy(resolved)) return token
      const inWorktree = inside(resolved, root) ? join(worktree, relative(root, resolved)) : ""
      const replacement = commons.has(resolved)
        ? common
        : inside(resolved, worktree)
          ? resolved
          : inWorktree && fileAt(inWorktree) && readFileSync(resolved).equals(readFileSync(inWorktree))
            ? inWorktree
            : copy(resolved)
      return replacement + token.slice(candidate.length)
    })
    // 공통 지시서를 상대 경로(`.orch/specs/spec-common.md`)로 가리키면 워크트리에는 git 이 무시한 .orch/ 가 없어
    // worker 가 열지 못한다. 규칙은 머리 주석에 있다
    contents = contents.replace(COMMON_RELATIVE, (token: string, lead: string, rel: string) => {
      const candidates = [join(root, rel), join(sourceDir, rel)]
      const target = candidates.find(fileAt)
      if (target ? commons.has(realpathSync(target)) : candidates.some((file) => commons.has(file))) return lead + common
      for (const file of candidates) {
        const place = placeInWorktree(file)
        if (place && fileAt(place)) return place === join(worktree, rel) ? token : lead + place
        if (fileAt(file) && canCopy(realpathSync(file))) return lead + copy(file)
      }
      return token
    })
    if (document?.format === "frontmatter") contents = updateSpecFrontmatter(contents, ["common"], common)
    writeFileSync(destination, contents)
    return destination
  }
  return copy(source)
}

const ORIGINAL_SPEC_LABEL = " 원본 지시서 경로(정리용): "

// 지시서를 복사하고 첫 지시 줄을 그 경로로 바꾼다. 본문에 공통 지시서 경로가 없는 옛 형식도 읽도록 경로를 줄에도 적는다.
// Task 의 첫 지시 줄에는 정리 명령이 찾는 원본 경로도 남긴다.
// 쓰지 못하면 던진다. 저장소 파일만 넘기면 worker 가 공통 규칙을 통째로 모른 채 일하기 때문이다(스펙 DECISION8)
export function workerSpecLine(line: string, spec: string, repo: string, worktree: string, common: string): { line: string; spec: string } {
  const source = realpathSync(spec)
  const copied = copyWorkerSpec(source, repo, worktree, common)
  return { line: `${line.replace(source, copied)} 공통 지시서는 ${common} 이다. 먼저 읽는다.${ORIGINAL_SPEC_LABEL}${source}`, spec: copied }
}

// 여러 줄 메모가 붙어도 원본 경로 표시는 마지막 줄에 덧붙는다. 메모가 옛 지시를 인용했을 수 있어 마지막 표시를 읽는다.
export function originalWorkerSpec(instruction: string): string | null {
  if (!/^지시서 \/[^\r\n]+? 를 끝까지 읽고 수행한다\. [^\r\n]*못 읽으면 escalation 으로 알린다\./u.test(instruction)) return null
  const last = instruction.trimEnd().split("\n").at(-1) ?? ""
  const marker = last.lastIndexOf(ORIGINAL_SPEC_LABEL)
  if (marker === -1 || !/ 공통 지시서는 \/.+ 이다\. 먼저 읽는다\.$/u.test(last.slice(0, marker))) return null
  const source = last.slice(marker + ORIGINAL_SPEC_LABEL.length).split(` ${WORKER_ARTIFACT_GUIDE}`, 1)[0]
  return isAbsolute(source) && extname(source) === ".md" ? source : null
}
