// post 승인 카드가 표지 없는 미리보기를 거절할 때 낼 안내 한 줄을 만든다(board/board-approval.ts).
// orch 가 도는 플러그인 설치본(또는 checkout)에서 표지를 넣는 content-preview 생성기를 찾아 그 절대 경로로 명령을 안내한다.
// 다른 플러그인 설치본의 content-preview 는 표지를 넣지 않을 수 있어, 스킬 이름만 안내하면 어느 생성기를 써야 하는지 알 수 없다.
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const BUNDLE = join(import.meta.dirname, '..', '..', '..', '..', '..')
// 이 저장소는 export-only-skills/ 아래에 두고, 내보낸 설치본은 skills/ 아래에 둘 수 있다
const SKILL_DIRS = [join('export-only-skills', 'content-preview'), join('skills', 'content-preview')]
const GITHUB = join('scripts', 'github-preview', 'generate.ts')
const DOORAY = join('scripts', 'dooray-preview', 'generate.ts')

export const POST_PREVIEW_FALLBACK =
  'post 미리보기는 content-preview 생성기가 만든 HTML 만 받는다. content-preview 스킬 5단계의 scripts/github-preview/generate.ts 나 scripts/dooray-preview/generate.ts 로 --out 에 만든 파일을 --preview 로 준다'

export interface PreviewGenerators {
  github: string
  dooray: string
}

// 두 생성기가 모두 있는 첫 content-preview 폴더를 고른다. 없으면 null 이다
export function findPreviewGenerators(bundle = BUNDLE): PreviewGenerators | null {
  for (const dir of SKILL_DIRS) {
    const github = join(bundle, dir, GITHUB)
    const dooray = join(bundle, dir, DOORAY)
    if (existsSync(github) && existsSync(dooray)) return { github, dooray }
  }
  return null
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

export function postPreviewHint(bundle = BUNDLE): string {
  const found = findPreviewGenerators(bundle)
  if (!found) return POST_PREVIEW_FALLBACK
  return (
    'post 미리보기는 head 에 content-preview 표지가 있는 HTML 만 받는다. 다른 플러그인 설치본의 content-preview 는 표지를 넣지 않을 수 있으니 orch 와 같은 설치본의 생성기로 만든다. ' +
    `GitHub 글: node ${quote(found.github)} --type pr --repo <owner/repo> --title <제목> --md-file <본문.md> --out <미리보기.html>, ` +
    `Dooray 글: node ${quote(found.dooray)} --mode comment --author <작성자> --title <제목> --md-file <본문.md> --out <미리보기.html> 로 만든 파일을 --preview 로 준다`
  )
}
