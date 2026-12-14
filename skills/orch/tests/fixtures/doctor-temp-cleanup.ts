// orch-doctor 테스트의 임시 폴더를 지운다. ENOTEMPTY 면 남은 파일과 그 폴더를 연 프로세스(lsof)를 stderr 에 적고 다시 지운다.
// lsof 는 lib/proc.ts 의 run 으로 부른다. 테스트는 withRun 으로 가짜를 넣는다.
import { readdirSync, rmSync } from 'node:fs'
import { run } from '../../scripts/lib/proc.ts'

function report(dir: string, stage: string): void {
  let remaining: string
  try {
    remaining = JSON.stringify(readdirSync(dir, { recursive: true }).sort())
  } catch (error) {
    remaining = `읽지 못했다 (${(error as NodeJS.ErrnoException).code ?? '오류'})`
  }
  const open = run(['lsof', '-nP', '+D', dir], { timeoutMs: 1_000 })
  const failed = open.timedOut ? '시간 초과' : open.code !== 0 ? open.stderr.trim() : ''
  const processes = open.stdout.trim() || (failed ? `조회하지 못했다 (${failed})` : '조회 결과 없음')
  process.stderr.write(`orch-doctor 테스트 정리 ${stage} (${dir})\n남은 파일: ${remaining}\n열린 파일을 가진 프로세스:\n${processes}\n`)
}

export function cleanupDoctorTemp(dir: string, remove = rmSync): void {
  const options = { recursive: true, force: true }
  try {
    remove(dir, options)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error
    report(dir, '재시도 전 ENOTEMPTY')
    try {
      // 이 호출의 첫 시도까지 합쳐 최대 세 번 다시 지운다.
      remove(dir, { ...options, maxRetries: 2 })
    } catch (retryError) {
      report(dir, '재시도 후 실패')
      throw retryError
    }
  }
}
