// 공통 지침 조각의 갱신 PR 단계(loop/steps/fragment-pr.ts)의 설정 확인과 알림을 본다. 판단과 쓰기는 lib/setup/fragment-pr.spec.ts 가 본다.
// git 은 가짜, GitHub 은 메모리 모델이다. 주 Run 이 없는 문맥이라 알림은 Orca 로 가지 않고 로그 줄로 나온다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { PublicGit } from "../../../tests/helpers/public-git.ts"
import { flushDigest } from "../../lib/coordinator/notice-digest.ts"
import { withGitHub } from "../../lib/github/port.ts"
import { withRun } from "../../lib/proc.ts"
import { context, type StepContext, type StepState } from "./context.ts"
import { syncFragmentPrs } from "./fragment-pr.ts"

const block = (body: string) => `<!-- orch-fragment: code-review begin -->\n${body}<!-- orch-fragment: code-review end -->\n`

function scene(t: TestContext, pipeline: Record<string, unknown>, agents: string) {
  const repo = join(tempDir("fragment-step-", t), "app")
  mkdirSync(join(repo, ".git"), { recursive: true })
  mkdirSync(join(repo, ".orch"))
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ pipeline }))
  const git = new PublicGit()
  const gh = new MemoryGitHub({ repo: { url: "https://github.com/me/app" } })
  git.remote.main = git.commit({ "AGENTS.md": git.doc(agents) })
  const lines: string[] = []
  t.mock.method(console, "log", (line: unknown) => lines.push(String(line)))
  const tick = (primary: string | null = null, previous: Record<string, string | null> = {}) =>
    withRun(git.runner, () =>
      withGitHub(gh, () => {
        const ctx = { ...context(repo, undefined, undefined), primary, previous } as unknown as StepContext
        return syncFragmentPrs(ctx, {} as StepState)
      }),
    )
  return { repo, git, gh, lines, tick }
}

test("설정을 켜지 않은 저장소에서는 사본이 낡아도 아무것도 하지 않는다", (t) => {
  for (const pipeline of [{}, { fragment_prs: false }]) {
    const { git, gh, lines, tick } = scene(t, pipeline, block(""))
    assert.deepEqual(tick(), {})
    assert.equal(git.calls.length, 0)
    assert.equal(gh.calls.length, 0)
    assert.deepEqual(lines, [])
  }
})

test("설정을 켠 저장소에서 PR 을 열면 주소를 담아 FRAGMENT-PR 로 알리고, 다음 틱에는 조용하다", (t) => {
  const { gh, lines, tick } = scene(t, { fragment_prs: true }, block(""))
  assert.deepEqual(tick().errors, { "fragment-pr": null })
  assert.ok(
    lines.some((line) => /^FRAGMENT-PR 공통 지침 조각\(code-review\)의 갱신 PR 을 열었다\. https:\/\/github\.com\/me\/app\/pull\/1$/.test(line)),
    lines.join("\n"),
  )
  assert.equal(Object.keys(gh.state.prs).length, 1)
  lines.length = 0
  tick()
  assert.deepEqual(lines, [])
})

test("갱신 PR 알림을 메인에 보내지 못했으면 PR 주소를 담은 오류로 다시 알린다", (t) => {
  // 가짜 실행기는 orca 를 거절하므로 바로 보내는 FRAGMENT-PR 이 실패한다. 오류는 모아 보내는 알림에 들어간다
  const { tick } = scene(t, { fragment_prs: true }, block(""))
  assert.match(String(tick("run_1").errors?.["fragment-pr@run_1"]), /^갱신 PR 알림을 보내지 못했다\(https:\/\/github\.com\/me\/app\/pull\/1\)/)
})

test("PR 을 열지 못한 이유는 fragment-pr 출처의 오류로 알린다", (t) => {
  const { gh, lines, tick } = scene(t, { fragment_prs: true }, block("우리가 고친 규칙\n"))
  tick()
  assert.ok(
    lines.some((line) => /WATCH-ERROR fragment-pr: AGENTS\.md 의 code-review 사본이 이 설치본이 아는 버전과 다르다/.test(line)),
    lines.join("\n"),
  )
  assert.equal(Object.keys(gh.state.prs).length, 0)
})

test("원격이 push 를 이어서 거절하면 처음 한 번 쌓고 연속 세 번째에 한 번 바로 보내며, 거절 이유가 바뀌면 다시 알린다", (t) => {
  const { git, repo, tick } = scene(t, { fragment_prs: true }, block(""))
  const runner = git.runner
  const sent: string[] = []
  let made = 0
  let rule = "Commits must have verified signatures."
  git.runner = (argv, opts) => {
    if (argv.includes("orchestration")) {
      sent.push(argv[argv.indexOf("--body") + 1])
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { message: { id: "msg_1" } } }), stderr: "", timedOut: false }
    }
    // 커밋을 만든 시각이 달라 틱마다 SHA 가 다르다
    if (argv.includes("commit-tree")) return runner([...argv.slice(0, -1), `${argv.at(-1)}\n시각 ${++made}`], opts)
    if (!argv.includes("push")) return runner(argv, opts)
    const commit = argv.at(-1)!.split(":")[0]
    const stderr = `remote: error: GH013: Repository rule violations found.        \nremote: - ${rule}        \n ! [remote rejected] ${commit} -> orch/fragment-sync (push declined due to repository rule violations)\n`
    return { code: 1, stdout: "", stderr, timedOut: false }
  }
  let previous: Record<string, string | null> = {}
  const next = () => {
    previous = tick("run_1", previous).errors ?? {}
    return sent.splice(0)
  }
  // 모아 보낼 알림으로 쌓인 것을 바로 꺼내 본다
  const queued = () => {
    withRun(git.runner, () => flushDigest(repo, "run_1", 0))
    return sent.splice(0).join("\n")
  }
  assert.deepEqual(next(), [])
  assert.match(queued(), /^1건\n.*WATCH-ERROR fragment-pr: 갱신 브랜치를 push 하지 못했다: .*verified signatures/)
  assert.deepEqual(next(), [])
  assert.equal(queued(), "", "커밋만 다른 같은 거절은 다시 쌓지 않는다")
  const third = next()
  assert.equal(third.length, 1, "연속 세 번째에 바로 보낸다")
  assert.match(third[0], /verified signatures/)
  assert.deepEqual(next(), [])
  assert.equal(queued(), "")
  rule = "Cannot create ref due to creations being restricted."
  assert.deepEqual(next(), [])
  assert.match(queued(), /creations being restricted/)
})

test("루프의 단계 목록은 GitHub 에 연결하지 못한 틱에 갱신 PR 을 다루지 않는다", () => {
  const loop = readFileSync(new URL("../orch-loop.ts", import.meta.url), "utf8")
  assert.match(loop, /if \(!ghTickOffline\(\)\) collect\(state, await step\("syncFragmentPrs"/)
})
