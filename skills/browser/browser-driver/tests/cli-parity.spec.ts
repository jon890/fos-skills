// 드라이버를 main 함수로 부른 결과가 CLI 로 부른 결과와 같은지 본다(DECISION16).
// 기대값은 자식 프로세스로 CLI 를 부르던 때 기록한 fixtures/cli-parity.json 이다. 종료 코드, stdout, stderr, 백엔드 호출(argv, stdin)을 함께 적었다.
// CLI 진입이 스스로 도는 판단(isMain)은 아래에서 함수로 본다.
import assert from "node:assert/strict"
import { symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, test } from "node:test"
import { Box, DRIVER_DIR, egoOut, golden, mask, type Result, tempDir, write, type FakeRule } from "./helpers.ts"
import { isMain } from "../driver/io.ts"
import { withRuntime, runtimeEnv } from "../driver/runtime.ts"

type Case = { name: string; driver: string; args: string[]; rules: FakeRule[]; code: number }
const cases: Case[] = [
  { name: "orca 성공과 JSON 출력", driver: "orca", args: ["js", "P", "1"], rules: [{ stdout: '{"ok":true,"result":{"result":1}}\n' }], code: 0 },
  { name: "orca 백엔드 실패", driver: "orca", args: ["url", "P"], rules: [{ stdout: '{"ok":false,"error":{"code":"E","message":"실패"}}\n' }], code: 1 },
  { name: "orca 사용법 오류", driver: "orca", args: ["nav", "P"], rules: [], code: 2 },
  { name: "cmux 성공과 stderr 분리", driver: "cmux", args: ["url", "4"], rules: [{ stdout: "url\n", stderr: "경고\n" }], code: 0 },
  { name: "cmux 종료 실패", driver: "cmux", args: ["url", "4"], rules: [{ code: 3, stderr: "Access denied\n" }], code: 1 },
  { name: "cmux 미지원 명령", driver: "cmux", args: ["worktree", "4"], rules: [], code: 2 },
  { name: "agent 성공과 종료 코드 무시", driver: "agent-browser", args: ["url", "S"], rules: [{ stdout: "url\n", code: 5 }], code: 0 },
  { name: "agent 줄머리 오류", driver: "agent-browser", args: ["url", "S"], rules: [{ stdout: "✗ 실패\n" }], code: 1 },
  { name: "agent 미지원 명령", driver: "agent-browser", args: ["spaces"], rules: [], code: 2 },
  { name: "ego 출력 분리", driver: "ego", args: ["open", "about:blank"], rules: [{ stdout: egoOut("9:p2\tDefault\tPersonal\tspace", "[ego-browser:notice] 새 알림") }], code: 0 },
  { name: "ego 누락 표식", driver: "ego", args: ["url", "9:p2"], rules: [{ stdout: "연결 실패\n" }], code: 1 },
  { name: "ego js timeout 옵션", driver: "ego", args: ["js", "9:p2", "const a=1; a+2", "--timeout", "40000"], rules: [{ stdout: egoOut("3") }], code: 0 },
  { name: "ego 포인터 옵션", driver: "ego", args: ["click", "9:p2", "12", "34", "--button", "right"], rules: [{ stdout: egoOut("") }], code: 0 },
  { name: "ego 잘못된 옵션", driver: "ego", args: ["js", "9:p2", "1", "--timeout", "bad"], rules: [], code: 2 },
  { name: "ego reset 옵션", driver: "ego", args: ["reset", "--space-id", "7"], rules: [{ stdout: egoOut('{"res":null}') }], code: 0 },
]
const record = (box: Box, r: Result, calls: unknown[] = []) =>
  JSON.stringify({ code: r.code, stdout: mask(r.stdout, box.root), stderr: mask(r.stderr, box.root), calls: JSON.parse(mask(JSON.stringify(calls), box.root)) })

for (const row of cases) {
  test(`CLI 와 같다: ${row.name}`, (t) => {
    const box = new Box(t)
    box.env.BROWSER_DRIVER = row.driver
    const fake = box.fake(row.driver === "ego" ? "ego-browser" : row.driver, row.rules)
    const direct = box.run(row.args)
    assert.equal(direct.code, row.code, direct.stderr)
    golden("cli-parity.json", row.name, record(box, direct, fake.calls()))
  })
}

test("CLI 와 같다: jsfile 은 파일을 읽어 timeout 과 함께 보낸다", (t) => {
  const box = new Box(t)
  box.env.BROWSER_DRIVER = "ego"
  const fake = box.fake("ego-browser", [{ stdout: egoOut("3") }])
  const source = join(box.root, "probe.js")
  writeFileSync(source, "const a = 1;\na + 2")
  const direct = box.run(["jsfile", "9:p2", source, "--timeout", "40000"])
  assert.equal(direct.code, 0)
  golden("cli-parity.json", "jsfile", record(box, direct, fake.calls()))
})

test("환경과 설정은 호출마다 격리되고 중첩·예외 뒤 복원된다", (t) => {
  const a = new Box(t)
  const b = new Box(t)
  a.setConfig({ driver: "orca" })
  b.setConfig({ driver: "cmux" })
  const original = process.env
  assert.equal(a.run(["driver"]).stdout, "orca\n")
  assert.equal(b.run(["driver"]).stdout, "cmux\n")
  assert.equal(a.run(["config-path"]).stdout, `${a.config}\n`)
  const outer = { env: { BROWSER_DRIVER: "outer" }, write() {} }
  withRuntime(outer, () => {
    assert.equal(a.run(["driver"]).stdout, "orca\n")
    assert.equal(runtimeEnv().BROWSER_DRIVER, "outer")
    assert.throws(() =>
      withRuntime({ ...outer, env: {} }, () => {
        throw new Error("boom")
      }),
    )
    assert.equal(runtimeEnv().BROWSER_DRIVER, "outer")
  })
  assert.equal(runtimeEnv(), original)
  assert.equal(process.env, original)
})

test("처리하지 못한 오류는 CLI 처럼 Traceback 머리와 1 로 끝난다", (t) => {
  const box = new Box(t)
  box.env.BROWSER_DRIVER = "orca"
  box.fake("orca")
  const direct = box.run(["ready", "P", "x"])
  golden("cli-parity.json", "unhandled", JSON.stringify({ code: direct.code, head: direct.stderr.split("\n").slice(0, 2).join("\n") }))
})

for (const args of [["help"], ["driver"], ["nav", "P"]]) {
  test(`CLI 와 같다: 설정 후보 경고를 ${args.join(" ")} 의 출력보다 먼저 낸다`, (t) => {
    const box = new Box(t)
    box.env.BROWSER_CONFIG = undefined
    box.env.BROWSER_DRIVER = "orca"
    box.fake("orca")
    for (const name of ["a-x", "b-y"]) write(join(box.claude, "plugins", "data", name, "browser.config.json"), "{}")
    const direct = box.run(args)
    assert.match(direct.stderr, /^경고: 설치 캐시 밖에서 플러그인 데이터 설정 후보가 여러 개여서 설정 없이 돈다\n/)
    golden("cli-parity.json", `warn ${args.join(" ")}`, record(box, direct))
  })
}

describe("CLI 진입 판단(isMain)", () => {
  const entry = join(DRIVER_DIR, "browser_driver.ts")
  const url = pathToFileURL(entry).href
  function withArgv1<R>(value: string | undefined, action: () => R): R {
    const before = process.argv[1]
    process.argv[1] = value as string
    try {
      return action()
    } finally {
      process.argv[1] = before
    }
  }

  test("import.meta.main 이 참이면 진입이다", () => {
    assert.equal(
      withArgv1(undefined, () => isMain(url, true)),
      true,
    )
  })

  test("argv[1] 이 진입 파일이거나 그 링크면 진입이다", (t) => {
    const link = join(tempDir(t), "browser-driver")
    symlinkSync(entry, link)
    assert.equal(
      withArgv1(entry, () => isMain(url, undefined)),
      true,
    )
    assert.equal(
      withArgv1(link, () => isMain(url, false)),
      true,
    )
  })

  test("다른 파일이거나 없는 경로거나 argv[1] 이 없으면 진입이 아니다", (t) => {
    const other = write(join(tempDir(t), "other.ts"), "")
    assert.equal(
      withArgv1(other, () => isMain(url, false)),
      false,
    )
    assert.equal(
      withArgv1(join(tempDir(t), "missing.ts"), () => isMain(url, false)),
      false,
    )
    assert.equal(
      withArgv1(undefined, () => isMain(url, false)),
      false,
    )
  })
})
