// 이 폴더의 명령이 함께 쓰는 출력, 자식 프로세스 실행, 진입 판정. 본문은 kit 에 있다.
// 테스트 실행기(tests/inproc.ts)가 명령 옆의 io.ts 에서 useIo 를 찾아 출력과 자식 실행을 바꿔 끼운다.

export { spawnSync, useIo, write } from "./kit/io.ts"
export { isMain } from "./kit/is-main.ts"
