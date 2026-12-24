// directory 설치본 갱신의 판단(받을지, 무엇을 알릴지)을 본다. 프로세스를 띄우지 않는다.
// 모의 process.run 이 git 의 답(브랜치, 변경, fetch, 조상 여부, pull)을 시나리오마다 정해 돌려준다.
// fast-forward 자체와 조상 계산은 git 이 맡는 동작이라 그렇게 동작한다고 본다.
//
// 실행: node --test extensions/work-board/tests/directory-update.spec.ts

import assert from "node:assert/strict"
import { test } from "node:test"
import { installOf, updatePlugin } from "../hooks/register.js"

const DIR = "/plugins/fos-skills"
const manifest = (v: string) => JSON.stringify({ name: "fos-skills", version: v, repository: "" })

// 시나리오마다 git 이 돌려줄 답. ancestor 는 `merge-base --is-ancestor HEAD FETCH_HEAD` 의 종료 코드다
type GitState = { branch: string; status: string; ancestor: number }
const CLEAN: GitState = { branch: "main\n", status: "", ancestor: 0 }
const STATES: Record<string, GitState> = {
  success: CLEAN,
  dirty: { ...CLEAN, status: " M tracked.txt\n" },
  staged: { ...CLEAN, status: "M  tracked.txt\n" },
  branch: { ...CLEAN, branch: "feat/test\n" },
  detached: { ...CLEAN, branch: "HEAD\n" },
  // 로컬 커밋이 있어 main 이 원격의 조상이 아니다
  diverged: { ...CLEAN, ancestor: 1 },
  ahead: { ...CLEAN, ancestor: 1 },
}

const REFUSAL: Record<string, RegExp> = {
  dirty: /고치는 중인 파일/,
  staged: /고치는 중인 파일/,
  branch: /main 이 아니라서/,
  detached: /main 이 아니라서/,
  diverged: /fast-forward 할 수 없어서/,
  ahead: /fast-forward 할 수 없어서/,
}

// 창의 $ 를 흉내 낸다. git -C DIR 만 답하고 다른 명령은 실패로 답한다
function fakeHost(dir: string, state: GitState) {
  const calls: string[][] = []
  const fills: string[] = []
  const toasts: string[] = []
  const answer = (argv: string[]) => {
    if (argv[0] !== "git" || argv[1] !== "-C" || argv[2] !== dir) return { exitCode: 1, stdout: "", stderr: "unknown" }
    const sub = argv.slice(3).join(" ")
    if (sub === "rev-parse --abbrev-ref HEAD") return { exitCode: 0, stdout: state.branch, stderr: "" }
    if (sub === "status --porcelain --untracked-files=no") return { exitCode: 0, stdout: state.status, stderr: "" }
    if (sub === "fetch origin main") return { exitCode: 0, stdout: "", stderr: "" }
    if (sub === "merge-base --is-ancestor HEAD FETCH_HEAD") return { exitCode: state.ancestor, stdout: "", stderr: "" }
    if (sub === "pull --ff-only origin main") return { exitCode: 0, stdout: "", stderr: "" }
    return { exitCode: 1, stdout: "", stderr: "unknown" }
  }
  const $ = {
    plugin: { root: dir, name: "fos-skills" },
    process: {
      run: async (argv: string[]) => {
        calls.push(argv)
        return answer(argv)
      },
    },
    fs: { read: async () => manifest("1.5.0") },
    prompt: {
      fill: async ({ text }: { text: string }) => {
        fills.push(text)
      },
    },
    ui: {
      toast: (text: string) => {
        toasts.push(text)
      },
      invalidate: () => {},
    },
  }
  const pulled = () => calls.some((argv) => argv[3] === "pull")
  return { $, calls, fills, toasts, pulled }
}

for (const name of Object.keys(STATES)) {
  test("directory 설치본 " + name + ": " + (name === "success" ? "main 을 fast-forward 로 받고 /reload-plugins 를 채운다" : "받지 않고 이유를 알린다"), async () => {
    const host = fakeHost(DIR, STATES[name])
    await updatePlugin(host.$, { kind: "directory", version: "1.4.0", dir: DIR, commit: "old" } as never)
    if (name === "success") {
      assert.ok(
        host.calls.some((argv) => argv.join(" ") === `git -C ${DIR} pull --ff-only origin main`),
        JSON.stringify(host.calls),
      )
      assert.deepEqual(host.fills, ["/reload-plugins"])
    } else {
      assert.equal(host.pulled(), false)
      assert.deepEqual(host.fills, [])
      assert.match(host.toasts.at(-1) || "", REFUSAL[name])
    }
  })
}

test("등록된 폴더를 --plugin-dir 로 읽어도 directory 이고, 변경이 있으면 받지 않는다", async () => {
  const known = { market: { source: { source: "directory", path: DIR } } }
  const install = installOf(DIR, null, { version: "1.4.0" }, "fos-skills", known)
  assert.equal(install?.kind, "directory")
  const host = fakeHost(DIR, STATES.dirty)
  await updatePlugin(host.$, install as never)
  assert.equal(host.pulled(), false)
  assert.deepEqual(host.fills, [])
  assert.match(host.toasts.at(-1) || "", /고치는 중인 파일/)
})

// 폴더를 받았지만 HEAD 가 그대로인 경우. 확인하는 사이 다른 곳에서 이미 받았거나 처음부터 최신이다
test("directory 설치본을 받았는데 커밋이 그대로면 받은 것이 없다고 알리고 /reload-plugins 를 채우지 않는다", async () => {
  for (const [head, filled] of [
    ["old", false],
    ["new", true],
  ] as const) {
    const host = fakeHost(DIR, CLEAN)
    const run = host.$.process.run
    host.$.process.run = async (argv: string[]) => (argv.slice(3).join(" ") === "rev-parse HEAD" ? { exitCode: 0, stdout: head + "\n", stderr: "" } : run(argv))
    const $ = {
      ...host.$,
      fs: { read: async (path: string) => (path.endsWith("known_marketplaces.json") ? JSON.stringify({ m: { source: { source: "directory", path: DIR } } }) : manifest("1.5.0")) },
    }
    const answer = $.process.run
    $.process = { run: async (argv: string[]) => (argv[0] === "sh" ? { exitCode: 0, stdout: "/home/me/.claude", stderr: "" } : answer(argv)) }
    await updatePlugin($, { kind: "directory", version: "1.5.0", dir: DIR, commit: "old" } as never)
    assert.equal(host.pulled(), true)
    assert.deepEqual(host.fills, filled ? ["/reload-plugins"] : [], head)
    assert.match(host.toasts.at(-1) || "", filled ? /갱신했어요/ : /새로 받은 버전이 없어요/)
  }
})
