// 등록부 폴더가 통째로 사라져도 첫 발급과 구분할 수 있게 밖에 두는 빈 파일이다.
export const STORED = {
  path: "store/workers/temp-lifecycle-started",
  summary: "작업별 임시 폴더를 처음 발급할 때 등록부 유실을 알아볼 빈 표지를 만든다.",
  cleanup: "발급을 중단하거나 사용을 마쳐도 지우지 않는다.",
}
