#!/usr/bin/env node
// 테스트가 orch 스크립트를 자식 프로세스로 띄울 때 앞에 두는 진입점이다. 스크립트가 부르는 가짜 orca 를 새 프로세스 없이 평가한다.
//   node fake-inproc-launch.ts <스크립트> [인자...]
//   FAKE_INPROC_BINS: 같은 프로세스에서 평가할 가짜 실행 파일 경로들(경로 구분자로 잇는다). 비면 그대로 띄운다
// 스크립트 자체는 자식 프로세스로 그대로 돈다(인자 해석, 종료 코드, stdout 은 진짜다). lib/proc.ts 의 run, runAsync 가 그 파일을 부를 때만
// modules/testkit/inproc-bin.ts 로 평가하고, 나머지 명령은 실제로 띄운다. 가짜를 실제로 띄우는 경계는 파일마다 남긴 테스트가 본다.
// 스크립트가 다른 .ts 스크립트를 이 node 로 띄우면(relaunch-worker 가 launch-worker 를 띄우는 자리) 그 앞에도 이 진입점을 넣는다.
// 손자 프로세스의 가짜 orca 호출도 같은 프로세스에서 평가하려는 것이다.
// import.meta.main 만으로 진입을 정하는 스크립트는 import 하면 돌지 않아 그대로 띄운다(argv[1] 도 함께 보는 스크립트는 넣는다).

import { readFileSync } from 'node:fs'
import { delimiter } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { inprocRunner } from '../../../../modules/testkit/inproc-bin.ts'
import { runAsync, runProcess, withRun, withRunAsync } from '../../scripts/lib/proc.ts'
import type { AsyncRunner, Runner } from '../../scripts/lib/proc.ts'

const script = process.argv[2]
if (!script) {
  process.stderr.write('사용법: fake-inproc-launch.ts <스크립트> [인자...]\n')
  process.exit(2)
}
// 스크립트가 보는 argv 를 직접 띄웠을 때와 같게 맞춘다. argv[1] 로 진입 여부를 보는 스크립트도 있다
process.argv.splice(1, 1)
const bins = (process.env.FAKE_INPROC_BINS ?? '').split(delimiter).filter(Boolean)
const SELF = fileURLToPath(import.meta.url)

const importable = new Map<string, boolean>()

// import 해도 스스로 도는 스크립트면 true 다
function runsWhenImported(file: string): boolean {
  let known = importable.get(file)
  if (known === undefined) {
    let source = ''
    try { source = readFileSync(file, 'utf8') } catch { /* 읽지 못하면 그대로 띄운다 */ }
    known = source !== '' && (!source.includes('import.meta.main') || source.includes('process.argv[1]'))
    importable.set(file, known)
  }
  return known
}

// [이 node, 옵션..., <스크립트>.ts, 인자...] 면 스크립트 앞에 이 진입점을 넣는다
function throughSelf(argv: string[]): string[] {
  if (argv[0] !== process.execPath) return argv
  const at = argv.findIndex((arg, i) => i > 0 && !arg.startsWith('-'))
  if (at < 0 || !argv[at].endsWith('.ts') || argv[at] === SELF || !runsWhenImported(argv[at])) return argv
  return [...argv.slice(0, at), SELF, ...argv.slice(at)]
}

const run = inprocRunner(bins, (argv, opts) => runProcess(throughSelf(argv), opts)) as Runner
const evalOrRun = inprocRunner(bins, (argv, opts) => runAsync(throughSelf(argv), opts))
const runAsyncInproc: AsyncRunner = async (argv, opts) => evalOrRun(argv, opts)
await withRun(run, () => withRunAsync(runAsyncInproc, () => import(pathToFileURL(script).href)))
