// 팀 내보내기 목록(scripts/team-export/export-to-team.ts 의 SHARED_SKILLS)을 그 파일의 글에서 읽는다.
// githooks/post-commit.ts 는 커밋한 체크아웃의 export-to-team.ts 를 import 하지 않고 글로 읽는다. 그 파일이 낡거나 깨져도
// 훅이 목록을 읽다 죽지 않는다. scripts/team-export/exported-imports.spec.ts 도 임시 폴더의 글로 같은 일을 한다.
// 배열 리터럴의 작은따옴표와 큰따옴표를 모두 읽는다. // 주석에 적은 이름과 ] 는 목록으로 보지 않는다.

export function sharedSkills(text: string): string[] | null {
  const match = /^export const SHARED_SKILLS = \[([^\]]*)\]/m.exec(text.replace(/\/\/.*$/gm, ""))
  return match ? [...match[1].matchAll(/(["'])([^"']*)\1/g)].map((m) => m[2]) : null
}
