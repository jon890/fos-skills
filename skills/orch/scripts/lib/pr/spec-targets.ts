// 앞 Run 의 첫 지시서로 브랜치를 연결한다.
import { readFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { loadConfig } from "../config.ts"
import { readSpecFiles } from "./last-pr.ts"
import { mainCheckout } from "../git.ts"
import { realPath } from "../fs.ts"
import { registeredRuns } from "../coordinator/loop.ts"
import { pathOf } from "../paths.ts"
import { branchesOf, verificationNeedOf } from "../spec/spec.ts"

type SpecRun = { run: string | null; specsDir: string | null }
type SpecTarget = { run: string; text: string }

// Run 에 등록하지 않아도 보는 기본 지시서 폴더와 설정에 적은 폴더
function defaultDirs(repo: string): SpecRun[] {
  const configured = loadConfig(repo).finish?.specs_dir
  return [pathOf("specs", repo), typeof configured === "string" ? configured : null].flatMap((dir) => (dir ? [{ run: "manual", specsDir: dir }] : []))
}

export function specTargets(repo: string, runs?: SpecRun[]): { targets: Map<string, SpecTarget> } {
  // 루프에 등록하지 않고 직접 리뷰를 판정할 때도 기본/설정 지시서를 본다.
  const sources = runs ?? [...registeredRuns(repo).map((r) => ({ run: r.run, specsDir: r.specs_dir })), ...defaultDirs(repo)]
  const targets = new Map<string, SpecTarget>()
  for (const { run, specsDir } of sources) {
    if (!run || !specsDir) continue
    const dir = isAbsolute(specsDir) ? specsDir : join(mainCheckout(repo), specsDir)
    const listed = readSpecFiles(dir)
    for (const spec of listed.files) {
      for (const branch of branchesOf(spec.text)) {
        if (!targets.has(branch)) targets.set(branch, { run, text: spec.text })
      }
    }
  }
  return { targets }
}

function textOf(path: string): string {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return ""
  }
}

export type VerificationSpec = { path: string; branch: string; pr: number | null; reason: string }

// `merge.verification` 칸이 있는 지시서 전부. 한 브랜치에 여럿이면 모두 낸다. path 는 등록의 키로 쓰는 실제 경로다.
// invalid 는 형식이 틀린 지시서의 오류 줄이고 invalidTexts 는 그 지시서들의 글이다. 어느 브랜치의 것일 수 있는지 볼 때 쓴다. unread 는 읽지 못한 폴더나 파일이다. unread 가 있으면 칸이 있는 지시서를 놓쳤을 수 있다
export function verificationSpecs(repo: string, runs: SpecRun[]): { specs: VerificationSpec[]; invalid: string[]; invalidTexts: string[]; unread: string[] } {
  const root = mainCheckout(repo)
  const dirs = new Set([...runs, ...defaultDirs(repo)].flatMap(({ specsDir }) => (specsDir ? [realPath(isAbsolute(specsDir) ? specsDir : join(root, specsDir))] : [])))
  const specs: VerificationSpec[] = []
  const invalid: string[] = []
  const texts = new Map<string, string>()
  const unread: string[] = []
  for (const dir of dirs) {
    const listed = readSpecFiles(dir)
    unread.push(...listed.unread)
    const wrong = listed.unreadable.filter((line) => !listed.unread.includes(line))
    invalid.push(...wrong)
    // 오류 줄은 `<경로>:<줄>: <이유>` 다. 그 사이 읽을 수 없게 된 지시서는 빈 글로 두어 어느 브랜치의 것인지 모른다고 본다
    for (const line of wrong) {
      const path = /^(.+?\.md):\d+: /.exec(line)?.[1]
      if (path && !texts.has(path)) texts.set(path, textOf(path))
    }
    for (const { path, text } of listed.files) {
      const need = verificationNeedOf(text)
      if (need) specs.push({ path: realPath(path), ...need })
    }
  }
  return { specs, invalid, invalidTexts: [...texts.values()], unread }
}
