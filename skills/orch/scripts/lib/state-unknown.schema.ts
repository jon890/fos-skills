// store/unknown/ 의 형식. 상태를 옮길 때 폴더를 정하지 못한 파일을 옛 이름 그대로 두는 폴더다. 넣는 곳은 lib/state-move.ts 다.
// 드는 것은 셋이다:
//   옮길 때 orch 가 모르던 이름(lib/state-folders.ts 의 folderOf 가 null). 두 자리에 같은 이름이 있으면 뒤의 것에 `.2` 부터 붙인다
//   받을 Run 을 모르는 옛 알림(loop-events)처럼, 없앤 이름(RETIRED_NAMES) 가운데 넘기지 못했거나 휴지통으로 보내지 못한 것
//   옮기는 동안 옛 버전이 다시 만든 파일. `late-<epoch ms>/` 폴더에 묶는다

export const STORED = {
  path: "store/unknown/",
  summary: "상태를 옮길 때 orch 가 모르던 이름, 받을 Run 을 모르는 옛 알림, 그사이 옛 버전이 다시 만든 파일을 그대로 둔다.",
  cleanup: "명령이 지우지 않는다. 옛 알림만 나중에 받을 Run 을 알게 되면 `orch cleanup sweep` 이 보내고 휴지통으로 옮긴다.",
}
