// orch ci log 의 --job 이 실패로 보는 결론을 본다. PR 로 부르는 길과 다시 돌리기는 fb-ci-log.spec.ts 가 본다.
// 가짜 gh 와 git 메모리 가짜의 임시 저장소로 테스트 프로세스 안에서 main 을 부른다(tests/helpers/queue-world.ts).
import assert from "node:assert/strict"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { freshReference } from "../../tests/helpers/entry-start.ts"
import { callIn } from "../../tests/helpers/queue-world.ts"
import { FAILED_CONCLUSIONS } from "../core/checks.ts"
import { main } from "./ci-log.ts"

const JOB_URL = "https://github.com/o/r/actions/runs/1/job/22"

async function jobLog(conclusion: string) {
  const root = realpathSync(tempDir("ci-log-job-"))
  const repo = join(root, "repo")
  for (const dir of [repo, join(root, "tmp"), join(root, "orch")]) mkdirSync(dir)
  const memory = new MemoryGit()
  memory.run(["-C", repo, "init", "-q", "-b", "main"])
  memory.run(["-C", repo, "commit", "-q", "--allow-empty", "-m", "init"])
  freshReference(join(root, "orch"))
  writeFileSync(join(root, "orch", "config.json"), "{}")
  const job = { id: 22, name: "Tests", status: "completed", conclusion, html_url: JOB_URL, run_id: 1, run_attempt: 1 }
  const bins = {
    gh: `const fs=require('node:fs');const p=process.argv.at(-1);
if(p.endsWith('/actions/jobs/22/logs')){fs.writeSync(1,'not ok 1 - 이름');process.exit(0)}
if(p.endsWith('/actions/jobs/22')){fs.writeSync(1,${JSON.stringify(JSON.stringify(job))});process.exit(0)}
if(process.argv.includes('repo')){fs.writeSync(1,JSON.stringify({url:'https://github.com/o/r'}));process.exit(0)}
fs.writeSync(2,'모르는 호출 '+process.argv.join(' '));process.exit(1)`,
    git: (argv: string[], opts: { cwd?: string }) => memory.run(argv.slice(1), opts),
  }
  const env = { ...process.env, GH: "gh", GH_REPO: "", ORCH_GH_CACHE: "0", ORCH_DIR: join(root, "orch"), ORCH_MACHINE_DIR: join(root, "machine"), TMPDIR: join(root, "tmp"), ORCH_OUTPUT: "" }
  return callIn(() => main(["--job", "22"]), env, bins, { cwd: repo })
}

test("--job 은 PR 로 볼 때와 같은 결론을 실패로 보고 로그를 낸다", async () => {
  for (const conclusion of FAILED_CONCLUSIONS) {
    const done = await jobLog(conclusion.toLowerCase())
    assert.equal(done.code, 0, `${conclusion} ${done.stdout}${done.stderr}`)
    assert.ok(done.stdout.startsWith(`JOB Tests ${conclusion} ${JOB_URL}\n  not ok 1 - 이름\n`), done.stdout)
  }
})

test("--job 이 가리킨 job 이 성공이면 실패가 없다고 3 으로 끝난다", async () => {
  const done = await jobLog("success")
  assert.equal(done.code, 3, done.stderr)
  assert.match(done.stdout, /^NO-FAILED job 22 진행 중 0/)
})
