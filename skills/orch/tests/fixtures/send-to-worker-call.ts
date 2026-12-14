// send-to-worker 를 CLI 가 아니라 함수(sendToWorker)로 부르고 결과를 JSON 한 줄로 낸다. 두 길의 결과가 같은지 보는 테스트가 쓴다.
// 인자: [--cwd <폴더>] [--short] <send-to-worker 인자...>
import { writeSync } from 'node:fs'
import { sendToWorker } from '../../scripts/worker/send-to-worker.ts'

let args = process.argv.slice(2)
const cwd = args[0] === '--cwd' ? args[1] : undefined
if (cwd) args = args.slice(2)
const short = args[0] === '--short'
const done = await sendToWorker(short ? args.slice(1) : args, { timeoutMs: 60_000, short, cwd })
writeSync(1, JSON.stringify(done) + '\n')
