import assert from "node:assert/strict"
import { mkdirSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { Box, write } from "./helpers.ts"

test("ego 는 파일을 입력과 브라우저 드롭 이벤트에 전달한다", (t) => {
  const box = new Box(t)
  const first = "첫 파일.txt"
  const second = "two', files.txt"
  const files = [write(join(box.root, first)), write(join(box.root, second))]
  const prelude = `
    const assert = (await import('node:assert/strict')).default;
    const files = ${JSON.stringify(files)};
    const calls = [];
    const taskSpace = async (id) => {
      assert.equal(id, 12);
      return { page(label) {
        assert.equal(label, 'p3');
        return {
          async setInputFiles(selector, paths) {
            calls.push('upload');
            assert.equal(selector, "#pick");
            assert.deepEqual(paths, files);
          },
          async cdp(method, params) {
            calls.push(params.type);
            assert.equal(method, 'Input.dispatchDragEvent');
            assert.deepEqual(params, { type: params.type, x: 14.5, y: 81, data: { items: [], files, dragOperationsMask: 1 } });
          },
        };
      } };
    };
    process.on('exit', () => assert.deepEqual(calls, process.env.EXPECTED.split(',')));
  `
  box.fake("ego-browser", [{ prelude }])

  for (const [args, expected] of [
    [["upload", "12:p3", "#pick", first, second], "upload"],
    [["drop-file", "12:p3", "14.5", "81", first, second], "dragEnter,dragOver,drop"],
  ] as const) {
    const done = box.run([...args], { EXPECTED: expected }, { cwd: box.root })
    assert.deepEqual(done, { code: 0, stdout: "", stderr: "" })
  }
})

test("orca 는 CSS 선택자와 특수 문자가 든 경로를 같은 탭에 넘긴다", (t) => {
  const box = new Box(t)
  const file = write(join(box.root, `both'"\\, 파일.txt`))
  const backend = box.fake("orca", [{ stdout: '{"ok":true,"result":{"uploaded":1}}' }])
  const done = box.run(["upload", "page-1", 'input[type="file"]', file])

  assert.deepEqual(done, { code: 0, stdout: "", stderr: "" })
  assert.deepEqual(
    backend.calls().map((call) => call.argv),
    [["exec", "--command", `upload 'input[type="file"]' '${box.root}/both'"'"'"\\, 파일.txt'`, "--page", "page-1", "--json"]],
  )
})

test("agent-browser 는 요청한 세션에 파일을 넘기고 백엔드 실패는 1을 반환한다", (t) => {
  const box = new Box(t)
  const file = write(join(box.root, "upload.txt"))
  const backend = box.fake("agent-browser", [{ stdout: "✓ Done" }])
  const args = ["upload", "session-a", "#pick", file]
  const done = box.run(args, { AGENT_BROWSER_SESSION: "session-b" })

  const deprecation = "경고: agent-browser 백엔드는 더 이상 관리하지 않음. ego lite(https://lite.ego.app/)로 옮기길 권한다.\n"
  assert.deepEqual(done, { code: 0, stdout: "", stderr: deprecation })
  assert.deepEqual(
    backend.calls().map((call) => call.argv),
    [["--session", "session-a", "upload", "--", "#pick", file]],
  )

  backend.setRules([{ code: 1, stderr: "invalid file input" }])
  assert.deepEqual(box.run(args), { code: 1, stdout: "", stderr: `${deprecation}invalid file input\n` })
})

test("상위 폴더의 링크 뒤에 .. 가 있어도 실제 파일을 가리킨다", (t) => {
  const box = new Box(t)
  const file = write(join(box.root, "actual", "upload.txt"))
  write(join(box.root, "upload.txt"))
  const nested = join(box.root, "actual", "nested")
  mkdirSync(nested)
  symlinkSync(nested, join(box.root, "link"), "dir")
  const backend = box.fake("agent-browser")

  const done = box.run(["upload", "session-a", "#pick", "link/../upload.txt"], {}, { cwd: box.root })
  assert.equal(done.code, 0, done.stderr)
  assert.equal(backend.calls()[0].argv.at(-1), file)
})

test("cmux 는 선택자와 파일 목록을 지정한 화면에 전달한다", (t) => {
  const box = new Box(t)
  const files = [write(join(box.root, "first.txt")), write(join(box.root, "파일, 2.txt"))]
  const backend = box.fake("cmux", [{ stdout: "OK\n" }])
  const args = ["upload", "surface:2", "#pick", ...files]

  assert.deepEqual(box.run(args), { code: 0, stdout: "", stderr: "" })
  assert.deepEqual(
    backend.calls().map((call) => call.argv),
    [["browser", "surface:2", "set-input-files", "--selector", "#pick", "--file", files[0], "--file", files[1]]],
  )

  const uploadHelp = () =>
    box
      .run(["help"])
      .stdout.split("\n")
      .find((line) => line.startsWith("  upload ")) ?? ""
  backend.setRules([{ args: ["browser", "--help"], stdout: "  set-input-files --selector <css>\n" }])
  const supportedHelp = uploadHelp()
  assert.match(supportedHelp, /CSS 선택자/)
  assert.doesNotMatch(supportedHelp, /이 백엔드는 못 씀/)

  backend.setRules([
    { args: ["browser", "--help"], stdout: "  open [url]\n" },
    { code: 1, stderr: "Error: Unsupported browser subcommand: set-input-files\n" },
  ])
  const unsupported = box.run(args)
  assert.equal(unsupported.code, 2)
  assert.match(unsupported.stderr, /cmux.*upload.*지원하지 않는다/)
  assert.match(uploadHelp(), /이 백엔드는 못 씀/)

  backend.setRules([{ code: 1, stderr: "file input not found\n" }])
  assert.deepEqual(box.run(args), { code: 1, stdout: "", stderr: "file input not found\n" })
})

test("잘못된 인자는 파일을 보내기 전에 거절한다", (t) => {
  const box = new Box(t)
  const file = write(join(box.root, "upload.txt"))
  const backend = box.fake("ego-browser")
  for (const args of [
    ["upload", "1:p1", "#pick"],
    ["upload", "1:p1", " ", file],
    ["upload", "1:p1", "#pick", file, join(box.root, "missing.txt")],
    ["upload", "1:p1", "#pick", box.root],
    ["upload", "1:p1", "#pick", ""],
    ["drop-file", "1:p1", "NaN", "12", file],
    ["drop-file", "1:p1", "10", "Infinity", file],
    ["drop-file", "1:p1", "-1", "12", file],
  ]) {
    const done = box.run(args)
    assert.equal(done.code, 2, args.join(" "))
    assert.equal(done.stdout, "")
    assert.ok(done.stderr)
  }
  assert.deepEqual(backend.calls(), [])
})

test("지원하지 않는 조합을 도움말에 표시하고 종료 코드 2로 거절한다", (t) => {
  for (const [name, unsupported] of [
    ["orca", ["drop-file"]],
    ["agent-browser", ["drop-file"]],
    ["cmux", ["drop-file"]],
  ] as const) {
    const box = new Box(t)
    const backend = box.fake(name)
    const lines = box.run(["help"]).stdout.split("\n")
    const helpCalls = backend.calls()

    for (const command of unsupported) {
      const args = command === "upload" ? ["#pick"] : ["20", "40"]
      const done = box.run([command, "handle", ...args, "upload.txt"])
      assert.equal(done.code, 2)
      assert.ok(done.stderr.includes(name) && done.stderr.includes(command), done.stderr)
      assert.match(lines.find((line) => line.startsWith(`  ${command} `)) ?? "", /이 백엔드는 못 씀/)
    }
    assert.deepEqual(backend.calls(), helpCalls)
  }
})
