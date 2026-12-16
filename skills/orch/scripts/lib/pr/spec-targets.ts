// 앞 Run 의 첫 지시서로 브랜치를 연결한다.
import { isAbsolute, join } from 'node:path'
import { loadConfig } from '../config.ts'
import { readSpecFiles } from './last-pr.ts'
import { mainCheckout } from '../git.ts'
import { registeredRuns } from '../coordinator/loop.ts'
import { pathOf } from '../paths.ts'
import { branchesOf } from '../spec/spec.ts'

type SpecRun = { run: string | null; specsDir: string | null }
type SpecTarget = { run: string; text: string }

export function specTargets(repo: string, runs?: SpecRun[]): { targets: Map<string, SpecTarget> } {
  const sources = runs ?? registeredRuns(repo).map((r) => ({ run: r.run, specsDir: r.specs_dir }))
  // 루프에 등록하지 않고 직접 리뷰를 판정할 때도 기본/설정 지시서를 본다.
  if (runs === undefined) {
    const configured = loadConfig(repo).finish?.specs_dir
    for (const dir of [pathOf('specs', repo), typeof configured === 'string' ? configured : null]) {
      if (dir) sources.push({ run: 'manual', specsDir: dir })
    }
  }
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
