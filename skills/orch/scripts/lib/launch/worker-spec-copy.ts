// 지시서와 명시적으로 가리킨 로컬 파일을 worker 워크트리의 git 무시 폴더에 복사해 외부 읽기 확인 창을 피한다.
// 공통 지시서는 복사하지 않는다. 합친 문서(lib/spec/common-document.ts)를 .orch/worker-specs/spec-common.md 에 쓰고 지시서가 그 파일을 가리키게 한다.
// 워크트리마다 worker 는 한 번에 하나라 자리도 하나다. 틀과 설정은 모른다.
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path"
import { ensure, ensureIgnored, orchDir } from "../paths.ts"
import { COMMON_FILE, commonFile, commonRefOf, isOwn, keptOriginal, ownMark } from "../spec/common-document.ts"
import { readSpecFrontmatter, updateSpecFrontmatter } from "../spec/spec-frontmatter.ts"

const TEXT_EXTENSIONS = new Set([".md", ".txt", ".json", ".yaml", ".yml", ".ts", ".tsx", ".js", ".py", ".sh"])
// `/` 가 든 상대 경로로 적은 공통 지시서. 절대경로 안의 조각은 앞 글자가 `/` 라 잡지 않는다
const COMMON_RELATIVE = /(^|[\s`'"(<[:])((?:\.{1,2}\/)?(?:[\w.-]+\/)+spec-common\.md)(?![\w.-])/gm
// 주 checkout 의 orch 폴더에만 있는 자료(`.orch/data/`), worker 반환 파일(`.orch/from-workers/`), 지시서 첨부(`.orch/specs/<지시서 이름>/`)를
// 상대 경로로 적은 낱말. 첨부는 주 checkout 절대경로로 바꾼 뒤 아래 절대경로 처리가 복사한다.
// `.orch/scratch/` 처럼 워크트리 안에 두라는 자리는 건드리지 않는다
const ORCH_RELATIVE = /(^|[\s`'"(<[:=])(?:\.\/)?\.orch\/(?=(?:data|from-workers|specs(?=\/(?!spec-common\.md)))\/)/gm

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
  mkdirSync(dirname(file), { recursive: true })
  try {
    writeFileSync(file, `${ownMark()}\n`, { flag: "wx" })
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false
    throw e
  }
}

export const workerCommonPath = (worktree: string): string => join(worktree, ".orch", "worker-specs", COMMON_FILE)

// 합친 문서를 워크트리에 쓴다. 쓰다 만 파일을 worker 가 읽지 않게 임시 파일에서 옮긴다
export function writeWorkerCommon(worktree: string, text: string): string {
  const file = workerCommonPath(worktree)
  // orch 루트를 다른 폴더로 옮긴 저장소에서도 worker 가 이 폴더를 커밋하지 않게 한다
  ensureIgnored(worktree, ".orch")
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(temp, text)
    renameSync(temp, file)
  } finally {
    rmSync(temp, { force: true })
  }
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

// 지시서를 워크트리에 복사한다. 공통 지시서를 가리키는 자리는 모두 common 으로 바꾼다
export function copyWorkerSpec(spec: string, repo: string, worktree: string, common: string): string {
  const source = realpathSync(spec)
  const sourceDir = dirname(source)
  const root = realpathSync(repo)
  const targetDir = join(worktree, ".orch", "worker-specs", createHash("sha256").update(source).digest("hex").slice(0, 12))
  mkdirSync(targetDir, { recursive: true })
  const copied = new Map<string, string>()
  const commons = new Set([commonRefOf(spec, repo), commonFile(repo), join(sourceDir, COMMON_FILE)].flatMap((file) => (fileAt(file) ? [file, realpathSync(file)] : [file])))
  // ORCH_DIR 로 옮긴 orch 폴더의 반환 파일도 worker 가 주 checkout 의 원본을 고치게 복사하지 않는다
  const handoffDirs = [join(root, ".orch", "from-workers"), join(orchDir(root), "from-workers")]
  const copy = (file: string): string => {
    const real = realpathSync(file)
    if (real !== source && commons.has(real)) return common
    const existing = copied.get(real)
    if (existing) return existing
    const destination = join(targetDir, createHash("sha256").update(real).digest("hex").slice(0, 12) + "-" + basename(real))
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
    // from-workers 출력 경로는 그대로 둔다. 각 경로 낱말을 한 번씩 바꿔 접두사가 같은 경로를 건드리지 않는다.
    contents = contents.replace(/\/[^\s`'"<>()[\]]+/g, (token) => {
      const candidate = token.replace(/[.,;:]$/, "").replace(/(?:#.*|:\d+(?::\d+)?)$/, "")
      // 처음 쓰는 저장소에는 저장소 파일이 아직 없을 수 있다
      if (candidate !== real && commons.has(candidate)) return common + token.slice(candidate.length)
      if (!candidate || candidate === real || !fileAt(candidate)) return token
      const resolved = realpathSync(candidate)
      if ((!inside(resolved, root) && !inside(resolved, sourceDir)) || handoffDirs.some((dir) => inside(resolved, dir))) return token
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
    // worker 가 열지 못한다. 저장소 루트, 지시서 폴더 순으로 풀고, 못 풀면 합친 문서로 본다.
    contents = contents.replace(COMMON_RELATIVE, (_token: string, lead: string, rel: string) => {
      const target = [join(root, rel), join(sourceDir, rel)].find(fileAt)
      return lead + (target ? copy(target) : common)
    })
    if (document?.format === "frontmatter") contents = updateSpecFrontmatter(contents, ["common"], common)
    writeFileSync(destination, contents)
    return destination
  }
  return copy(source)
}

// 지시서를 복사하고 첫 지시 줄을 그 경로로 바꾼다. 본문에 공통 지시서 경로가 없는 옛 형식도 읽도록 경로를 줄에도 적는다.
// Task 의 첫 지시 줄에는 정리 명령이 찾는 원본 경로도 남긴다.
// 쓰지 못하면 던진다. 저장소 파일만 넘기면 worker 가 공통 규칙을 통째로 모른 채 일하기 때문이다(스펙 DECISION8)
export function workerSpecLine(line: string, spec: string, repo: string, worktree: string, common: string): { line: string; spec: string } {
  const source = realpathSync(spec)
  const copied = copyWorkerSpec(source, repo, worktree, common)
  return { line: `${line.replace(source, copied)} 공통 지시서는 ${common} 이다. 먼저 읽는다. 원본 지시서 경로(정리용): ${source}`, spec: copied }
}
