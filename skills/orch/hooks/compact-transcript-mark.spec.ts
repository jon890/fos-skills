// 압축 직전 훅(hooks/compact-transcript-mark.ts)이 압축 전 대화 기록 위치를 남기는지 본다. 프로세스를 띄우지 않는다.
// 훅의 main 과 mark 를 이 프로세스에서 부르고, git 최상위는 withGitTop 이 답한다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { test } from "../tests/helpers/repo-path-test.ts"
import { tempDir } from "../../../modules/testkit/temp.ts"
import { withGitTop } from "../../../modules/work-board/path.ts"
import { real } from "../scripts/lib/fs.ts"
import { main, mark } from "./compact-transcript-mark.ts"

const KEYS = ["ORCH_DIR", "GIT_CEILING_DIRECTORIES", "ORCA_TERMINAL_HANDLE"] as const
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]))
let repo: string
let transcript: string

const inRepo = <T>(fn: () => T): T => withGitTop(() => repo, fn)
const markFile = (id: string) => join(repo, ".orch", "state", "compact", `${id}.json`)
const input = (extra: Record<string, unknown> = {}) => ({ hook_event_name: "PreCompact", session_id: "sess-1", transcript_path: transcript, trigger: "auto", cwd: repo, ...extra })

beforeEach(() => {
  repo = real(tempDir("compact-transcript-mark-"))
  process.env.GIT_CEILING_DIRECTORIES = dirname(repo)
  delete process.env.ORCH_DIR
  process.env.ORCA_TERMINAL_HANDLE = "term_coord"
  transcript = join(repo, "transcript.jsonl")
  writeFileSync(transcript, '{"a":1}\n{"b":2}\n')
})

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  rmSync(repo, { recursive: true, force: true })
})

test("압축 직전 입력이면 세션 id 의 기록에 대화 기록 경로, 그 순간의 크기, trigger 를 남기고 0 으로 끝난다", () => {
  const code = inRepo(() => main(() => JSON.stringify(input())))
  assert.equal(code, 0)
  const got = JSON.parse(readFileSync(markFile("sess-1"), "utf8"))
  assert.equal(got.transcript_path, transcript)
  assert.equal(got.size, readFileSync(transcript).length)
  assert.equal(got.trigger, "auto")
  assert.equal(got.session_id, "sess-1")
})

test("대화 기록 파일 크기를 읽지 못해도 위치는 남기고 크기는 null 이다", () => {
  inRepo(() => mark(input({ transcript_path: join(repo, "missing.jsonl") })))
  assert.equal(JSON.parse(readFileSync(markFile("sess-1"), "utf8")).size, null)
})

test("터미널 handle 이 없는 세션은 아무것도 쓰지 않는다", () => {
  delete process.env.ORCA_TERMINAL_HANDLE
  assert.equal(
    inRepo(() => main(() => JSON.stringify(input()))),
    0,
  )
  assert.equal(existsSync(markFile("sess-1")), false)
})

test("영문, 숫자, -, _ 밖의 글자가 든 세션 id 와 다른 훅 이벤트는 쓰지 않는다", () => {
  assert.equal(
    inRepo(() => mark(input({ session_id: "../../escape" }))),
    null,
  )
  assert.equal(
    inRepo(() => mark(input({ hook_event_name: "SessionStart" }))),
    null,
  )
  assert.equal(existsSync(join(repo, ".orch", "state", "compact")), false)
})

test("기록을 쓰지 못하거나 입력이 깨져도 0 으로 끝나 압축을 막지 않는다", () => {
  mkdirSync(join(repo, ".orch", "state"), { recursive: true })
  writeFileSync(join(repo, ".orch", "state", "compact"), "폴더 자리에 파일")
  assert.equal(
    inRepo(() => main(() => JSON.stringify(input()))),
    0,
  )
  assert.equal(
    inRepo(() => main(() => "{깨진 입력")),
    0,
  )
})
