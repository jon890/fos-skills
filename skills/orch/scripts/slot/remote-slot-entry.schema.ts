// 머신 폴더 remote-slot/<호스트>/<pid>.json 의 형식. 모양과 읽기 함수, 쓰는 곳은 맥 공용 대기열의 등록과 같다(slot-entry.schema.ts). worktree, weight, lane, idle 은 없다.
// 폴더 이름은 별칭이 `ssh -G` 에서 가리키는 실제 호스트(소문자)다. 같은 호스트를 쓰는 저장소가 다른 별칭을 써도 함께 쓴다. 맥 상태를 보지 않는다.
// slots 는 등록한 저장소의 remote.slots 이고, 등록마다 다르면 가장 작은 값을 자리 수로 쓴다

export const STORED = {
  path: "~/.cache/orch/remote-slot/<호스트>/<pid>.json",
  summary: "원격 호스트로 보낼 검사가 그 호스트의 대기열에 선 등록이다.",
  cleanup: "검사가 자리를 반납하면 지운다. 끝난 pid 의 등록은 다음 검사가 회수한다.",
}
