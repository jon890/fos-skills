// lib/state-layout.ts 의 이름 표, 배치 판단, 상태 구간과 경로 사용처 검사를 본다. 프로세스를 띄우지 않는다.
// 구간은 orch 루트를 바로 받는 꼴({ root })로 부른다. 저장소로 부르는 길은 두 배치 비교 테스트(tests/cli/state-layouts.spec.ts)가 본다.
import assert from "node:assert/strict"
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { fileURLToPath } from "node:url"
import { linkedWorktree, repoGit } from "../../tests/helpers/repo-git.ts"
import { workFolder } from "./folder-place.ts"
import { saveText } from "./fs.ts"
import { withRun } from "./proc.ts"
import { withPidTable } from "./process.ts"
import { folderOf, handOverStatePath, limitStateWait, readState, resolveOldName, restReleasing, RETIRED_NAMES, STATE_FOLDERS, stateFile, StateUnavailable, writeState } from "./state-layout.ts"

const plugin = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..")

let tmp: string
let root: string
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "state-layout-"))
  root = join(tmp, ".orch")
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

const oldLayout = () => mkdirSync(join(root, "state"), { recursive: true })

function newLayout(): void {
  mkdirSync(join(root, "store"), { recursive: true })
  writeFileSync(join(root, "state"), "옮겼다\n")
}

const marks = () => (existsSync(join(root, "store-gate")) ? readdirSync(join(root, "store-gate")).filter((name) => /^\d+-/.test(name)) : [])

// 옮기는 중인 폴더. owner 는 옮기는 쪽이 쥔 잠금의 내용이다
function moving(owner: string | null): void {
  mkdirSync(join(root, "store-gate"), { recursive: true })
  writeFileSync(join(root, "store-gate", "move.json"), "{}")
  if (owner === null) return
  mkdirSync(join(root, "store-gate", "mover.lock"))
  writeFileSync(join(root, "store-gate", "mover.lock", "owner"), owner)
}

// 이 프로세스가 작업 폴더의 이름을 바꾸는 중이다
function renaming(): void {
  mkdirSync(join(root, "store-gate", "mover.lock"), { recursive: true })
  writeFileSync(join(root, "store-gate", "mover.lock", "owner"), `${process.pid} ${Math.round(performance.timeOrigin)}-test`)
  writeFileSync(join(root, "store-gate", "folder-move.json"), "{}")
}

const alivePids = (...pids: number[]) => ({
  signal(pid: number) {
    if (!pids.includes(pid)) throw Object.assign(new Error("없는 pid"), { code: "ESRCH" })
  },
})

test("한 이름은 폴더 하나에만 있고, 뒤에 글자가 붙은 이름은 원래 파일의 폴더로 간다", () => {
  const names = [...Object.values(STATE_FOLDERS).flat(), ...RETIRED_NAMES] as string[]
  assert.equal(new Set(names).size, names.length)
  assert.equal(folderOf("approvals.json"), "board")
  for (const [name, folder] of [
    ["hooks.jsonl.1", "loop"],
    ["approvals.json.lock", "board"],
    ["board-unmatched.json.notify.lock", "board"],
    ["loop.json.123.tmp", "loop"],
    ["merge-queue.lock.dead-ab12", "merge"],
    ["step-ready.json", "unknown"],
    ["config-before-claude-review.json", null],
  ] as const) {
    assert.equal(folderOf(name), folder, name)
  }
})

test("옛 배치에서는 지금과 같은 state 아래 경로를 쓰고 store 를 만들지 않는다", () => {
  writeState({ root }, (state) => {
    assert.equal(state.layout, "old")
    assert.equal(state.at("loop.json"), join(root, "state", "loop.json"))
    assert.equal(state.at("launched-workers", "a.json"), join(root, "state", "launched-workers", "a.json"))
    assert.equal(state.at("gh", "logs"), join(root, "state", "gh", "logs"))
    writeFileSync(state.at("loop.json"), "{}")
  })
  assert.deepEqual(readdirSync(root).sort(), ["state", "store-gate"])
})

test("새 배치에서는 store 의 용도 폴더를 쓰고 표지 파일을 그대로 둔다", () => {
  newLayout()
  writeState({ root }, (state) => {
    assert.equal(state.layout, "new")
    assert.equal(state.at("loop.json"), join(root, "store", "loop", "loop.json"))
    assert.equal(state.at("launched-workers", "a.json"), join(root, "store", "workers", "launched-workers", "a.json"))
    assert.equal(state.at("gh", "logs"), join(root, "store", "gh", "logs"))
    writeFileSync(state.at("approvals.json"), "{}")
  })
  assert.equal(existsSync(join(root, "store", "board", "approvals.json")), true)
  assert.equal(readFileSync(join(root, "state"), "utf8"), "옮겼다\n")
})

test("표지 파일이 없는 새 배치를 만나면 표지 파일을 다시 만든다", () => {
  mkdirSync(join(root, "store"), { recursive: true })
  assert.equal(
    readState({ root }, (state) => state.layout),
    "new",
  )
  assert.equal(statSync(join(root, "state")).isFile(), true)
})

test("orch 루트가 없는 저장소의 상태를 읽어도 .orch 폴더가 생기지 않는다", () => {
  const seen = readState({ root }, (state) => ({ exists: state.exists, file: existsSync(state.at("loop.json")) }))
  assert.deepEqual(seen, { exists: false, file: false })
  assert.equal(existsSync(root), false)
  // 루트만 있고 상태가 없을 때도 만들지 않는다
  mkdirSync(root)
  readState({ root }, () => {})
  assert.deepEqual(readdirSync(root), [])
})

test("저장소가 사라진 뒤에는 링크나 끝의 / 를 거친 경로로 불러도 그 안의 상태 폴더로 저장소를 다시 만들지 않는다", () => {
  const saved = process.env.ORCH_DIR
  delete process.env.ORCH_DIR
  try {
    const real = join(realpathSync(tmp), "real")
    mkdirSync(real)
    symlinkSync(real, join(tmp, "folder-link"))
    symlinkSync(join(real, "own"), join(tmp, "own-link"))
    const cases = [
      ["실경로", join(real, "plain"), join(real, "plain")],
      ["위 폴더가 링크", join(real, "above"), join(tmp, "folder-link", "above")],
      ["저장소 자리가 링크", join(real, "own"), join(tmp, "own-link")],
      ["끝에 /", join(real, "slash"), `${join(real, "slash")}/`],
    ]
    withRun(
      repoGit((argv) => {
        throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
      }),
      () => {
        for (const [name, repo, given] of cases) {
          mkdirSync(join(repo, ".git"), { recursive: true })
          const file = stateFile(given, "loop.json")
          saveText(file, "{}")
          assert.equal(existsSync(join(repo, ".orch", "state", "loop.json")), true, name)
          rmSync(repo, { recursive: true })
          assert.throws(() => saveText(file, "{}"), { code: "ENOENT" }, name)
          assert.throws(() => writeState(given, () => {}), { code: "ENOENT" }, name)
          assert.equal(existsSync(repo), false, name)
        }
        for (const name of ["워크트리", "하위 폴더"]) {
          const main = join(real, name)
          const given = name === "워크트리" ? join(real, "wt") : join(main, "sub")
          mkdirSync(join(main, ".git"), { recursive: true })
          if (name === "워크트리") linkedWorktree(main, given)
          else mkdirSync(given)
          const file = stateFile(given, "loop.json")
          saveText(file, "{}")
          assert.equal(existsSync(join(main, ".orch", "state", "loop.json")), true, name)
          rmSync(main, { recursive: true })
          assert.throws(() => saveText(file, "{}"), { code: "ENOENT" }, name)
          assert.equal(existsSync(main), false, name)
        }
      },
    )
  } finally {
    if (saved !== undefined) process.env.ORCH_DIR = saved
  }
})

test("두 배치가 섞였거나 진행 기록을 잃은 폴더에서는 읽지도 쓰지도 않고 오류를 낸다", () => {
  const cases: Array<[string, () => void]> = [
    ["state 와 store 가 모두 폴더다", () => (oldLayout(), mkdirSync(join(root, "store")))],
    ["state 가 파일인데 store 가 없다", () => (mkdirSync(root), writeFileSync(join(root, "state"), ""))],
    ["state.moving 이 남았다", () => mkdirSync(join(root, "state.moving"), { recursive: true })],
    ["store.moving 이 남았다", () => mkdirSync(join(root, "store.moving"), { recursive: true })],
  ]
  for (const [name, make] of cases) {
    make()
    let called = false
    for (const open of [readState, writeState]) {
      assert.throws(
        () => open({ root }, () => void (called = true)),
        (error: Error) => error instanceof StateUnavailable && error.message.startsWith("STATE-LAYOUT "),
        name,
      )
    }
    assert.equal(called, false, name)
    assert.deepEqual(marks(), [], name)
    rmSync(root, { recursive: true })
  }
})

test("구간이 도는 동안만 사용 표시가 있고, 겹친 구간은 표시 하나를 함께 쓴다", () => {
  oldLayout()
  writeState({ root }, () => {
    assert.equal(marks().length, 1)
    assert.match(marks()[0], new RegExp(`^${process.pid}-\\d{13}-`))
    readState({ root }, () => assert.equal(marks().length, 1))
    assert.equal(marks().length, 1)
  })
  assert.deepEqual(marks(), [])
  assert.throws(
    () =>
      writeState({ root }, () => {
        throw new Error("쓰다 실패")
      }),
    /쓰다 실패/,
  )
  assert.deepEqual(marks(), [])
})

test("겹친 구간은 바깥 구간이 도는 동안 진행 기록이 생겨도 기다리지 않는다", () => {
  oldLayout()
  writeState({ root }, () => {
    moving(`${process.pid} mover`)
    readState({ root }, () => {}, { waitMs: 0 })
  })
})

test("옮기는 중이면 한도까지 기다린 뒤 STATE-MOVING 으로 끝나고 표시를 남기지 않는다", () => {
  oldLayout()
  moving("4242 mover")
  withPidTable(alivePids(4242), () => {
    assert.throws(() => readState({ root }, () => {}, { waitMs: 50 }), /^Error: STATE-MOVING .*옮기는 중/)
    limitStateWait(50)
    try {
      assert.throws(() => writeState({ root }, () => {}), /STATE-MOVING/)
    } finally {
      limitStateWait(30_000)
    }
  })
  assert.deepEqual(marks(), [])
})

test("옮기던 프로세스가 시작 전에 죽었으면 한도를 기다리지 않고 진행 기록을 지운 뒤 옛 배치로 연다", () => {
  oldLayout()
  for (const owner of ["4242 mover", null]) {
    moving(owner)
    const started = Date.now()
    withPidTable(alivePids(), () =>
      assert.equal(
        readState({ root }, (state) => state.layout),
        "old",
      ),
    )
    assert.ok(Date.now() - started < 5_000)
    assert.equal(existsSync(join(root, "store-gate", "move.json")), false)
    rmSync(join(root, "store-gate"), { recursive: true })
  }
})

test("오래 도는 명령이 시작한 뒤 배치가 바뀌면 다음 구간부터 새 위치를 쓴다", () => {
  const add = (line: string) => writeState({ root }, (state) => writeFileSync(state.at("loop.log"), line, { flag: "a" }))
  add("앞\n")
  rmSync(join(root, "state"), { recursive: true })
  newLayout()
  add("뒤\n")
  assert.equal(readFileSync(join(root, "store", "loop", "loop.log"), "utf8"), "뒤\n")
  assert.equal(statSync(join(root, "state")).isFile(), true)
})

test("상태 폴더에 쓸 권한이 없어도 읽을 수 있다", { skip: process.getuid?.() === 0 }, () => {
  oldLayout()
  writeFileSync(join(root, "state", "loop.json"), "{}")
  chmodSync(root, 0o500)
  try {
    assert.deepEqual(
      readState({ root }, (state) => JSON.parse(readFileSync(state.at("loop.json"), "utf8"))),
      {},
    )
    assert.throws(() => writeState({ root }, () => {}), { code: "EACCES" })
  } finally {
    chmodSync(root, 0o700)
  }
})

test("표에 없는 이름, 구간 밖으로 나간 경로, 비동기 콜백은 오류다", () => {
  oldLayout()
  assert.throws(() => readState({ root }, (state) => state.at("no-such.json" as never)), /상태 표에 없는 이름/)
  assert.throws(() => readState({ root }, (state) => state.at("loop.json")), /구간 밖으로/)
  assert.throws(() => readState({ root }, async () => {}), /동기여야/)
  assert.equal(handOverStatePath({ root }, "loop.log"), join(root, "state", "loop.log"))
})

// action 이 도는 동안 fs 함수 하나가 고른 경로에서 code 오류를 내게 한다. root 로 돌아도 권한 오류를 볼 수 있다
function failing(name: "openSync" | "mkdirSync" | "writeFileSync", target: string, code: string, action: () => void): void {
  const real = fs[name] as (...args: unknown[]) => unknown
  let failed = 0
  Object.assign(fs, {
    [name]: (...args: unknown[]) => {
      if (!String(args[0]).startsWith(target)) return real(...args)
      failed += 1
      throw Object.assign(new Error(`${code}: 가짜 오류`), { code })
    },
  })
  syncBuiltinESMExports()
  try {
    action()
  } finally {
    Object.assign(fs, { [name]: real })
    syncBuiltinESMExports()
  }
  assert.ok(failed > 0, `${name} 이 ${target} 에 불리지 않았다`)
}

test("표시를 만들 권한이 없으면 읽기만 표시 없이 하고, 쓰기는 멈추며, 권한이 아닌 오류로는 읽지 않는다", () => {
  oldLayout()
  writeFileSync(join(root, "state", "loop.json"), "{}")
  const gate = join(root, "store-gate")
  const read = () => readState({ root }, (state) => readFileSync(state.at("loop.json"), "utf8"))
  let wrote = false
  const write = () => writeState({ root }, () => void (wrote = true))
  // store-gate 를 만들지 못하는 폴더와, 있는 store-gate 에 쓰지 못하는 폴더
  for (const name of ["mkdirSync", "openSync"] as const) {
    if (name === "openSync") mkdirSync(gate)
    for (const code of ["EACCES", "EPERM", "EROFS"]) {
      failing(name, gate, code, () => {
        assert.equal(read(), "{}", `${name} ${code}`)
        assert.throws(write, { code }, `${name} ${code}`)
      })
    }
    failing(name, gate, "EMFILE", () => assert.throws(read, { code: "EMFILE" }, name))
  }
  assert.equal(wrote, false)
  // 옮기는 중이면 표시를 만들지 못해도 읽지 않는다
  moving("4242 mover")
  withPidTable(alivePids(4242), () => failing("openSync", gate, "EPERM", () => assert.throws(() => readState({ root }, () => {}, { waitMs: 0 }), /STATE-MOVING/)))
})

test("표지 파일을 다시 쓸 권한이 없거나 다른 명령이 먼저 만들었어도 새 배치를 읽는다", () => {
  mkdirSync(join(root, "store"), { recursive: true })
  for (const code of ["EPERM", "EEXIST"]) {
    failing("writeFileSync", join(root, "state"), code, () =>
      assert.equal(
        readState({ root }, (state) => state.layout),
        "new",
        code,
      ),
    )
  }
})

test("작업 폴더 자리가 파일이고 옮긴 폴더가 없으면, 상태가 없다고 보지 않고 읽기와 쓰기를 모두 막는다", () => {
  writeFileSync(root, "폴더가 아니다")
  for (const run of [() => readState({ root }, (state) => state.exists), () => writeState({ root }, () => {})]) assert.throws(run, /^Error: STATE-FOLDER .*\.orch 와 .*\.foreman /)
  assert.equal(readFileSync(root, "utf8"), "폴더가 아니다")
})

test("ORCH_DIR 로 정한 루트 자리가 파일이면 읽기는 상태가 없다고 보고, 쓰기는 오류를 낸다", () => {
  const given = join(dirname(root), "given")
  writeFileSync(given, "폴더가 아니다")
  assert.equal(
    readState({ root: given }, (state) => state.exists),
    false,
  )
  assert.throws(() => writeState({ root: given }, () => {}), { code: "ENOTDIR" })
})

test("상태 폴더만 있고 store-gate 가 없는 저장소는 읽을 때도 사용 표시를 만들어 옮기는 쪽이 기다리게 한다", () => {
  for (const make of [oldLayout, newLayout]) {
    make()
    readState({ root }, () => assert.equal(marks().length, 1, make.name))
    rmSync(root, { recursive: true })
  }
})

test("도는 동안 자기 표시가 지워졌어도 구간의 결과를 돌려준다", () => {
  oldLayout()
  assert.equal(
    writeState({ root }, () => {
      rmSync(join(root, "store-gate", marks()[0]))
      return "결과"
    }),
    "결과",
  )
})

test("상태 폴더 안의 파일 경로를 직접 이어 붙여 내보내도 오류다", () => {
  oldLayout()
  assert.throws(() => readState({ root }, (state) => join(state.at("launched-workers"), "a.json")), /구간 밖으로/)
})

test("상태 파일 옆의 잠금은 그 파일 이름 뒤에 붙고, 폴더 안의 파일이면 같은 폴더에 있다", () => {
  oldLayout()
  const beside = (file: ReturnType<typeof stateFile>) => file.beside(".lock").read((path) => [path])[0]
  assert.equal(beside(stateFile({ root }, "approvals.json")), join(root, "state", "approvals.json.lock"))
  assert.equal(beside(stateFile({ root }, "requests", "앱", "a.json")), join(root, "state", "requests", "앱", "a.json.lock"))
})

test("잠금을 놓다 난 오류는 숨기지 않고, 옮기는 중이라 놓지 못한 잠금만 뒤로 미룬다", async () => {
  oldLayout()
  const lock = stateFile({ root }, "loop.lock")
  assert.throws(
    () =>
      lock.release(() => {
        throw new Error("놓기 실패")
      }),
    /놓기 실패/,
  )
  moving("4242 mover")
  let released = 0
  await withPidTable(alivePids(4242), async () => {
    lock.release(() => void (released += 1), { waitMs: 0 })
    limitStateWait(0)
    try {
      assert.equal(String(stateFile({ root }, "launched-workers", "a.json")), "launched-workers/a.json")
    } finally {
      limitStateWait(30_000)
    }
    // 남은 시간이 30초보다 짧으면 놓지 못한 잠금이 있어도 그 시간만 잔다
    const slept: number[] = []
    await restReleasing(10_000, async (ms) => {
      slept.push(ms)
      assert.ok(slept.length < 5, "정한 시간보다 오래 잔다")
    })
    assert.deepEqual([slept, released], [[10_000], 0])
  })
  rmSync(join(root, "store-gate"), { recursive: true })
  readState({ root }, () => {})
  assert.equal(released, 1)
})

test("아무도 잡지 않은 상태 오류는 그 글만 표준 출력에 내고, 다른 오류는 표준 오류에 내며, 둘 다 종료 코드 1 로 끝난다", (t) => {
  mkdirSync(join(root, "state.moving"), { recursive: true })
  const fail = (): Error => {
    try {
      readState({ root }, () => {})
    } catch (error) {
      return error as Error
    }
    throw new Error("오류가 나지 않았다")
  }
  const saved = process.listeners("uncaughtException")
  // 이미 처리하는 쪽이 있으면 맡긴다
  if (saved.length === 0) process.on("uncaughtException", () => {})
  const before = process.listenerCount("uncaughtException")
  fail()
  assert.equal(process.listenerCount("uncaughtException"), before)
  process.removeAllListeners("uncaughtException")
  try {
    const error = fail()
    fail()
    const added = process.listeners("uncaughtException")
    assert.equal(added.length, 1)
    const exit = t.mock.method(process, "exit", (() => {}) as never)
    const out = t.mock.method(process.stdout, "write", () => true)
    const err = t.mock.method(process.stderr, "write", () => true)
    added[0](error, "uncaughtException")
    added[0](new TypeError("다른 오류"), "uncaughtException")
    const seen = [out, err].map((mocked) => mocked.mock.calls.map((call) => String(call.arguments[0])))
    const codes = exit.mock.calls.map((call) => call.arguments[0])
    t.mock.restoreAll()
    assert.deepEqual(seen[0], [`${error.message}\n`])
    assert.match(error.message, /^STATE-LAYOUT /)
    assert.equal(seen[1].length, 1)
    assert.match(seen[1][0], /TypeError: 다른 오류/)
    assert.deepEqual(codes, [1, 1])
  } finally {
    process.removeAllListeners("uncaughtException")
    for (const listener of saved) process.on("uncaughtException", listener)
  }
})

test("저장소를 { repo } 꼴로 주어도 사라진 저장소를 다시 만들지 않고, 상태 폴더가 저장소 밖이면 계속 쓴다", () => {
  const real = realpathSync(tmp)
  const outside = join(real, "outside")
  withRun(
    repoGit((argv) => {
      throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
    }),
    () => {
      const repo = join(real, "repo")
      mkdirSync(join(repo, ".git"), { recursive: true })
      symlinkSync(repo, join(real, "link"))
      const inner = stateFile({ repo: join(real, "link"), dir: "" }, "loop.json")
      const outer = stateFile({ repo, dir: outside }, "loop.json")
      saveText(inner, "{}")
      saveText(outer, "앞")
      // 새로 만든 루트는 git 이 무시하게 한다. 저장소 밖의 루트는 적지 않는다
      assert.equal(readFileSync(join(repo, ".git", "info", "exclude"), "utf8"), "/.orch/\n")
      rmSync(repo, { recursive: true })
      rmSync(outside, { recursive: true })
      assert.throws(() => saveText(inner, "{}"), { code: "ENOENT" })
      assert.equal(existsSync(repo), false)
      saveText(outer, "뒤")
      assert.equal(readFileSync(join(outside, "state", "loop.json"), "utf8"), "뒤")
    },
  )
})

test("저장소 이름만 받아 상태를 처음 쓸 때도 git 이 상태 폴더를 무시하게 한다", () => {
  const saved = process.env.ORCH_DIR
  delete process.env.ORCH_DIR
  try {
    const repo = join(realpathSync(tmp), "fresh")
    mkdirSync(join(repo, ".git"), { recursive: true })
    withRun(
      repoGit((argv) => {
        throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
      }),
      () => {
        writeState(repo, () => {})
        assert.equal(readFileSync(join(repo, ".git", "info", "exclude"), "utf8"), "/.orch/\n")
        assert.equal(resolveOldName(repo, "launched-workers/a.json"), join(repo, ".orch", "state", "launched-workers", "a.json"))
        for (const name of ["launched-workers/../../config.json", "", "no-such.json"]) assert.equal(resolveOldName(repo, name), null, name)
      },
    )
  } finally {
    if (saved !== undefined) process.env.ORCH_DIR = saved
  }
})

// ---- 폴더 이름이 바뀌는 사이(foreman-folder 설계 「이동과 겹친 읽기와 쓰기」) ----

const fresh = () => join(tmp, ".foreman")

// 옮기는 쪽이 하는 일. 폴더째 이름을 바꾸고 이동 표시와 표지 파일을 둔다
function rename(): void {
  mkdirSync(join(root, "store-gate"), { recursive: true })
  writeFileSync(join(root, "store-gate", "root.json"), "{}")
  renameSync(root, fresh())
  writeFileSync(root, "옮겼다\n")
  rmSync(join(fresh(), "store-gate", "folder-move.json"), { force: true })
}

function renameBack(): void {
  rmSync(root)
  rmSync(join(fresh(), "store-gate", "root.json"))
  renameSync(fresh(), root)
}

const freshMarks = () => readdirSync(join(fresh(), "store-gate")).filter((name) => /^\d+-/.test(name))
const append = (line: string) => writeState({ root }, (state) => writeFileSync(state.at("loop.log"), line, { flag: "a" }))

// openSync 가 사용 표시를 처음 만들 때 한 번 끼어든다. before 는 만들기 전, after 는 만든 직후다
function atFirstMark(when: "before" | "after", act: () => void, action: () => void): void {
  const real = fs.openSync
  let done = false
  fs.openSync = ((...args: Parameters<typeof real>) => {
    const mine = !done && String(args[0]).startsWith(join(root, "store-gate"))
    if (mine) done = true
    if (mine && when === "before") act()
    const fd = real(...args)
    if (mine && when === "after") act()
    return fd
  }) as typeof real
  syncBuiltinESMExports()
  try {
    action()
  } finally {
    fs.openSync = real
    syncBuiltinESMExports()
  }
  assert.ok(done, "사용 표시를 만들지 않았다")
}

test("이름을 바꾸는 중이면 기다렸다가, 바뀐 뒤 새 폴더에 한 번만 쓴다", () => {
  oldLayout()
  writeFileSync(join(root, "state", "loop.log"), "앞\n")
  renaming()
  const real = Atomics.wait
  let waits = 0
  Atomics.wait = (() => {
    if (++waits === 2) rename()
    return "timed-out"
  }) as typeof Atomics.wait
  try {
    append("뒤\n")
  } finally {
    Atomics.wait = real
  }
  assert.equal(waits, 2)
  assert.equal(readFileSync(join(fresh(), "state", "loop.log"), "utf8"), "앞\n뒤\n")
  assert.equal(readFileSync(root, "utf8"), "옮겼다\n")
  assert.deepEqual(freshMarks(), [])
})

for (const when of ["before", "after"] as const) {
  test(`사용 표시를 만들기 ${when === "before" ? "직전" : "직후"} 이름이 바뀌면 새 폴더에서 처음부터 하고, 새 폴더에 표시를 남기지 않는다`, () => {
    oldLayout()
    writeFileSync(join(root, "state", "loop.log"), "앞\n")
    mkdirSync(join(root, "store-gate"))
    let calls = 0
    atFirstMark(when, rename, () =>
      writeState({ root }, (state) => {
        calls++
        assert.equal(freshMarks().length, 1)
        writeFileSync(state.at("loop.log"), "뒤\n", { flag: "a" })
      }),
    )
    assert.equal(calls, 1)
    assert.equal(readFileSync(join(fresh(), "state", "loop.log"), "utf8"), "앞\n뒤\n")
    assert.deepEqual(freshMarks(), [])
    assert.equal(statSync(root).isFile(), true)
  })
}

test("표시를 만든 직후 진행 기록이 생기면 표시를 지우고 기다린다", () => {
  oldLayout()
  mkdirSync(join(root, "store-gate"))
  let called = false
  atFirstMark("after", renaming, () => assert.throws(() => writeState({ root }, () => void (called = true), { waitMs: 40 }), /STATE-MOVING/))
  assert.equal(called, false)
  assert.deepEqual(marks(), [])
})

test("쓸 권한이 없어 표시 없이 읽는 사이 이름이 바뀌면 새 폴더에서 다시 읽는다", () => {
  oldLayout()
  writeFileSync(join(root, "state", "loop.json"), "기록")
  mkdirSync(join(root, "store-gate"))
  const seen: string[] = []
  failing("openSync", join(tmp, "."), "EROFS", () =>
    readState({ root }, (state) => {
      if (seen.length === 0) rename()
      seen.push(existsSync(state.at("loop.json")) ? "있음" : "없음")
    }),
  )
  assert.deepEqual(seen, ["없음", "있음"])
})

test("오래 쥔 상태 파일 손잡이는 폴더를 옮기거나 되돌린 뒤에도 지금 자리에서 읽고 쓰고 놓는다", () => {
  const file = stateFile({ root }, "loop.json")
  const beside = file.beside(".lock")
  const text = (path: string) => readFileSync(join(path, "state", "loop.json"), "utf8")
  saveText(file, "하나")
  rename()
  saveText(file, "둘")
  assert.equal(text(fresh()), "둘")
  assert.equal(String(file), join(fresh(), "state", "loop.json"))
  beside.write((path) => writeFileSync(path, ""))
  renameBack()
  assert.equal(text(root), "둘")
  beside.release((path) => rmSync(path))
  assert.equal(existsSync(join(root, "state", "loop.json.lock")), false)
  saveText(file, "셋")
  assert.equal(text(root), "셋")
  assert.equal(existsSync(fresh()), false)
})

test("구간이 열린 동안 그 저장소의 이동이 시작돼도, 안에서 경로를 다시 구하는 코드가 기다리지 않는다", () => {
  oldLayout()
  writeState({ root }, () => {
    renaming()
    assert.equal(workFolder(tmp, 0), ".orch")
    readState({ root }, () => {}, { waitMs: 0 })
  })
  assert.throws(() => workFolder(tmp, 0), /STATE-MOVING/)
})

// 아래는 제품 코드의 글을 훑는 검사다.

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return ["node_modules", "tests"].includes(entry.name) ? [] : sources(path)
    return /\.(ts|js|mjs)$/.test(entry.name) && !/\.(spec|test)\.ts$/.test(entry.name) ? [path] : []
  })
}

const PATH_RULES: Array<[RegExp, string]> = [
  [/\b(?:pathOf|ensure)\(\s*"(?:state|heavy-slot|hooks-state)"/, "상태 폴더 이름으로 경로를 만든다"],
  [/\bNAMES(?:\.state\b|\["(?:state|heavy-slot|hooks-state)"\])/, "상태 폴더 이름으로 경로를 만든다"],
  [/\b(?:join|resolve)\(.*"(?:state|store|store-gate)"/, "상태 폴더 이름으로 경로를 만든다"],
  [/["'`/}](?:state|store)\/(?:\$\{|[a-z])/, "상태 폴더 이름으로 경로를 만든다"],
  [/\bString\(stateFile\(/, "표시용 경로를 파일 작업에 쓴다"],
  [/\bstateDir\b/, "상태 폴더 경로를 인자나 변수로 넘긴다"],
  [/\bas StateName\b/, "표에서 확인하지 않은 이름을 구간에 넘긴다"],
]
// 상태 폴더가 아닌 것이 규칙에 걸리는 파일과 그 까닭
const NOT_STATE: Record<string, string> = {
  "skills/orch/scripts/lib/state-layout.ts": "경로를 만드는 곳이다",
  "skills/orch/scripts/lib/state-move.ts": "두 배치 사이에서 폴더를 옮기는 곳이다",
  "skills/orch/scripts/loop/plugin-auto-update.ts": "머신 폴더의 갱신 기록이다",
  "scripts/docs/board-shot/demo.ts": "화면 사진에 쓸 옛 배치의 저장소를 임시 폴더에 만든다",
}
// 구간 밖으로 경로를 넘겨도 되는 파일(state-paths.md 「다른 프로세스에 경로를 넘기는 곳」)
const HAND_OVER = new Set<string>([
  "skills/orch/scripts/lib/state-layout.ts",
  // 새 터미널의 실행기와 셸에 넘긴다. 이어 띄우기 잠금을 쥔 동안에는 옮기지 않는다
  "skills/orch/scripts/worker/resume-worker.ts",
  // 자식 큐에 넘긴다. 넘기는 쪽이 PR 실행권을 쥔 동안에는 옮기지 않는다
  "skills/orch/scripts/queue/steps/join.ts",
  // 옛 버전의 자식이 읽을 절대경로다. 새 버전의 자식은 함께 넘긴 이름으로 찾는다
  "skills/orch/scripts/lib/coordinator/main-guard-context.ts",
  // 보드 창이 읽는다. 기억한 경로에 파일이 없으면 창이 다시 묻는다
  "skills/orch/scripts/lib/board-queries/board-approvals.ts",
  "skills/orch/scripts/lib/board-queries/board-refresh-summary.ts",
  // perl 이 파일을 열어 flock 으로 쥔다. 쥔 채 옮겨져도 같은 파일이라 풀리지 않는다
  "skills/orch/scripts/lib/distribution/handoff-records.ts",
  // 정리 명령이 옮길 후보다. 옮길 때 구간을 다시 열고, 그사이 상태가 옮겨졌으면 파일이 없어 남긴다
  "skills/orch/scripts/cleanup/steps/finished-state.ts",
  "skills/orch/scripts/cleanup/steps/state.ts",
  "skills/orch/scripts/lib/coordinator/requests.ts",
  "skills/orch/scripts/lib/distribution/relay-records.ts",
])

// 형식 정의(*.schema.ts)의 STORED.path 는 문서의 목차에만 쓰는 글이다. 이 값으로 파일을 여는 코드는 scripts/repo-checks/stored-schemas.spec.ts 가 막는다
const STORED_PATH = /^\s*path: "store\/[^"]*",$/

function pathIssues(name: string, source: string): string[] {
  if (name in NOT_STATE) return []
  const found: string[] = []
  let inStored = false
  for (const [index, line] of source.split("\n").entries()) {
    if (name.endsWith(".schema.ts") && line === "export const STORED = {") inStored = true
    else if (line === "}") inStored = false
    if (inStored && STORED_PATH.test(line)) continue
    // 줄 전체가 주석이면 사람이 읽는 설명이다
    if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) continue
    const broken = PATH_RULES.find(([rule]) => rule.test(line))
    if (broken) found.push(`${name}:${index + 1}: ${broken[1]}: ${line.trim()}`)
    if (/\bhandOverStatePath\b/.test(line) && !HAND_OVER.has(name)) found.push(`${name}:${index + 1}: 구간 밖으로 경로를 넘긴다`)
    for (const [, at] of line.matchAll(/\bstate\.at\("([^"]+)"/g)) if (folderOf(at) === null) found.push(`${name}:${index + 1}: 표에 없는 이름: ${at}`)
  }
  return found
}

test("제품 코드는 상태 폴더의 경로를 직접 만들지 않고, 표에 있는 이름만 구간에 넘긴다", () => {
  const files = ["skills/orch", "extensions", "modules", "scripts"].flatMap((dir) => sources(join(plugin, dir)))
  assert.deepEqual(
    files.map((file) => relative(plugin, file)).flatMap((name) => pathIssues(name, readFileSync(join(plugin, name), "utf8"))),
    [],
  )
})

test("경로 검사는 직접 만든 경로, 인자로 받은 상태 폴더, 표에 없는 이름을 잡는다", () => {
  for (const line of [
    'const file = join(pathOf("state", repo), "loop.json")',
    'mkdirSync(ensure("hooks-state", repo))',
    'join(root, NAMES.state, "hooks.jsonl")',
    'join(orchDir(repo), "state", "gh")',
    'join(orchDir(repo), "state/gh/logs")',
    "const file = `${root}/state/loop.json`",
    'join(root, "store", "loop")',
    'oldFiles(String(stateFile(repo, "compact")), pattern)',
    "function sweep(stateDir: string) {",
    "readState(repo, (state) => state.at(name as StateName))",
    'readState(repo, (state) => readFileSync(state.at("no-such.json")))',
    'spawn(handOverStatePath(repo, "loop.log"))',
  ]) {
    assert.equal(pathIssues("skills/orch/scripts/x.ts", line).length > 0, true, line)
  }
  for (const line of ['readState(repo, (state) => readFileSync(state.at("loop.json"), "utf8"))', '["state", "head", "json"]', 'field(row, "state")', "// 기록은 state/loop.json 에 둔다"]) {
    assert.deepEqual(pathIssues("skills/orch/scripts/x.ts", line), [], line)
  }
})

test("형식 정의의 STORED.path 만 경로 검사에서 빼고, 같은 파일의 다른 줄과 다른 파일은 그대로 잡는다", () => {
  const schema = (inside: string, after = "") => ["export const STORED = {", inside, '  summary: "적는다.",', "}", after].join("\n")
  const path = '  path: "store/notices/a.json",'
  assert.deepEqual(pathIssues("skills/orch/scripts/a.schema.ts", schema(path)), [])
  for (const [name, source] of [
    ["skills/orch/scripts/a.ts", schema(path)],
    ["skills/orch/scripts/a.schema.ts", schema(path, "const file = `${root}/store/notices/a.json`")],
    ["skills/orch/scripts/a.schema.ts", schema(path, `const other = {\n${path}\n}`)],
    ["skills/orch/scripts/a.schema.ts", schema('  path: join(root, "store", "a.json"),')],
  ]) {
    assert.equal(pathIssues(name, source).length, 1, `${name}\n${source}`)
  }
})
