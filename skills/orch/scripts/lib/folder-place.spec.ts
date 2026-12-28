// lib/folder-place.ts 의 판단 표를 줄마다 본다. 설계: docs/features/orch/foreman-folder/design.md 「폴더 판단」.
// 옮긴 상태는 여기서 임시 폴더에 직접 만든다. 추적 파일은 메모리 git 의 커밋으로 만든다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, relative } from "node:path"
import { beforeEach, test } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { configOf } from "../../hooks/lib/repo-config.ts"
import { boardPathIn } from "../../../../modules/work-board/path.ts"
import { fakePs } from "../../tests/helpers/fake-ps.ts"
import { relinkBoard } from "./board/board-relink.ts"
import { handlerFile } from "./coordinator/events.ts"
import { ConfigError, loadConfig, updateConfig, type Config } from "./config.ts"
import { moveFolder } from "./layout/folder-move.ts"
import { FOLDER_MARKER_TEXT, folderDoubt, folderState, makeFolder, visitOther, StateUnavailable, startFolder, trackedPath, usesWorkFolder, workFolder, worktreeFolder } from "./folder-place.ts"
import { ensure, orchDir, pathOf, trackedFile } from "./paths.ts"
import { withRun } from "./proc.ts"
import { commonFile } from "./spec/common-document.ts"
import { readState, writeState } from "./state-layout.ts"
import { FOLDER_LAST, FOLDER_MARK, FOLDER_RECORD } from "./work-folder.ts"

let git: MemoryGit
let repo = ""

beforeEach(() => {
  git = new MemoryGit()
  repo = join(tempDir("folder-place-"), "repo")
  delete process.env.ORCH_DIR
  mkdirSync(repo, { recursive: true })
  assert.equal(git.run(["init"], { cwd: repo }).code, 0)
})

const inGit = <T>(body: () => T): T => withRun((argv, opts) => git.run(argv.slice(1), opts), body)

function put(rel: string, text = "{}\n"): void {
  mkdirSync(dirname(join(repo, rel)), { recursive: true })
  writeFileSync(join(repo, rel), text)
}

function track(...files: string[]): void {
  inGit(() => {
    assert.equal(git.run(["add", ...files], { cwd: repo }).code, 0)
    assert.equal(git.run(["commit", "-m", "추적 파일"], { cwd: repo }).code, 0)
  })
}

const moved = () => put(`.foreman/${FOLDER_MARK}`)

// 살아 있는 프로세스가 옮기는 중인 폴더. 쥔 프로세스가 죽었으면 다음 명령이 이어서 끝내므로(lib/layout/folder-move.spec.ts) 이 프로세스가 쥔 것으로 둔다
function moving(side = ".orch"): void {
  put(`${side}/${FOLDER_RECORD}`)
  put(`${side}/store-gate/mover.lock/owner`, `${process.pid} ${Math.round(performance.timeOrigin)}-test`)
}

const marker = () => writeFileSync(join(repo, ".orch"), FOLDER_MARKER_TEXT)

// 저장소의 파일과 내용. 메모리 git 이 만드는 .git 과 사용 표시를 두는 빈 폴더는 뺀다
function files(dir = repo): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir, { withFileTypes: true, recursive: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => !relative(repo, path).startsWith(".git/"))
      .map((path) => [relative(repo, path), readFileSync(path, "utf8")])
      .sort(),
  )
}

type Row = { row: string; make(): void; name: ".orch" | ".foreman" | "blocked"; warns?: RegExp }

const ROWS: Row[] = [
  { row: ".orch 만 있다", make: () => put(".orch/board.json"), name: ".orch" },
  { row: "추적 파일 PR 만 받아 .foreman 에 추적 파일만 있다", make: () => (put(".orch/board.json"), put(".foreman/overlay.md"), track(".foreman/overlay.md")), name: ".orch" },
  { row: ".orch 폴더 옆의 .foreman 에 다른 도구의 파일이 있다", make: () => (put(".orch/board.json"), put(".foreman/notes.txt")), name: ".orch" },
  { row: "옮겼고 .orch 자리에 표지 파일이 있다", make: () => (moved(), marker()), name: ".foreman" },
  { row: "옮겼고 .orch 자리가 비었다", make: moved, name: ".foreman" },
  { row: "옮겼고 옛 브랜치를 꺼내 .orch 에 추적 파일만 있다", make: () => (put(".orch/overlay.md"), track(".orch/overlay.md"), moved()), name: ".foreman" },
  { row: "두 폴더가 모두 없다", make: () => {}, name: ".orch" },
  { row: ".orch 없이 .foreman 에 추적 파일만 있다", make: () => (put(".foreman/overlay.md"), track(".foreman/overlay.md")), name: ".orch" },
  { row: ".orch 없이 .foreman 이 다른 도구의 폴더다", make: () => put(".foreman/notes.txt"), name: ".orch", warns: /\.foreman 를 다른 도구가 쓰고 있어 .*\.orch 에 시작한다/ },
  { row: ".orch 없이 .foreman 이 다른 도구의 파일이다", make: () => writeFileSync(join(repo, ".foreman"), "다른 도구"), name: ".orch", warns: /다른 도구가 쓰고 있어/ },
  { row: "옮긴 뒤 옛 버전이 .orch 에 상태를 썼다", make: () => (moved(), put(".orch/state/loop.json")), name: "blocked" },
  { row: "옛 브랜치를 꺼내 생긴 .orch 에 옛 버전이 쓴 파일이 있다", make: () => (put(".orch/overlay.md"), track(".orch/overlay.md"), moved(), put(".orch/board.json")), name: "blocked" },
  { row: "이동 표시 없이 두 폴더에 모두 보드가 있다", make: () => (put(".orch/board.json"), put(".foreman/board.json")), name: "blocked" },
  { row: ".orch 없이 이동 표시를 잃은 .foreman 에 상태가 있다", make: () => put(".foreman/state/loop.json"), name: "blocked" },
  { row: ".orch 가 파일이고 .foreman 이 없다", make: marker, name: "blocked" },
]

function captureStderr<T>(body: () => T): { result: T; text: string } {
  const real = process.stderr.write
  let text = ""
  process.stderr.write = ((chunk: string) => ((text += chunk), true)) as typeof process.stderr.write
  try {
    return { result: body(), text }
  } finally {
    process.stderr.write = real
  }
}

for (const { row, make, name, warns } of ROWS) {
  test(`${row}: ${name === "blocked" ? "읽기와 쓰기를 막고 파일을 그대로 둔다" : `${name} 에서 읽고 거기에만 쓴다`}`, () => {
    make()
    inGit(() => {
      const before = files()
      const read = () => readState(repo, (state) => existsSync(state.at("loop.json")))
      const write = () => writeState(repo, (state) => writeFileSync(state.at("loop.json"), "새 기록"))
      if (name === "blocked") {
        for (const run of [read, write, () => boardPathIn(repo), () => pathOf("config", repo), () => orchDir(repo), () => ensure("queue", repo)]) {
          assert.throws(run, (error: Error) => {
            assert.ok(error instanceof StateUnavailable)
            for (const part of ["STATE-FOLDER", join(repo, ".orch"), join(repo, ".foreman"), "정할 수 없다"]) assert.ok(error.message.includes(part), part)
            return true
          })
        }
        assert.deepEqual(files(), before)
        assert.match(folderDoubt(repo) ?? "", /정할 수 없다/)
        return
      }
      read()
      const { text } = captureStderr(write)
      if (warns) assert.match(text, warns)
      else assert.equal(text, "")
      assert.equal(boardPathIn(repo), join(repo, name, "board.json"))
      assert.equal(orchDir(repo), join(repo, name))
      const added = Object.keys(files()).filter((path) => !(path in before) && path !== ".orch")
      assert.deepEqual(added, [`${name}/state/loop.json`])
      assert.equal(folderDoubt(repo), null)
      // 옮긴 저장소에는 옛 자리를 막는 표지 파일이 있다. 옛 브랜치의 폴더는 지우지 않는다
      if (name === ".foreman") assert.equal(statSync(join(repo, ".orch")).isFile(), !(".orch/overlay.md" in before))
      for (const [path, body] of Object.entries(before)) assert.equal(readFileSync(join(repo, path), "utf8"), body, path)
    })
  })
}

test("빈 폴더와 .DS_Store 만으로는 막지 않는다", () => {
  moved()
  mkdirSync(join(repo, ".orch/state"), { recursive: true })
  put(".orch/.DS_Store")
  assert.deepEqual(
    inGit(() => folderState(repo)),
    { kind: "use", name: ".foreman" },
  )
})

for (const side of [".orch", ".foreman"]) {
  test(`${side} 에 이동 진행 기록이 있으면 한도까지 기다린 뒤 STATE-MOVING 으로 끝나고, 자동 삭제가 지우지 않을 이유를 낸다`, () => {
    moving(side)
    inGit(() => {
      const before = files()
      assert.throws(() => workFolder(repo, 40), /^Error: STATE-MOVING .*folder-move\.json/)
      for (const open of [readState, writeState]) assert.throws(() => open(repo, () => {}, { waitMs: 40 }), /STATE-MOVING/)
      assert.match(folderDoubt(repo) ?? "", /이름을 바꾸는 중/)
      assert.deepEqual(files(), before)
    })
  })
}

test("기다리는 사이 이동이 끝나면 새 이름을 낸다", () => {
  moving()
  const record = join(repo, ".orch", FOLDER_RECORD)
  const real = Atomics.wait
  let waits = 0
  Atomics.wait = (() => {
    if (++waits === 3) {
      rmSync(record)
      rmSync(join(repo, ".orch"), { recursive: true })
      moved()
    }
    return "timed-out"
  }) as typeof Atomics.wait
  try {
    assert.equal(
      inGit(() => workFolder(repo)),
      ".foreman",
    )
  } finally {
    Atomics.wait = real
  }
  assert.equal(waits, 3)
})

test("멈춘 이동은 한 프로세스에서 한 번만 한도까지 기다리고, 풀린 뒤의 새 이동은 다시 기다린다", () => {
  const record = join(repo, ".orch", FOLDER_RECORD)
  const real = Atomics.wait
  let waits = 0
  Atomics.wait = (() => (waits++, "timed-out")) as typeof Atomics.wait
  const stuck = (run: () => unknown) => {
    const before = waits
    assert.throws(run, /STATE-MOVING/)
    return waits - before
  }
  try {
    inGit(() => {
      moving()
      assert.ok(stuck(() => workFolder(repo, 40)) > 0)
      assert.equal(
        stuck(() => workFolder(repo, 40)),
        0,
        "같은 이동을 다시 기다리지 않는다",
      )
      for (const open of [readState, writeState])
        assert.equal(
          stuck(() => open(repo, () => {}, { waitMs: 40 })),
          0,
          "상태 구간도 앞의 답을 쓴다",
        )
      rmSync(record)
      assert.equal(workFolder(repo), ".orch")
      moving()
      assert.ok(stuck(() => workFolder(repo, 40)) > 0, "새 이동은 기다린다")
      // 풀린 것을 보지 못한 사이 다음 이동이 시작됐다
      const later = new Date(Date.now() + 60_000)
      utimesSync(record, later, later)
      assert.ok(stuck(() => workFolder(repo, 40)) > 0, "진행 기록이 다르면 다른 이동이다")
    })
  } finally {
    Atomics.wait = real
  }
})

test("다른 저장소를 훑을 때 폴더를 정하지 못한 곳은 기다리지 않고 건너뛰며, 어느 저장소이고 왜인지 한 번만 알린다", () => {
  put(".orch/board.json")
  inGit(() => {
    assert.equal(
      visitOther(repo, () => "봤다"),
      "봤다",
    )
    moving()
    const started = Date.now()
    const { result, text } = captureStderr(() => [visitOther(repo, () => "봤다"), visitOther(repo, () => "봤다")])
    assert.deepEqual(result, [undefined, undefined])
    assert.ok(Date.now() - started < 10_000, "30초를 기다리지 않는다")
    assert.equal(text.split("\n").filter((line) => line.startsWith(`REPO-SKIP ${repo} `)).length, 1)
    assert.match(text, /이름을 바꾸는 중/)
    assert.throws(
      () =>
        visitOther(dirname(repo), () => {
          throw new Error("다른 오류")
        }),
      /다른 오류/,
      "폴더와 관계없는 오류는 그대로 낸다",
    )
  })
})

test("홈도 git 없이 같은 표를 따른다", () => {
  const home = tempDir("folder-home-")
  inGit(() => {
    assert.equal(boardPathIn(home), join(home, ".orch/board.json"))
    mkdirSync(join(home, ".foreman/store-gate"), { recursive: true })
    writeFileSync(join(home, ".foreman", FOLDER_MARK), "{}")
    assert.equal(boardPathIn(home), join(home, ".foreman/board.json"))
    assert.equal(readFileSync(join(home, ".orch"), "utf8"), FOLDER_MARKER_TEXT)
  })
})

// ---- 폴더 만들기 ----

test("새 저장소는 .orch 로 시작하고 .foreman 을 만들지 않는다", () => {
  inGit(() => {
    assert.equal(startFolder(repo), join(repo, ".orch"))
    assert.equal(startFolder(repo), undefined)
    assert.equal(ensure("queue", repo), join(repo, ".orch/queue"))
  })
  assert.equal(existsSync(join(repo, ".foreman")), false)
})

test("mkdir -p 를 대신하는 함수는 처음 만든 폴더를 내고, 옮긴 저장소의 옛 자리에는 폴더를 다시 만들지 않는다", () => {
  inGit(() => {
    assert.equal(makeFolder(join(repo, ".orch/queue/a")), join(repo, ".orch"))
    assert.equal(makeFolder(join(repo, ".orch/queue/a/b")), join(repo, ".orch/queue/a/b"))
    assert.equal(makeFolder(join(repo, ".orch/queue/a/b")), undefined)
    rmSync(join(repo, ".orch"), { recursive: true })
    moved()
    assert.throws(() => makeFolder(join(repo, ".orch/queue")), { code: "ENOENT" })
    marker()
    assert.throws(() => makeFolder(join(repo, ".orch/queue")), /EEXIST|ENOTDIR/)
    assert.equal(makeFolder(join(repo, "docs/a")), join(repo, "docs"))
  })
  assert.equal(statSync(join(repo, ".orch")).isFile(), true)
})

test("ORCH_DIR 이 .foreman 을 직접 가리킨 저장소에서만 이동 표시 없는 .foreman 을 만들고, 되돌린 뒤 옛 경로로 쓰면 만들지 않는다", () => {
  const fresh = join(repo, ".foreman")
  inGit(() => {
    // 옮긴 동안 구한 경로를 되돌린 뒤에 쓴다
    put(".orch/board.json")
    makeFolder(fresh)
    assert.equal(existsSync(fresh), false)
    for (const inner of ["queue", "store/board"]) assert.throws(() => makeFolder(join(fresh, inner)), { code: "ENOENT" })
    process.env.ORCH_DIR = join(dirname(repo), "other/.foreman")
    assert.throws(() => makeFolder(join(fresh, "queue")), { code: "ENOENT" }, "다른 저장소를 가리킨 ORCH_DIR 이다")
    assert.deepEqual(Object.keys(files()), [".orch/board.json"])
    const link = join(dirname(repo), "link")
    symlinkSync(repo, link)
    for (const dir of [".foreman", fresh, `${fresh}/`, join(link, ".foreman")]) {
      process.env.ORCH_DIR = dir
      assert.equal(makeFolder(join(fresh, "queue")), fresh, dir)
      rmSync(fresh, { recursive: true })
    }
  })
  delete process.env.ORCH_DIR
})

test("ORCH_DIR 이 옮겨진 다른 저장소의 옛 폴더를 가리키면 빈 기록으로 읽지 않고, 새 자리를 알리며 멈춘다", () => {
  const other = join(dirname(repo), "other")
  const old = join(other, ".orch")
  mkdirSync(old, { recursive: true })
  inGit(() => {
    for (const dir of [old, `${old}/`]) assert.equal(orchDir(repo, dir), dir)
    rmSync(old, { recursive: true })
    assert.equal(orchDir(repo, old), old, "아직 없는 폴더는 그대로 쓴다")
    mkdirSync(dirname(join(other, ".foreman", FOLDER_MARK)), { recursive: true })
    writeFileSync(join(other, ".foreman", FOLDER_MARK), "{}")
    writeFileSync(old, FOLDER_MARKER_TEXT)
    process.env.ORCH_DIR = old
    for (const read of [() => orchDir(repo), () => pathOf("config", repo), () => readState(repo, () => {}), () => writeState(repo, () => {})])
      assert.throws(read, /STATE-FOLDER ORCH_DIR 이 가리키는 .*\.orch 는 .*\.foreman 로 옮겨졌다/)
    process.env.ORCH_DIR = join(other, ".foreman")
    assert.equal(orchDir(repo), join(other, ".foreman"))
  })
  delete process.env.ORCH_DIR
})

test("되돌린 저장소의 .foreman 을 가리키던 ORCH_DIR 은 새 폴더를 만들지 않는다. 다른 저장소면 멈추고, 자기 저장소면 옛 위치를 따른다", () => {
  const other = join(dirname(repo), "other")
  mkdirSync(join(other, ".orch/store-gate"), { recursive: true })
  mkdirSync(join(repo, ".orch/store-gate"), { recursive: true })
  const fresh = join(other, ".foreman")
  inGit(() => {
    assert.equal(orchDir(repo, fresh), fresh, "되돌린 적이 없으면 적힌 대로 쓴다")
    for (const at of [other, repo]) writeFileSync(join(at, ".orch", FOLDER_LAST), JSON.stringify({ at: "x", outcome: "reverted" }))
    process.env.ORCH_DIR = fresh
    for (const read of [() => orchDir(repo), () => readState(repo, () => {}), () => writeState(repo, () => {})])
      assert.throws(read, /STATE-FOLDER ORCH_DIR 이 가리키는 .*\.foreman 는 .*\.orch 로 되돌려졌다/)
    for (const dir of [".foreman", join(repo, ".foreman")]) {
      process.env.ORCH_DIR = dir
      assert.equal(orchDir(repo), join(repo, ".orch"))
      assert.equal(configOf(repo)?.file, pathOf("config", repo), "훅도 명령과 같은 설정 파일을 읽는다")
      writeState(repo, (state) => writeFileSync(state.at("loop.log"), "줄\n"))
      assert.throws(() => makeFolder(join(repo, ".foreman/queue")), { code: "ENOENT" })
    }
  })
  delete process.env.ORCH_DIR
  assert.deepEqual([existsSync(fresh), existsSync(join(repo, ".foreman"))], [false, false])
})

test("기본 위치를 ORCH_DIR 로 적은 저장소도 폴더를 옮기면 함께 움직인다. 끝의 / 와 링크를 거친 경로도 같고, 다른 위치는 그대로다", () => {
  const link = join(dirname(repo), "link")
  symlinkSync(repo, link)
  put(".orch/board.json")
  const own = [".orch", ".orch/", "./.orch", join(repo, ".orch"), `${join(repo, ".orch")}/`, join(link, ".orch")]
  inGit(() => {
    // 옮기지 않은 동안에는 적힌 글자를 그대로 쓴다
    for (const dir of own) assert.equal(orchDir(repo, dir), isAbsolute(dir) ? dir : join(repo, dir), dir)
    rmSync(join(repo, ".orch"), { recursive: true })
    moved()
    marker()
    for (const dir of own) assert.equal(orchDir(repo, dir), join(repo, ".foreman"), dir)
    assert.equal(orchDir(repo, join(link, ".foreman")), join(link, ".foreman"))
    process.env.ORCH_DIR = join(link, ".orch")
    writeState(repo, (state) => writeFileSync(state.at("loop.json"), "{}"))
    assert.equal(existsSync(join(repo, ".foreman/state/loop.json")), true)
    delete process.env.ORCH_DIR
    assert.equal(orchDir(repo, "data/.orch"), join(repo, "data/.orch"))
    assert.equal(orchDir(repo, "/elsewhere/.orch"), "/elsewhere/.orch")
  })
})

// ---- 추적 파일(REQ5) ----

test("추적 파일 PR 만 받은 저장소는 설정을 .foreman 에서 읽고 거기에 쓰며, 추적하지 않는 파일은 .orch 에 둔다", () => {
  put(".orch/board.json")
  put(".foreman/config.json", '{ "finish": { "deploy_branch": "release" } }\n')
  put(".foreman/hooks/worker-start.ts", "")
  track(".foreman/config.json", ".foreman/hooks/worker-start.ts")
  inGit(() => {
    assert.equal(pathOf("config", repo), join(repo, ".foreman/config.json"))
    assert.equal(pathOf("hooks", repo), join(repo, ".foreman/hooks"))
    assert.equal(pathOf("overlay", repo), join(repo, ".orch/overlay.md"))
    assert.equal(pathOf("specs", repo), join(repo, ".orch/specs"))
    assert.equal(loadConfig(repo).finish?.deploy_branch, "release")
    updateConfig(repo, () => ({ finish: { deploy_branch: "develop" } }))
  })
  assert.match(readFileSync(join(repo, ".foreman/config.json"), "utf8"), /develop/)
  assert.equal(existsSync(join(repo, ".orch/config.json")), false)
})

test("옮긴 뒤 옛 브랜치를 꺼내면 추적 파일만 .orch 에서 읽는다", () => {
  put(".orch/specs/spec-common.md", "공통")
  track(".orch/specs/spec-common.md")
  moved()
  inGit(() => {
    assert.equal(trackedFile(repo, "specs/spec-common.md"), join(repo, ".orch/specs/spec-common.md"))
    assert.equal(commonFile(repo, { finish: { specs_dir: ".orch/specs" } } as Config), join(repo, ".orch/specs/spec-common.md"))
    assert.equal(pathOf("config", repo), join(repo, ".foreman/config.json"))
    assert.equal(pathOf("specs", repo), join(repo, ".foreman/specs"))
  })
})

test("같은 추적 파일이 양쪽에 있으면 막고, 추적하지 않는 쪽만 다른 폴더에 있으면 지금 폴더를 쓴다", () => {
  put(".orch/overlay.md", "옛")
  put(".foreman/overlay.md", "새")
  inGit(() => assert.equal(trackedPath(repo, "overlay.md"), join(repo, ".orch/overlay.md")))
  track(".foreman/overlay.md")
  inGit(() =>
    assert.throws(
      () => trackedPath(repo, "overlay.md"),
      (error: Error) => error.message.includes(join(repo, ".orch/overlay.md")) && error.message.includes(join(repo, ".foreman/overlay.md")),
    ),
  )
})

// 없는 파일을 가리키는 링크
function dangling(rel: string): void {
  mkdirSync(dirname(join(repo, rel)), { recursive: true })
  symlinkSync("absent.json", join(repo, rel))
}

test("추적하는 .foreman 의 설정이 끊긴 링크면 옮기기 전, 옮긴 뒤, 되돌린 뒤 모두 설정 오류를 내고 기본 보드의 worker 줄을 바꾸지 않는다", () => {
  const board = '{"items":[{"id":"a","title":"글","status":"doing","workers":[{"role":"impl","worktree":"wt","dispatch":"ctx_a","branch":"feat/a","pr":null,"status":"doing"}]}]}'
  put(".orch/board.json", board)
  dangling(".foreman/config.json")
  put("a.txt", "코드")
  track(".foreman/config.json", "a.txt")
  put(".git/info/exclude", "/.orch/\n")
  const refuse = () => ({ code: 1, stdout: "", stderr: "", timedOut: false as const })
  const run = <T>(body: () => T): T => withRun((argv, opts) => (argv[0] === "git" ? git.run(argv.slice(1), opts) : fakePs(refuse)(argv, opts)), body)
  const kept = (name: string, when: string) => {
    run(() => {
      assert.equal(pathOf("config", repo), join(repo, ".foreman/config.json"), when)
      assert.throws(() => loadConfig(repo), ConfigError, when)
      assert.throws(() => relinkBoard(repo, join(repo, "wt"), null, "ctx_a", "ctx_b"), ConfigError, when)
    })
    assert.equal(readFileSync(join(repo, name, "board.json"), "utf8"), board, when)
  }
  kept(".orch", "옮기기 전")
  assert.equal(run(() => moveFolder(repo, { to: "new", waitMs: 50 })).kind, "done")
  kept(".foreman", "옮긴 뒤")
  assert.equal(run(() => moveFolder(repo, { to: "old", waitMs: 50 })).kind, "done")
  kept(".orch", "되돌린 뒤")
})

for (const [name, here, there] of [
  ["양쪽이 모두 끊긴 링크면", dangling, dangling],
  ["지금 폴더에는 파일이, 다른 폴더에는 추적하는 끊긴 링크가 있으면", put, dangling],
  ["지금 폴더에는 끊긴 링크가, 다른 폴더에는 추적하는 파일이 있으면", dangling, put],
] as const)
  test(`${name} 설정이 양쪽에 있는 것으로 보고 막는다`, () => {
    put(".orch/board.json")
    here(".orch/config.json")
    there(".foreman/config.json")
    inGit(() => assert.equal(trackedPath(repo, "config.json"), join(repo, ".orch/config.json"), "다른 폴더의 것을 추적하지 않으면 지금 폴더를 쓴다"))
    track(".foreman/config.json")
    inGit(() =>
      assert.throws(
        () => trackedPath(repo, "config.json"),
        (error) => error instanceof StateUnavailable && /함께 있다/.test(error.message),
      ),
    )
  })

test("추적하는 hooks 가 폴더를 가리키는 링크면 거기서 찾고, 지금 폴더에도 hooks 가 있으면 지금 폴더를 쓴다", () => {
  put(".orch/board.json")
  put("shared/hooks/worker-start.ts", "")
  mkdirSync(join(repo, ".foreman"))
  symlinkSync("../shared/hooks", join(repo, ".foreman/hooks"))
  track(".foreman/hooks")
  inGit(() => assert.equal(pathOf("hooks", repo), join(repo, ".foreman/hooks")))
  mkdirSync(join(repo, ".orch/hooks"))
  inGit(() => assert.equal(pathOf("hooks", repo), join(repo, ".orch/hooks")))
})

test("추적하는 hooks 가 폴더를 가리키는 링크여도 거절 핸들러를 찾고, 같은 핸들러가 지금 폴더에도 있으면 막는다", () => {
  put(".orch/board.json")
  put("shared/hooks/before-launch.ts", "")
  put("shared/hooks/sub/a.ts", "")
  mkdirSync(join(repo, ".foreman"))
  symlinkSync("../shared/hooks", join(repo, ".foreman/hooks"))
  inGit(() => assert.equal(handlerFile("before-launch", repo), null, "추적하지 않는 링크는 다른 도구의 것이다"))
  track(".foreman/hooks")
  inGit(() => {
    assert.equal(handlerFile("before-launch", repo), join(repo, ".foreman/hooks/before-launch.ts"))
    assert.equal(trackedPath(repo, "hooks/sub"), join(repo, ".foreman/hooks/sub"))
    assert.equal(handlerFile("worker-start", repo), null, "링크 안에도 없는 핸들러는 없다")
  })
  put(".orch/hooks/before-launch.ts", "")
  inGit(() => assert.throws(() => handlerFile("before-launch", repo), StateUnavailable))
})

test("보통 폴더인 hooks 에서는 추적하는 핸들러만 다른 폴더에서 찾고, 추적하지 않는 파일은 지금 폴더의 것으로 본다", () => {
  put(".orch/board.json")
  put(".foreman/hooks/before-launch.ts", "")
  track(".foreman/hooks/before-launch.ts")
  put(".foreman/hooks/worker-start.ts", "")
  inGit(() => {
    assert.equal(handlerFile("before-launch", repo), join(repo, ".foreman/hooks/before-launch.ts"))
    assert.equal(handlerFile("worker-start", repo), null)
  })
})

// ---- 워크트리 ----

test("워크트리는 주 checkout 의 이름을 따르고, 폴더가 다른 이름에만 있으면 거기서 읽는다. 양쪽에 있으면 주 checkout 의 이름이다", () => {
  const tree = join(dirname(repo), "tree")
  put("README.md")
  track("README.md")
  assert.equal(git.run(["worktree", "add", "-b", "work", tree], { cwd: repo }).code, 0)
  const at = () => inGit(() => worktreeFolder(tree, "scratch"))
  put(".orch/board.json")
  assert.equal(at(), ".orch")
  mkdirSync(join(tree, ".foreman/scratch"), { recursive: true })
  assert.equal(at(), ".foreman")
  mkdirSync(join(tree, ".orch/scratch"), { recursive: true })
  assert.equal(at(), ".orch")
  rmSync(join(repo, ".orch"), { recursive: true })
  moved()
  assert.equal(at(), ".foreman")
  rmSync(join(tree, ".foreman"), { recursive: true })
  assert.equal(at(), ".orch")
  assert.equal(
    inGit(() => worktreeFolder(tree, "worker-specs")),
    ".foreman",
  )
})

// ---- 훅의 판단 ----

test("훅은 옮긴 저장소와 폴더를 정하지 못하는 저장소도 이 도구를 쓰는 저장소로 보고, 다른 도구의 .foreman 은 아니라고 본다", () => {
  const uses = () => inGit(() => usesWorkFolder(repo))
  assert.equal(uses(), false)
  put(".foreman/notes.txt")
  assert.equal(uses(), false)
  put(".foreman/config.json")
  assert.equal(uses(), false)
  track(".foreman/config.json")
  assert.equal(uses(), true)
  put(".foreman/state/loop.json")
  assert.equal(uses(), true)
  rmSync(join(repo, ".foreman"), { recursive: true })
  moved()
  marker()
  assert.equal(uses(), true)
  rmSync(join(repo, ".foreman"), { recursive: true })
  rmSync(join(repo, ".orch"))
  put(".orch/overlay.md")
  assert.equal(uses(), true)
})
