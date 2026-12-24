// Orca 터미널 안에서 `claude --cloud` 를 실행한다. 상주 루프(lib/cloud/start.ts)만 부르며 사람이 직접 부르지 않는다.
//
// 사용법: cloud-run.ts <작업 파일>
//
// 작업 파일에는 실행 폴더, 계정 폴더, claude 인자가 있다. 셸을 거치지 않으므로 본문의 백틱과 `$` 가 그대로 전달된다.
// 파일은 이름을 바꿔 가져간 뒤에 읽고 바로 지운다. 루프가 먼저 지웠으면 아무것도 실행하지 않는다.
// 끝나면 종료 코드 줄을 낸다. 루프는 그 줄로 claude 가 끝난 것을 안다.
import { spawnSync } from "node:child_process"
import { readFileSync, realpathSync, renameSync, rmSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { AUTH_ENV } from "../lib/accounts/claude-limits.ts"
import { EXIT_MARK, type CloudJob } from "../lib/cloud/start.ts"

type Launch = (args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => { status: number | null; error?: Error }
const claude: Launch = (args, options) => spawnSync("claude", args, { ...options, stdio: "inherit" })

export function main(argv: string[], launch: Launch = claude): number {
  const [file] = argv
  if (!file) {
    process.stderr.write("사용법: cloud-run.ts <작업 파일>\n")
    return 2
  }
  const taken = `${file}.taken`
  let job: CloudJob
  try {
    renameSync(file, taken)
  } catch {
    process.stderr.write("시작이 취소된 작업이다. 아무것도 실행하지 않았다\n")
    return 1
  }
  try {
    job = JSON.parse(readFileSync(taken, "utf8")) as CloudJob
  } finally {
    rmSync(taken, { force: true })
  }
  // 셸에 별도 인증이 있으면 정해 둔 계정이 아니라 그 인증으로 세션이 생긴다
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: job.configDir }
  for (const key of AUTH_ENV) delete env[key]
  const done = launch(job.args, { cwd: job.cwd, env })
  if (done.error) process.stdout.write(`Unable to create cloud session: claude 를 실행하지 못했다(${done.error.message.split("\n")[0]})\n`)
  const code = done.status ?? 1
  process.stdout.write(`${EXIT_MARK} ${code}\n`)
  return code
}

if (import.meta.main || (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2))
