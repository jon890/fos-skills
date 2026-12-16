// 충돌 알림 진입점을 GitHub 메모리 모델과 함께 부른다.
//   FAKE_PRS  열린 PR 목록(pr list 의 답) JSON 파일. 호출마다 읽는다
//   GH_FAILS  있으면 모든 GitHub 호출이 실패한다
// 로그인 계정은 me 다.
import * as fs from 'node:fs'
import { main } from '../../scripts/queue/notify-conflicts.ts'
import { withGitHub } from '../../scripts/lib/github/port.ts'
import type { PrFacts, PrListQuery } from '../../scripts/lib/github/types.ts'
import { MemoryGitHub } from './github-memory-model.ts'
import type { MemoryFailure } from './github-memory-model.ts'

class ConflictsGitHub extends MemoryGitHub {
  constructor() {
    super({ user: 'me' })
  }

  protected override failureOf(): MemoryFailure | undefined {
    return process.env.GH_FAILS ? { kind: 'exit', code: 1 } : undefined
  }

  protected override listRows(_query: PrListQuery): PrFacts[] {
    return JSON.parse(fs.readFileSync(process.env.FAKE_PRS!, 'utf8')) as PrFacts[]
  }
}

export function serve(argv: string[]): Promise<number> {
  return withGitHub(new ConflictsGitHub(), () => main(argv))
}
