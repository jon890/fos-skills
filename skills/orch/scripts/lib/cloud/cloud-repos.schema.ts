// 머신 폴더 cloud/repos/<소유자>__<저장소>/ 의 형식. 원격 저장소를 받은 git 작업 폴더이고, 이름은 GitHub 의 소유자와 저장소를 소문자로 바꿔 `__` 로 이은 것이다.
// 만들고 맞추는 곳은 start.ts 의 makeClone 과 refreshClone 이다. 시작할 때마다 원격의 기준 브랜치로 되돌리므로 사람이 고친 것은 남지 않는다

export const STORED = {
  path: "~/.cache/orch/cloud/repos/<소유자>__<저장소>/",
  summary: "클라우드 세션을 시작할 때만 쓰는 저장소 복사본이다.",
  cleanup: "지우지 않는다. 지우면 `orch worker cloud-setup` 을 다시 해야 그 저장소에서 클라우드 세션을 시작한다.",
}
