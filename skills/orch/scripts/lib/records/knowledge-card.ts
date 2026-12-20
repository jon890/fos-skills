// 지식 묶음 승인 카드의 id 를 만들고 이 저장소의 카드인지 가린다. 만드는 곳과 찾는 곳이 모두 이 함수를 쓴다.
// 승인 파일이 저장소 자신의 루트에 있으면 knowledge-<묶음 키>, 다른 루트(finish.board)에 있으면 그 루트를 함께 쓰는 저장소끼리
// 겹치지 않게 knowledge-<저장소 구분 8자>-<묶음 키> 다. 묶음 키, 전송 ID, 미리보기 폴더, 진행 표시의 날짜 키는 바꾸지 않는다(받는 저장소와의 계약).
// 카드 id 에서 묶음 키를 꺼내는 일은 core/knowledge-bundle-key.ts 의 bundleKeyFromCard 가 두 꼴 모두 읽는다.
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { bundleKeyFromCard } from '../../core/knowledge-bundle-key.ts'
import { approvalsFile } from '../board/approvals.ts'
import { mainCheckout } from '../git.ts'
import { pathOf } from '../paths.ts'

// 승인 파일이 저장소 자신의 루트에 있으면 null, 다른 루트에 있으면 저장소 구분 8자
export function cardTag(repo: string): string | null {
  if (approvalsFile(repo) === join(pathOf('state', repo), 'approvals.json')) return null
  return createHash('sha256').update(mainCheckout(repo)).digest('hex').slice(0, 8)
}

export function bundleCardId(repo: string, key: string): string {
  const tag = cardTag(repo)
  return tag ? `knowledge-${tag}-${key}` : `knowledge-${key}`
}

// 이 저장소가 만드는 꼴의 카드 id 면 묶음 키, 아니면(다른 저장소의 카드, 옛 꼴, 모르는 꼴) null
export function ownCardKey(repo: string, id: string): string | null {
  const key = bundleKeyFromCard(id)
  return key !== null && bundleCardId(repo, key) === id ? key : null
}
