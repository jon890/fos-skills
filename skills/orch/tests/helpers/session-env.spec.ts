// session-env.ts 가 실행한 셸의 변수만 지우고 홈을 임시 폴더로 바꾸며, 먼저 불러온 고정 입력이 넣은 값은 남기는지 본다. 프로세스를 띄우지 않는다.
// 아래 두 import 의 순서가 검사 대상이다. 고정 입력을 in-process.ts 보다 먼저 불러온다

import { FAKE_GIT } from "../fixtures/queue-fake-git.ts"
import { inProcess } from "./in-process.ts"

import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { SESSION_ENV, testEnv } from "../../../../scripts/run-tests.ts"
import { clearSessionEnv } from "./session-env.ts"

// 불러올 때 session-env.ts 가 지우거나 바꾸는 변수를 넣는 소스인지 본다. 함수 안에서 넣는 줄은 들여 써서 빠진다.
// 지우는 변수의 목록은 실행기의 SESSION_ENV 를 그대로 쓴다. 홈은 지우지 않고 바꾸므로 따로 본다
function setsOnLoad(source: string): boolean {
  return [...source.matchAll(/^process\.env\.(\w+)\s*(?:\?\?|\|\|)?=(?!=)/gm)].some(([, name]) => SESSION_ENV.test(name) || name === "HOME" || name === "USERPROFILE")
}

test("고정 입력을 먼저 불러와도 그 값이 남고, 도우미로 부른 코드에도 보인다", async () => {
  assert.ok(FAKE_GIT)
  const seen: (string | undefined)[] = []
  await inProcess(() => {
    seen.push(process.env.ORCH_GH_CACHE, process.env.ORCH_PRIVATE_WORDS)
    return 0
  })
  assert.deepEqual(seen, ["0", "/dev/null"])
})

test("지우거나 바꾸는 변수를 넣는 줄을 모두 알아본다", () => {
  for (const name of ["ORCA", "ORCH_GH_CACHE", "HEAVY_LOCAL", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME", "HOME"]) {
    assert.equal(setsOnLoad(`const a = 1\nprocess.env.${name} = "x"\n`), true, name)
    assert.equal(setsOnLoad(`process.env.${name} ??= "x"\n`), true, name)
    assert.equal(setsOnLoad(`function f() {\n  process.env.${name} = "x"\n}\n`), false, name)
  }
  assert.equal(setsOnLoad('process.env.MY_ORCH_DIR = "x"\n'), false)
})

test("in-process.ts 와 불러올 때 ORCA_, ORCH_, 에이전트 설정 폴더, 홈 값을 넣는 파일은 session-env.ts 를 맨 먼저 불러온다", () => {
  const root = join(import.meta.dirname, "..")
  const files = ["fixtures", "helpers"].flatMap((dir) =>
    readdirSync(join(root, dir))
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".spec.ts"))
      .map((name) => `${dir}/${name}`),
  )
  const setters = files.filter((file) => setsOnLoad(readFileSync(join(root, file), "utf8")))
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

test("불러오면 실행한 셸의 홈 대신 임시 홈을 쓴다", async () => {
  const saved = { ...process.env }
  try {
    process.env.HOME = "/shell/home"
    process.env.USERPROFILE = "/shell/home"
    await import(`${new URL("./session-env.ts", import.meta.url).href}?home`)
    assert.ok(homedir().startsWith(join(tmpdir(), "orch-test-home-")), homedir())
    assert.equal(process.env.USERPROFILE, homedir())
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
