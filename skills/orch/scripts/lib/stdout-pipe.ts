import { isMainThread } from 'node:worker_threads'

// --import를 물려받은 워커 스레드의 내부 출력에는 적용하지 않는다.
if (isMainThread) {
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') process.exit(0)
    throw error
  })
}
