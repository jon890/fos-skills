// store/gh/cache/scope-<범위> 의 형식. 글 하나로, 그 범위를 바꾸는 쓰기가 있을 때마다 새로 적는 UUID 다. 읽고 쓰는 곳은 lib/github/gh-budget.ts 다.
//
// 캐시 파일(gh-cache.schema.ts)은 자기가 기대는 범위의 이 글을 함께 적어 두고, 읽을 때 다르면 응답으로 돌려주지 않는다. 좁은 쓰기가 없었으면 파일이 없고 빈 글로 본다.
// 범위는 `pr-<번호>`, `branches`, `any` 이고, 어느 조회와 쓰기가 어느 범위인지는 lib/github/gh-scope.ts 가 정한다

export const STORED = {
  path: "store/gh/cache/scope-<범위>",
  summary: "gh 응답 캐시의 범위마다 쓰기가 있을 때 바뀌는 UUID 를 적어, 쓰기 전에 받은 응답을 돌려주지 않게 한다.",
  cleanup: "범위를 모르는 쓰기가 캐시 폴더를 비울 때 함께 지운다.",
}
