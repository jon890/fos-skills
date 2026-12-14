#!/usr/bin/env node
// GitHub Actions 실행 여러 개의 전체 시간, 가장 긴 시작 대기, runner 사용 합, job 별 시간을 표로 낸다.
// CI 의 갈래(job)를 나누거나 합친 효과를 잴 때 쓴다. 내보내는 스킬의 스크립트라 Node 내장 모듈과 gh 만 쓴다.
//
// 사용: node ci-runs.ts [--repo OWNER/REPO] [--no-jobs] <run id...>
//   --repo     대상 저장소. 기본은 지금 폴더의 gh 기본 저장소
//   --no-jobs  job 별 표를 빼고 실행 요약 표만 낸다
//
// 값: gh api 의 runs/<id> 와 runs/<id>/jobs?filter=latest(마지막 재시도의 job)에서 계산한다.
//   gh run view --json jobs 에는 job 이 줄에 선 시각(created_at)이 없어 대기를 셀 수 없다.
//   전체: 실행 시작(run_started_at)부터 마지막 job 이 끝날 때까지
//   대기: job 이 줄에 선 때(created_at)부터 runner 가 잡아 시작할 때(started_at)까지. 실행마다 가장 긴 값을 낸다
//   runner 합: job 마다 started_at 부터 completed_at 까지를 더한 값. 건너뛴 job 과 끝나지 않은 job 은 0 이다
// 출력: 표준 출력에 Markdown 표. 종료 코드: 0 성공, 1 gh 호출 실패, 2 사용법 오류

import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export type Options = { repo: string | null; jobs: boolean; ids: string[] }
export type RunJson = { id: number; name: string; conclusion: string | null; run_started_at: string; run_attempt?: number }
export type JobJson = { name: string; conclusion: string | null; created_at: string; started_at: string | null; completed_at: string | null }
export type JobRow = { name: string; conclusion: string; wait: number; seconds: number }
export type RunSummary = { id: number; name: string; conclusion: string; attempt: number; total: number; maxWait: number; runner: number; jobs: JobRow[] }

const USAGE = '사용: node ci-runs.ts [--repo OWNER/REPO] [--no-jobs] <run id...>'

export function parseArgs(argv: string[]): Options | string {
  const opts: Options = { repo: null, jobs: true, ids: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--repo') {
      const value = argv[++i]
      if (!value || !/^[\w.-]+\/[\w.-]+$/.test(value)) return `--repo 는 OWNER/REPO 꼴이다: ${value ?? ''}`
      opts.repo = value
    } else if (arg === '--no-jobs') opts.jobs = false
    else if (/^\d+$/.test(arg)) opts.ids.push(arg)
    else return `모르는 인자: ${arg}`
  }
  if (opts.ids.length === 0) return 'run id 를 하나 이상 준다'
  return opts
}

function seconds(from: string | null, to: string | null): number {
  if (!from || !to) return 0
  return Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000))
}

export function summarize(run: RunJson, jobs: JobJson[]): RunSummary {
  const rows: JobRow[] = jobs.map((job) => ({
    name: job.name,
    conclusion: job.conclusion ?? '진행 중',
    wait: job.conclusion === 'skipped' ? 0 : seconds(job.created_at, job.started_at),
    seconds: job.conclusion === 'skipped' ? 0 : seconds(job.started_at, job.completed_at),
  }))
  const ends = jobs.map((job) => job.completed_at).filter((at): at is string => !!at)
  const last = ends.length ? ends.reduce((a, b) => (Date.parse(a) > Date.parse(b) ? a : b)) : null
  return {
    id: run.id,
    name: run.name,
    conclusion: run.conclusion ?? '진행 중',
    attempt: run.run_attempt ?? 1,
    total: seconds(run.run_started_at, last),
    maxWait: rows.reduce((max, row) => Math.max(max, row.wait), 0),
    runner: rows.reduce((sum, row) => sum + row.seconds, 0),
    jobs: rows,
  }
}

export function render(runs: RunSummary[], withJobs: boolean): string {
  const lines = ['| 실행 | workflow | 결과 | 전체 | 가장 긴 대기 | runner 합 | job 수 |', '| --- | --- | --- | ---: | ---: | ---: | ---: |']
  for (const r of runs) {
    const id = r.attempt > 1 ? `${r.id} (재시도 ${r.attempt})` : `${r.id}`
    lines.push(`| ${id} | ${r.name} | ${r.conclusion} | ${r.total}s | ${r.maxWait}s | ${r.runner}s | ${r.jobs.length} |`)
  }
  if (!withJobs) return lines.join('\n')
  for (const r of runs) {
    lines.push('', `${r.id} 의 job`, '', '| job | 결과 | 대기 | 실행 |', '| --- | --- | ---: | ---: |')
    for (const job of [...r.jobs].sort((a, b) => b.seconds - a.seconds)) lines.push(`| ${job.name} | ${job.conclusion} | ${job.wait}s | ${job.seconds}s |`)
  }
  return lines.join('\n')
}

// gh api 를 부르고 JSON 을 돌려준다. --paginate 의 jq 출력은 줄마다 JSON 하나다
function gh(args: string[]): string | null {
  const done = spawnSync('gh', ['api', ...args], { encoding: 'utf8', maxBuffer: 1 << 26 })
  if (done.status !== 0) {
    console.error(done.stderr.trim())
    return null
  }
  return done.stdout
}

function main(argv: string[]): number {
  const opts = parseArgs(argv)
  if (typeof opts === 'string') {
    console.error(`${opts}\n${USAGE}`)
    return 2
  }
  const base = `repos/${opts.repo ?? '{owner}/{repo}'}/actions/runs`
  const runs: RunSummary[] = []
  for (const id of opts.ids) {
    const run = gh([`${base}/${id}`])
    const jobs = gh(['--paginate', `${base}/${id}/jobs?filter=latest&per_page=100`, '--jq', '.jobs[]'])
    if (run === null || jobs === null) {
      console.error(`실행 ${id} 를 읽지 못했다`)
      return 1
    }
    const jobList = jobs
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as JobJson)
    runs.push(summarize(JSON.parse(run) as RunJson, jobList))
  }
  console.log(render(runs, opts.jobs))
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
