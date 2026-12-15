// 첫 리뷰 한 번으로 끝내는 PR 인지 본다(사용자 결정 2026-12-12). 해당하면 배지를 읽지 못한 줄 댓글도 P2 처럼 고친 뒤 재리뷰를 요청하지 않고
// 앞 영수증으로 인정한다(lib/review/review-bot.ts 의 minor 지적). P0·P1 은 보통 PR 과 같이 재리뷰를 받는다(사용자 결정 2026-12-15).
//   - docs       바뀐 파일이 모두 Markdown(.md)이다. GitHub 가 PR 에 붙인 파일 목록(최대 100개)으로 본다.
//                목록이 100개를 넘거나 비었으면 아니다
//   - loop-none  PR 브랜치의 지시서 프론트매터에 loop.none 이 있다. 지시서를 찾지 못하거나 읽지 못하면 아니다
// 어느 쪽도 확인하지 못하면 보통 PR 로 본다. 재리뷰를 한 번 더 받는 쪽이 안전하다
import { readSpecFrontmatter } from '../spec/spec-frontmatter.ts'
import { specTargets } from '../pr/spec-targets.ts'

export type FirstReviewOnly = 'docs' | 'loop-none'

// 바뀐 파일 경로 목록. total 은 GitHub 가 센 전체 파일 수다
export type PrFiles = { total: number; paths: string[] }

export function docsOnly(files: PrFiles | undefined): boolean {
  if (!files || files.total === 0 || files.paths.length !== files.total) return false
  return files.paths.every((one) => /\.md$/i.test(one))
}

// 프론트매터 loop.none 이 비어 있지 않은 지시서만 작은 고침이다. 옛 형식과 깨진 프론트매터는 아니다
export function isLoopNone(text: string): boolean {
  const read = readSpecFrontmatter(text)
  if (read.format !== 'frontmatter') return false
  const none = read.meta.loop.none
  return typeof none === 'string' && none.trim() !== ''
}

function loopNoneBranch(repo: string, branch: string | undefined): boolean {
  if (!branch) return false
  try {
    const target = specTargets(repo).targets.get(branch)
    return target !== undefined && isLoopNone(target.text)
  } catch {
    return false
  }
}

export function firstReviewOnly(repo: string, branch: string | undefined, files: PrFiles | undefined): FirstReviewOnly | undefined {
  if (docsOnly(files)) return 'docs'
  if (loopNoneBranch(repo, branch)) return 'loop-none'
  return undefined
}
