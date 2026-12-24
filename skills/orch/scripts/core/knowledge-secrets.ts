// 지식 후보에 적으려는 글에서 비밀값 꼴과 이메일 주소를 찾는다(knowledge-candidates 설계 「비밀값 꼴」).
// 적는 때 orch 가 막는 것은 이 꼴들뿐이다. 사람 이름, 출처 꼴 같은 그 밖의 규칙은 맥락 문서 저장소의 검사가 본다(스펙 DECISION5).
// 걸린 값은 돌려주지 않는다. 부르는 쪽이 꼴 이름만 알리게 해 값이 터미널 기록에 남지 않게 하려는 것이다(설계 DECISION7).

export type SecretPattern = { name: string; pattern: RegExp }

export const SECRET_PATTERNS: readonly SecretPattern[] = [
  { name: "email", pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/ },
  { name: "github-token", pattern: /\b(?:gh[oprsu]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})/ },
  { name: "slack-token", pattern: /\bxox[abpr]-[A-Za-z0-9-]{8,}/ },
  { name: "aws-access-key", pattern: /\bAKIA[A-Z0-9]{16}\b/ },
  { name: "private-key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "jwt", pattern: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/ },
  { name: "api-key", pattern: /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/ },
  // 낱말 뒤에 = 나 : 가 오고, 빈칸을 지나 빈칸 없는 값이 오는 꼴. 평범한 낱말 token 만으로는 걸리지 않는다
  { name: "password", pattern: /(?:password|passwd|secret|token|비밀번호|암호)\s*[=:：]\s*\S/i },
  // JSON 처럼 이름을 따옴표로 감싼 꼴. 문자열 안에 든 JSON 은 따옴표 앞에 역슬래시가 붙는다.
  // 빈 값, null 과 참거짓, undefined, None 은 비밀값이 아니라 뺀다. 여는 중괄호도 빼고 그 안의 이름을 본다
  { name: "password", pattern: /(?:password|passwd|secret|token|비밀번호|암호)\\*["']\s*:\s*(?!(\\*["'])\1|\{|(?:null|true|false|undefined|None)\b)\S/i },
]

// 처음 걸린 꼴의 이름. 없으면 null
export function findSecret(text: string): string | null {
  for (const { name, pattern } of SECRET_PATTERNS) {
    if (pattern.test(text)) return name
  }
  return null
}
