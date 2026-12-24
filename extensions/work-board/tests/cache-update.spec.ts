// 마켓플레이스 캐시 설치본의 갱신이 실제로 새 설치본을 받았는지 가리는 것을 본다. 프로세스를 띄우지 않는다.
// `claude plugin update` 는 마켓플레이스 사본이 낡았으면 받은 것이 없어도 종료 코드 0 으로 끝난다. 그래서 갱신한 뒤의 설치 기록을 읽는다.
//
// 실행: node --test extensions/work-board/tests/cache-update.spec.ts

import assert from "node:assert/strict"
import { test } from "node:test"
import { updatePlugin } from "../hooks/register.js"

const CONFIG = "/home/me/.claude"
const KEY = "fos-skills@fos-skills"
const cache = (version: string) => CONFIG + "/plugins/cache/fos-skills/fos-skills/" + version
const INSTALL = { kind: "cache", version: "1.4.0", commit: "old", scope: "user", projectPath: "", key: KEY }

// recorded 는 갱신이 끝난 뒤 설치 기록에 적힌 version 이다. null 이면 기록을 읽지 못한다
async function update(recorded: string | null) {
  const fills: string[] = []
  const toasts: string[] = []
  const argvs: string[][] = []
  const $ = {
    plugin: { root: cache("1.4.0"), name: "fos-skills" },
    process: {
      run: async (argv: string[]) => {
        argvs.push(argv)
        return { exitCode: 0, stdout: "already at the latest version", stderr: "" }
      },
    },
    fs: {
      read: async (path: string) => {
        if (recorded === null || !path.endsWith("/plugins/installed_plugins.json")) throw new Error("없음")
        return JSON.stringify({ plugins: { [KEY]: [{ scope: "user", installPath: cache(recorded), version: recorded }] } })
      },
    },
    prompt: { fill: async ({ text }: { text: string }) => void fills.push(text) },
    ui: { toast: (text: string) => void toasts.push(text), invalidate: () => {} },
  }
  await updatePlugin($, INSTALL as never)
  assert.deepEqual(argvs[0], ["claude", "plugin", "update", KEY, "--scope", "user"])
  return { fills, toast: toasts.at(-1) || "" }
}

test("갱신이 끝나도 설치 기록의 version 이 그대로면 받은 것이 없다고 알리고 입력란을 채우지 않는다", async () => {
  const done = await update("1.4.0")
  assert.deepEqual(done.fills, [])
  assert.match(done.toast, /새로 받은 버전이 없어요/)
})

test("설치 기록이 새 version 이거나 읽지 못하면 /reload-plugins 를 채운다", async () => {
  for (const recorded of ["1.5.0", null]) {
    const done = await update(recorded)
    assert.deepEqual(done.fills, ["/reload-plugins"], String(recorded))
    assert.match(done.toast, /갱신했어요/)
  }
})
