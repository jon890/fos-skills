// 사용자 설정 폴더의 private-words.txt 의 형식. 사용자가 직접 쓰고 orch 는 읽기만 한다. 읽는 곳은 lib/private-words.ts 의 readListedWords 와, 낱말이 있는지만 보는 커밋 훅 githooks/dispatch.mjs 다.
// 공개 저장소에 들어가면 안 되는 낱말을 한 줄에 하나씩 적는다. 앞뒤 빈칸은 빼고, 빈 줄과 `#` 로 시작하는 줄은 건너뛴다. 대소문자를 가리지 않는 부분 문자열로 찾는다.
// 쓰는 검사는 공개 저장소의 worker 커밋 훅, `orch queue gate` 와 머지 큐, 루프의 보류 이유 가리기, `orch doctor`(없으면 PRIVATE-WORDS-MISSING)다.
// 머신 정책의 peers[].devices 도 같은 검사에 더한다. 목록이 없거나 비었고 장치 이름도 없으면 검사하지 않는다.
// 동작은 docs/features/merge/private-leak-guard/design.md 가 정한다. 테스트는 ORCH_PRIVATE_WORDS 로 경로를 바꾼다.

export const STORED = {
  path: "~/.config/orch/private-words.txt",
  summary: "공개 저장소에 들어가면 안 되는 낱말을 사용자가 한 줄에 하나씩 적는다.",
  cleanup: "사용자가 관리한다. orch 는 고치거나 지우지 않는다.",
}
