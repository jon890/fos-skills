// 관련 작업이 머지된 공개 지식 문서를 찾는다(orch knowledge search --topic, 스펙 REQ4, 설계 「검색과 송신 쪽 변경」).
// knowledge.public_remote 로 지정한 fos-skills 의 기본 브랜치 커밋을 고정해 docs/knowledge/public/ 만 읽는다(knowledge-public-read.ts).
// 열린 PR, 다른 브랜치, 작업 트리는 읽지 않는다. 무결과(NONE)와 조회 실패(FAIL)를 나눈다.
//
// 출력:
//     KNOWLEDGE-PUBLIC-HIT <경로> 확인 <날짜|날짜 모름> 커밋 <앞 12자> 주제 <주제>
//       근거 <근거 줄>                       문서의 근거 칸. 링크나 공개 화면에서 다시 확인하는 방법이다
//       읽기 git --git-dir <받은 저장소> show <커밋>:<경로>
//     KNOWLEDGE-PUBLIC-NONE <주제> 커밋 <앞 12자>    성공했지만 맞는 문서가 없다
//     KNOWLEDGE-PUBLIC-FAIL <이유>                 원격이나 커밋을 읽지 못했다(종료 코드 1)
//     KNOWLEDGE-NO-CONFIG <설정 명령>              public_remote 가 없다(종료 코드 0)

import { matchesTopic } from '../../core/knowledge-public.ts'
import { publicSettings } from './knowledge.ts'
import { publicCacheDir, readPublicDocs } from './knowledge-public-read.ts'

export type SearchResult = { code: 0 | 1; lines: string[] }

export function searchPublic(repo: string, topic: string, warn: (line: string) => void): SearchResult {
  const settings = publicSettings(repo, warn)
  if (!settings.remote) return { code: 0, lines: ['KNOWLEDGE-NO-CONFIG orch config set knowledge.public_remote <fos-skills 원격 주소>'] }
  const gitDir = publicCacheDir(repo)
  const read = readPublicDocs({ remote: settings.remote, gitDir, cwd: repo })
  if (!read.ok) return { code: 1, lines: [`KNOWLEDGE-PUBLIC-FAIL ${read.error}`] }
  const hits = read.files.filter((f) => matchesTopic(f, topic))
  const commit = read.commit.slice(0, 12)
  if (!hits.length) return { code: 0, lines: [`KNOWLEDGE-PUBLIC-NONE ${topic} 커밋 ${commit}`] }
  const lines: string[] = []
  for (const f of hits) {
    lines.push(`KNOWLEDGE-PUBLIC-HIT ${f.path} 확인 ${f.verified ?? '날짜 모름'} 커밋 ${commit} 주제 ${f.doc?.topic ?? f.key}`)
    for (const e of f.doc?.evidence ?? []) lines.push(`  근거 ${e}`)
    lines.push(`  읽기 git --git-dir ${gitDir} show ${read.commit}:${f.path}`)
  }
  return { code: 0, lines }
}
