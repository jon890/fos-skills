// 리뷰할 변경의 범위를 정하고, diff 를 모델이 읽을 글과 댓글을 달 수 있는 줄로 바꾼다.
// 의존 설치 없이 돌아 Node 내장 모듈만 쓴다.
import { spawnSync } from "node:child_process"

/** 도구가 만들어 사람이 읽지 않는 파일. 이름만 알리고 내용은 리뷰하지 않는다. */
export function generated(path: string): boolean {
  return /(^|\/)package-lock\.json$/.test(path) || path === "scripts/test-runner/shard-times.json" || path === "docs/images/development-loop.svg"
}

export type Side = "RIGHT" | "LEFT"
export type DiffLine = {
  kind: "+" | "-" | " "
  old: number
  now: number
  text: string
}
export type DiffFile = { path: string; hunks: DiffLine[][] }
export type Range = {
  // 비교의 왼쪽. 처음이면 공통 조상 커밋, 다시 리뷰하면 지난 리뷰에 기준 브랜치를 합친 tree 다.
  from: string
  // 지금 head 와 기준 브랜치의 공통 조상 커밋
  ancestor: string
  mode: "full" | "incremental"
}
/** 지난 리뷰가 끝까지 본 커밋과 그때의 공통 조상 */
export type Reviewed = { reviewed: string; ancestor: string }

/** git 을 부르는 함수. 테스트는 프로세스를 띄우지 않으려고 가짜를 넘긴다. allowed 는 실패로 보지 않는 종료 코드다. */
export type Git = (cwd: string, args: string[], allowed?: number[]) => string

// 모든 git 명령에 붙이는 옵션. 속성을 빈 tree 에서 읽어 PR 의 .gitattributes 를 쓰지 않는다.
// PR 이 -diff, binary, diff=<드라이버> 를 적어 바뀐 내용을 리뷰에서 빼지 못하게 한다. 진짜 이진 파일은 git 이 내용으로 알아본다.
export const GIT_OPTIONS = ["-c", "core.quotePath=false", "--attr-source=4b825dc642cb6eb9a060e54bf8d69288fbee4904"]

export function git(cwd: string, args: string[], allowed = [0]): string {
  const run = spawnSync("git", [...GIT_OPTIONS, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  })
  if (run.error) throw run.error
  if (!allowed.includes(run.status ?? -1)) throw new Error(`git ${args[0]} 실패(${run.status}): ${run.stderr.trim()}`)
  return run.stdout
}

/**
 * 비교의 왼쪽을 정한다. 다시 리뷰할 때는 지난 리뷰 커밋에 지금 head 가 품은 기준 브랜치를 합친 tree 와 비교한다.
 * main 을 합쳐 들어온 변경은 양쪽에 똑같이 있어 diff 에서 빠지고, 작성자의 변경과 충돌을 푼 줄만 남는다.
 * 지난 커밋을 찾지 못하면(강제 push 뒤 지워진 커밋) 전체를 다시 본다.
 * 지난 리뷰의 공통 조상이 지금 공통 조상에 들어 있지 않아도 전체를 본다. PR 의 base 를 바꿔, 리뷰하지 않은 앞 커밋이 PR 에 새로 들어온 경우다.
 */
export function reviewRange(cwd: string, base: string, head: string, last: Reviewed | null, run: Git = git): Range {
  const ancestor = run(cwd, ["merge-base", base, head]).trim()
  if (!last || !hasCommit(cwd, last.reviewed, run) || !contains(cwd, last.ancestor, ancestor, run)) return { from: ancestor, ancestor, mode: "full" }
  // 충돌이 나면 1 로 끝나지만 충돌 표시가 든 tree 를 그대로 낸다.
  const merged = run(cwd, ["merge-tree", "--write-tree", "--no-messages", last.reviewed, ancestor], [0, 1])
  const tree = merged.split("\n")[0].trim()
  if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new Error("지난 리뷰와 기준 브랜치를 합친 tree 를 만들지 못했다")
  return { from: tree, ancestor, mode: "incremental" }
}

function hasCommit(cwd: string, sha: string, run: Git): boolean {
  try {
    run(cwd, ["cat-file", "-e", `${sha}^{commit}`])
    return true
  } catch {
    return false
  }
}

/** ancestor 커밋이 descendant 의 이력에 들어 있는가. 커밋이 없거나 비교하지 못하면 아닌 것으로 본다. */
export function contains(cwd: string, ancestor: string, descendant: string, run: Git): boolean {
  try {
    run(cwd, ["merge-base", "--is-ancestor", ancestor, descendant])
    return true
  } catch {
    return false
  }
}

/**
 * 두 지점의 diff 를 파일마다 나눈다. 저장소나 사용자의 diff 설정에 흔들리지 않게 형식을 고정한다.
 * git 은 두 커밋을 비교할 때도 PR 의 .gitmodules 에 적힌 ignore 를 따른다. 서브모듈 변경이 빠지지 않게 끈다.
 */
export function readDiff(cwd: string, from: string, to: string, run: Git = git): DiffFile[] {
  return parseDiff(run(cwd, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "--find-renames", "--unified=3", "--src-prefix=a/", "--dst-prefix=b/", from, to]))
}

export function parseDiff(text: string): DiffFile[] {
  const files: DiffFile[] = []
  let file: DiffFile | undefined
  let hunk: DiffLine[] = []
  let old = 0
  let now = 0
  let oldLeft = 0
  let nowLeft = 0
  for (const line of text.split("\n")) {
    // hunk 안의 줄은 머리에 적힌 줄 수로 센다. 본문에 든 `--- ` 나 `diff --git` 을 머리로 읽지 않는다.
    if (file && (oldLeft > 0 || nowLeft > 0)) {
      const kind = line[0]
      if (kind === "+" || kind === "-" || kind === " ") {
        hunk.push({ kind, old, now, text: line.slice(1) })
        if (kind !== "+") {
          old++
          oldLeft--
        }
        if (kind !== "-") {
          now++
          nowLeft--
        }
      }
      continue
    }
    if (line.startsWith("diff --git ")) {
      file = { path: headerPath(line), hunks: [] }
      files.push(file)
      continue
    }
    if (!file) continue
    // 이름에 공백이 있으면 git 이 경로 뒤에 탭을 붙인다.
    if (line.startsWith("rename to ")) file.path = line.slice(10)
    else if (line.startsWith("--- a/")) file.path = line.slice(6).replace(/\t$/, "")
    else if (line.startsWith("+++ b/")) file.path = line.slice(6).replace(/\t$/, "")
    const at = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (!at) continue
    old = Number(at[1])
    oldLeft = Number(at[2] ?? 1)
    now = Number(at[3])
    nowLeft = Number(at[4] ?? 1)
    hunk = []
    file.hunks.push(hunk)
  }
  return files
}

function headerPath(line: string): string {
  const rest = line.slice("diff --git ".length)
  // `a/<이름> b/<이름>` 에서 두 이름이 같으므로 길이의 절반이 이름이다. 이름이 바뀐 파일은 뒤의 줄이 고친다.
  return rest.slice((rest.length + 1) / 2 + 2)
}

// 한 번에 읽힐 diff 의 크기. 한글은 글자마다 3바이트라 바이트가 토큰 수에 더 가깝다.
// 896KB 까지는 잰 리뷰가 모두 끝까지 읽었고, 1.2MB 에서 처음 실패가 나왔고, 2.3MB 는 읽지 못했다(2026-12-26 실측).
export const PART_BYTES = 300_000

/**
 * 리뷰할 파일을 크기에 맞춰 나눈다. 순서를 지켜 같은 폴더의 파일을 함께 두고, 파일 하나는 쪼개지 않는다.
 * 크기를 넘는 파일은 혼자 한 부분이 된다. 볼 파일이 없어도 앞 지적을 확인하도록 빈 부분 하나를 낸다.
 */
export function splitFiles(files: DiffFile[], limit = PART_BYTES): DiffFile[][] {
  const parts: DiffFile[][] = [[]]
  let size = 0
  for (const file of files.filter(({ path }) => !generated(path))) {
    const bytes = Buffer.byteLength(renderDiff([file]).diff)
    if (size > 0 && size + bytes > limit) {
      parts.push([])
      size = 0
    }
    parts.at(-1)!.push(file)
    size += bytes
  }
  return parts
}

/** 모델이 읽을 diff 와 파일 목록. 줄 앞에 새 파일의 줄 번호를 붙여 모델이 번호를 셈하지 않게 한다. */
export function renderDiff(files: DiffFile[]): {
  diff: string
  index: string
  count: number
} {
  const lines: string[] = []
  const index: string[] = []
  let count = 0
  for (const file of files) {
    if (generated(file.path)) {
      index.push(`- ${file.path}: 도구가 만든 파일이라 내용을 넣지 않았다`)
      continue
    }
    count++
    const start = lines.length + 1
    lines.push(`=== ${file.path}`)
    if (file.hunks.length === 0) lines.push("(내용 변경 없음: 이름, 권한 변경이거나 이진 파일)")
    for (const hunk of file.hunks) {
      lines.push("@@")
      for (const { kind, now, text } of hunk) lines.push(`${kind === "-" ? "".padStart(6) : String(now).padStart(6)} ${kind}${text}`)
    }
    index.push(`- ${file.path}: diff.txt ${start}~${lines.length}줄`)
  }
  return {
    diff: lines.join("\n") + "\n",
    index: index.join("\n") + "\n",
    count,
  }
}

export type Spot = { path: string; side: Side; line: number }

/**
 * 지적을 달 자리를 고른다. GitHub 는 PR diff 에 보이는 줄에만 댓글을 받는다.
 * 같은 파일의 가장 가까운 줄, 없으면 경로가 가장 비슷한 바뀐 파일의 첫 줄이다. 달 줄이 하나도 없으면 null 이다.
 */
export function nearestSpot(files: DiffFile[], path: string, line: number | null): Spot | null {
  const candidates = files.map((file) => ({ path: file.path, spots: spotsOf(file) })).filter(({ spots }) => spots.length > 0)
  const same = candidates.find((file) => file.path === path)
  if (same) {
    if (line === null) return same.spots[0]
    return same.spots.reduce((best, spot) => (Math.abs(spot.line - line) < Math.abs(best.line - line) ? spot : best))
  }
  const [closest] = candidates.toSorted((a, b) => sharedDepth(b.path, path) - sharedDepth(a.path, path))
  return closest?.spots[0] ?? null
}

/** 바뀐 줄을 문맥 줄보다 앞에 둔다. 새 쪽에 줄이 없는 지운 파일만 옛 쪽 줄을 쓴다. */
function spotsOf(file: DiffFile): Spot[] {
  const rows = file.hunks.flat()
  const right = rows.filter(({ kind }) => kind !== "-")
  const side: Side = right.length > 0 ? "RIGHT" : "LEFT"
  return (side === "RIGHT" ? right : rows)
    .toSorted((a, b) => Number(a.kind === " ") - Number(b.kind === " "))
    .map((row) => ({
      path: file.path,
      side,
      line: side === "RIGHT" ? row.now : row.old,
    }))
}

function sharedDepth(a: string, b: string): number {
  const left = a.split("/")
  const right = b.split("/")
  const differs = left.findIndex((part, index) => part !== right[index])
  return differs === -1 ? left.length : differs
}
