// 예시 저장소에서 실제 Claude Code 를 가상 터미널로 띄워 /board 를 열고 터미널 출력(ANSI)을 그대로 돌려준다.
// 실제 홈 폴더, API 키, Orca 를 쓰지 않는다. 환경 변수는 아래에서 만든 것만 넘기고, gh, orca, curl 과 git 의 원격 조회는 PATH 맨 앞의 가짜가 받는다.

import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, writeFileSync } from "node:fs"
import { delimiter, dirname, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { spawnSync } from "../../lib/spawn.ts"
import { type DemoPaths, type Scene, writeDemo } from "./demo.ts"

export type Size = { cols: number; rows: number }

// 형식만 맞춘 가짜 키다. 로그인 화면을 건너뛰는 데만 쓴다
const FAKE_KEY = "sk-ant-demo-not-a-real-key-000000000000"
// 처음 뜰 때, 키 하나를 누른 뒤, 보드가 조회를 마칠 때까지 기다리는 시간
const START_MS = 8_000
const KEY_MS = 3_000
const BOARD_MS = 15_000
// 폴더 신뢰 확인에서 허용을 고르고 보드를 연다
const KEYS = ["\x1b[B", "\r", "/board", "\r"]
// progress 장면은 두 항목을 펼쳐 찍는다. 창으로 포커스를 옮겨(ctrl+x, tab) 둘째 항목의 「자세히」, 첫 항목의 「자세히」 를 누르고 입력란으로 돌아온다
// 펼치면 그 아래에 버튼이 늘어서 아래 항목부터 누른다. 앞의 버튼은 「나머지 PR」 과 항목 제목이다
const FOLD_KEY_MS = 700
// sync-running 장면은 창으로 포커스를 옮겨 u 를 누르고 입력란으로 돌아온다
const FOLD_KEYS: Partial<Record<Scene, string[]>> = {
  progress: ["\x18", "\t", "\t", "\t", "\t", "\t", "\t", "\r", "\x1b[Z", "\x1b[Z", "\r", "\x18", "\t"],
  "sync-running": ["\x18", "\t", "u", "\x18", "\t"],
}

export function demoEnv(home: string, demo: DemoPaths): NodeJS.ProcessEnv {
  return {
    HOME: home,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    ANTHROPIC_API_KEY: FAKE_KEY,
    USER: "demo",
    SHELL: "/bin/zsh",
    TZ: "Asia/Seoul",
    PATH: [demo.bin, dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
    LANG: "ko_KR.UTF-8",
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    FORCE_HYPERLINK: "1",
    TMPDIR: home,
    DEMO_FIXTURE: demo.fixture,
    ORCH_MACHINE_DIR: join(demo.repo, "..", "machine"),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
  }
}

// start 는 자식을 띄운다. 이 함수의 테스트만 가짜 자식을 준다
export async function capture(base: string, scene: Scene, pluginDir: string, claude: string, size: Size, start: typeof spawn = spawn): Promise<Buffer> {
  const head = spawnSync("git", ["-C", pluginDir, "rev-parse", "HEAD"], { encoding: "utf8" })
  if (head.status !== 0) throw new Error(`작업 트리의 커밋을 읽지 못했다: ${head.error?.message ?? head.stderr}`)
  // 머지 큐 차례 기록은 그 pid 의 명령줄에 merge_queue. 가 있어야 읽힌다. 아무 일도 하지 않는 프로세스를 하나 둔다
  const queue = start(process.execPath, ["-e", "setTimeout(() => {}, 600000)", "merge_queue.demo"], { stdio: "ignore" })
  // 파일을 더 열 수 없으면(EMFILE) spawn 은 던지지 않고 pid 와 파이프가 없는 자식을 돌려준 뒤 error 를 낸다. 받는 곳이 없으면 이 프로세스가 죽는다
  if (queue.pid === undefined) {
    const [error] = await once(queue, "error")
    throw new Error(`머지 큐 차례로 보일 프로세스를 띄우지 못했다: ${error.message}`)
  }
  try {
    const demo = writeDemo(join(base, scene), scene, queue.pid, head.stdout.trim())
    const home = join(base, `${scene}-home`) // 두 장면을 동시에 찍으므로 나눈다
    const env = demoEnv(home, demo)
    mkdirSync(join(home, ".claude"), { recursive: true })
    const settings = { hasCompletedOnboarding: true, theme: "dark", customApiKeyResponses: { approved: [FAKE_KEY.slice(-20)], rejected: [] } }
    writeFileSync(join(home, ".claude", ".claude.json"), JSON.stringify(settings))
    const bridge = join(import.meta.dirname, "pty_bridge.py")
    const terminal = start("python3", [bridge, String(size.cols), String(size.rows), claude, "--plugin-dir", pluginDir], { cwd: demo.repo, env, stdio: ["pipe", "pipe", "inherit"] })
    const closed = new Promise<string>((done) => {
      terminal.on("error", (error) => done(error.message))
      terminal.on("close", (code) => done(`종료 코드 ${code}`))
    })
    if (terminal.pid === undefined) throw new Error(`Claude Code 가 화면을 찍기 전에 끝났다: ${await closed}`)
    const chunks: Buffer[] = []
    terminal.stdin.on("error", () => {}) // 먼저 끝난 이유는 closed 로 알린다
    terminal.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk)
      // 터미널 종류를 묻는 질의에 답해야 다음 화면을 그린다
      if (chunk.includes("\x1b[c")) terminal.stdin.write("\x1b[?62;22c")
    })
    const wait = async (ms: number) => {
      const ended = await Promise.race([closed, sleep(ms, null)])
      if (ended !== null) throw new Error(`Claude Code 가 화면을 찍기 전에 끝났다: ${ended}`)
    }
    try {
      await wait(START_MS)
      for (const key of KEYS) {
        terminal.stdin.write(key)
        await wait(KEY_MS)
      }
      await wait(BOARD_MS)
      for (const key of FOLD_KEYS[scene] ?? []) {
        terminal.stdin.write(key)
        await wait(FOLD_KEY_MS)
      }
      return Buffer.concat(chunks)
    } finally {
      // 입력을 닫으면 pty_bridge.py 가 Claude Code 를 끝낸다
      terminal.stdin.end()
      await closed
    }
  } finally {
    queue.kill()
  }
}
