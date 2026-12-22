#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// docker 래퍼의 진입점이다. 실행기 skills/orch/bin/docker-label(사본 ~/.local/bin/docker)가 라벨을 붙일 수 있는 명령일 때만 부른다.
// 사용: docker.ts <진짜 docker 경로> [docker 인자...]. 동작은 ../scripts/lib/launch/docker-wrapper.ts 머리 주석이 소유한다.
import { main } from "../scripts/lib/launch/docker-wrapper.ts"

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code
  },
  (e) => {
    process.stderr.write(`docker 래퍼: ${(e as Error)?.stack ?? String(e)}\n`)
    process.exitCode = 1
  },
)
