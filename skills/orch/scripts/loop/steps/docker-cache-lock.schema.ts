// 머신 폴더의 docker-cache.lock 의 형식. 쥐고 놓는 곳은 loop/docker-cache-job.ts 이고, 잠금 방법은 lib/owner-lock.ts 의 withOwnerLock 이다.
// 잠금은 폴더이고, 안의 owner 파일에 쥔 프로세스의 pid 와 시작 시각을 둔다. 여러 저장소의 루프가 작업을 함께 띄워도 이 잠금을 잡은 하나만 줄인다.
// holders 파일에는 작업과, 작업이 띄운 줄이는 명령의 그룹을 시계와 관계없는 시작 값과 함께 적는다(lib/holder.ts). 작업만 죽고 명령이 남은 동안에는 회수하지 않는다.
// 줄이기와 회수가 몇 분씩 걸려, 30초가 지나면 넘겨받는 withFileLock 은 쓰지 않는다. 적어 둔 프로세스가 모두 끝났으면 오래되지 않았어도 다음 작업이 회수한다.

export const STORED = {
  path: "~/.cache/orch/docker-cache.lock",
  summary: "Docker 빌드 캐시를 줄이는 작업을 컴퓨터에 하나로 두는 잠금이다.",
  cleanup: "작업이 끝나면 지운다. 작업과 작업이 띄운 줄이기 명령이 모두 죽었으면 다음에 온 작업이 회수한다.",
}
