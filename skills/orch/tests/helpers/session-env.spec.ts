// session-env.ts 가 실행한 셸의 변수만 지우고, 먼저 불러온 고정 입력이 넣은 값은 남기는지 본다. 프로세스를 띄우지 않는다.
// 아래 두 import 의 순서가 검사 대상이다. 고정 입력을 in-process.ts 보다 먼저 불러온다

import { FAKE_GIT } from "../fixtures/queue-fake-git.ts"
import { inProcess } from "./in-process.ts"

import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { testEnv } from "../../../../scripts/run-tests.ts"
import { clearSessionEnv } from "./session-env.ts"

test("고정 입력을 먼저 불러와도 그 값이 남고, 도우미로 부른 코드에도 보인다", async () => {
  assert.ok(FAKE_GIT)
  const seen: (string | undefined)[] = []
  await inProcess(() => {
    seen.push(process.env.ORCH_GH_CACHE, process.env.ORCH_PRIVATE_WORDS)
    return 0
  })
  assert.deepEqual(seen, ["0", "/dev/null"])
})

test("in-process.ts 와 불러올 때 ORCA_, ORCH_ 값을 넣는 파일은 session-env.ts 를 맨 먼저 불러온다", () => {
  const root = join(import.meta.dirname, "..")
  const files = ["fixtures", "helpers"].flatMap((dir) =>
    readdirSync(join(root, dir))
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".spec.ts"))
      .map((name) => `${dir}/${name}`),
  )
  const setters = files.filter((file) => /^process\.env\.(?:ORCA|ORCH)\w*\s*(?:\?\?|\|\|)?=/m.test(readFileSync(join(root, file), "utf8")))
  assert.deepEqual(setters, ["fixtures/fake-bin.ts", "fixtures/queue-fake-git.ts"])
  for (const file of ["helpers/in-process.ts", ...setters]) {
    const first = /^(?:import|export)\b.*?["']([^"'\n]+)["']/m.exec(readFileSync(join(root, file), "utf8"))
    assert.match(first?.[1] ?? "", /\/session-env\.ts$/, file)
  }
})

test("불러오면 실행한 셸의 세션 변수가 지워진다", async () => {
  const saved = { ...process.env }
  try {
    process.env.ORCA_TERMINAL_HANDLE = "term_shell"
    process.env.ORCH_DIR = "/shell/orch"
    // 이미 불러온 모듈이라 다른 주소로 새로 불러온다
    await import(`${new URL("./session-env.ts", import.meta.url).href}?again`)
    assert.equal(process.env.ORCA_TERMINAL_HANDLE, undefined)
    assert.equal(process.env.ORCH_DIR, undefined)
  } finally {
    Object.assign(process.env, saved)
  }
})

test("지우는 변수는 테스트 실행기와 같다", () => {
  const shell = {
    PATH: "/bin",
    ORCA: "/bin/orca",
    ORCA_PANE_KEY: "p",
    ORCH_OUTPUT: "short",
    ORCH_DASHBOARD_REPOS: "/repo",
    HEAVY_LOCAL: "1",
    CLAUDE_CONFIG_DIR: "/c",
    CODEX_HOME: "/x",
    GROK_HOME: "/g",
    ORCAX: "x",
    MY_ORCH_DIR: "y",
  }
  const env: NodeJS.ProcessEnv = { ...shell }
  clearSessionEnv(env)
  assert.deepEqual(env, testEnv(shell))
})
