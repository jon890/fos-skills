// store/gh/generation 의 형식. 글 하나로, 저장소의 gh 캐시를 모두 무효로 할 때마다 새로 적는 UUID 다. 읽고 쓰는 곳은 lib/github/gh-budget.ts 다.
//
// 캐시 파일(gh-cache.schema.ts)은 조회를 시작할 때의 이 글을 함께 적어 두고, 읽을 때 다르면 응답으로 돌려주지 않는다. 그래서 쓰기가 도는 사이에 읽은 옛 응답이 살아나지 않는다.
// 범위를 모르는 쓰기의 앞뒤와, 범위 표시(gh-cache-scope.schema.ts)를 바꾸지 못했을 때 새로 적는다. 파일이 없으면 빈 글로 본다.
// 새로 적지 못하면(디스크가 가득 찬 때 등) 이 글 대신 캐시 폴더의 응답을 지운다. 조건부 요청의 기록은 남긴다

export const STORED = {
  path: "store/gh/generation",
  summary: "저장소의 gh 응답 캐시를 모두 무효로 할 때 바뀌는 UUID 를 적어, 그 전에 받은 응답을 돌려주지 않게 한다.",
  cleanup: "명령이 지우지 않는다. 범위를 모르는 쓰기가 새 글로 바꾼다.",
}
