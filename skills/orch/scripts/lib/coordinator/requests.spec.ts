// lib/coordinator/requests.ts 의 요청 기록이 다시 보낸 메인을 따라가는지 임시 저장소 둘과 가짜 orca 로 본다. 프로세스를 띄우지 않는다.
// 명령(orch request)의 계약은 request/request.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { newRecord, openRequest, readRequest, retryDelivery } from "./requests.ts"

let tmp: string, sender: string, receiver: string
let sends: string[][]

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "requests-")))
  sender = join(tmp, "sender")
  receiver = join(tmp, "receiver")
  sends = []
  for (const repo of [sender, receiver]) {
    mkdirSync(join(repo, ".git"), { recursive: true })
    mkdirSync(join(repo, ".orch"))
    writeFileSync(join(repo, ".orch/board.json"), '{"items":[]}')
  }
})
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

async function world(work: () => void): Promise<void> {
  const done = await inProcess(() => (work(), 0), {
    cwd: sender,
    env: { ORCA: "fake-orca", ORCH_DIR: undefined },
    runner: (argv, opts, refuse) => {
      if (argv[0] !== "fake-orca") return repoGit(refuse)(argv, opts)
      if (!argv.includes("send")) return refuse(argv, opts)
      sends.push(argv)
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { message: { id: "m" } } }), stderr: "", timedOut: false }
    },
  })
  assert.equal(done.code, 0, done.stderr)
}

const at = "2026-12-20T00:00:00.000Z"
const plain = () => newRecord({ repo: receiver, number: 1, title: "로그인 고침", body: "본문", from: { repo: sender, run: null, terminal: null }, toRun: "rOld", now: at })

test("전달 미확인이던 일반 요청을 새 메인에게 보냈으면 기록의 받은 메인도 그 Run 이다", () =>
  world(() => {
    openRequest(plain(), () => ({ ok: false, error: "시간 초과", unconfirmed: true }))
    assert.equal(retryDelivery(receiver, 1, "rNew").error, undefined)
    assert.equal(sends[0][sends[0].indexOf("--to") + 1], "run:rNew")
    assert.equal(readRequest(receiver, 1)?.to_run, "rNew", "옛 Run 이 남으면 답할 권한과 답 없음 알림이 끝난 메인을 가리킨다")
  }))
