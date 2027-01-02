#!/usr/bin/env node
// 문서의 /board 사진 두 장을 이 작업 트리의 보드로 다시 찍는다. docs/images/board.png 와 extensions/work-board/working-indicator.png 다.
// 임시 폴더의 예시 저장소에서 실제 Claude Code 를 띄운다. 실제 홈 폴더, API 키, Orca, GitHub 는 쓰지 않는다. 두 장면을 동시에 띄운다.
//
// 필요한 것: claude, python3(가상 터미널), npm(xterm.js 를 임시 폴더에 받는다), Chrome, D2Coding 글꼴. CI 에서는 돌리지 않는다.
// 사용: node scripts/docs/render-board-shots.ts [--out 폴더] [--cols 칸] [--full | --look | --sync] [--ready-text TEXT] [--plugin 폴더] [--claude 경로] [--chrome 경로]
//   --out     사진을 문서 자리 대신 이 폴더에 board.png, working-indicator.png 로 쓰고 화면 글자를 같은 이름의 .txt 로 남긴다
//   --cols    터미널 칸 수(기본 174). 좁은 창을 볼 때 줄인다. 문서 사진이 바뀌지 않게 --out 과 함께만 받는다
//   --full    문서 사진 대신 모든 경우를 담은 긴 화면 한 장을 full.png 로 찍는다. 화면을 고치기 전후를 비교할 때 --out 과 함께 쓴다
//   --look    「지금 볼 것」 의 세 경우를 look-ask.png(할 일이 있음), look-none.png(없음), look-stuck.png(오래 막힌 것이 있음)로 찍는다. --out 과 함께 쓴다
//   --ready-text  --full 또는 --look 비교 사진에서 「작업 중」 대신 확인할 문구. 예: --ready-text "결정 필요 확인 불가"
//   --sync    단축키 줄과 상태 동기화 줄의 네 경우를 sync-idle.png(평소), sync-running.png(도는 중), sync-compare.png(대조 중), sync-fail.png(실패)로 찍는다. --out 과 함께 쓴다
//   --plugin  이 작업 트리 대신 그 폴더의 보드를 그린다. 지난 버전을 git archive 로 푼 폴더를 준다. --out 과 함께만 받는다
//   --claude  claude 실행 파일(기본은 PATH 의 claude)
//   --chrome  Chrome 실행 파일(기본은 macOS 의 Google Chrome)
// 출력: 쓴 사진의 경로를 한 줄에 하나씩.
// 종료 코드: 0 찍었다, 1 찍지 못했다(이유는 stderr. 이미 있던 사진은 그 장면을 다 그린 뒤에만 바뀐다), 2 사용법 오류

import { accessSync, constants, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, delimiter, join, relative, resolve } from "node:path"
import { parseArgs } from "node:util"
import { isMain } from "../../modules/kit/is-main.ts"
import { capture } from "./board-shot/capture.ts"
import type { Scene } from "./board-shot/demo.ts"
import { LOOK_SCENES } from "./board-shot/demo-look.ts"
import { SYNC_SCENES } from "./board-shot/demo-sync.ts"
import { draw, fetchXterm } from "./board-shot/draw.ts"

const ROOT = join(import.meta.dirname, "..", "..")
const USAGE = "usage: render-board-shots.ts [-h] [--out DIR] [--cols N] [--full | --look | --sync] [--ready-text TEXT] [--plugin DIR] [--claude CLAUDE] [--chrome CHROME]"
const COLS = 174
const ROWS = 90
const FULL_ROWS = 170 // 긴 화면이 스크롤 없이 모두 보이는 줄 수
const SHOTS: { scene: Scene; path: string }[] = [
  { scene: "overview", path: "docs/images/board.png" },
  { scene: "progress", path: "extensions/work-board/working-indicator.png" },
]

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export async function main(argv: string[]): Promise<number> {
  const usageError = (message: string) => {
    process.stderr.write(`${USAGE}\nrender-board-shots.ts: error: ${message}\n`)
    return 2
  }
  let values
  try {
    ;({ values } = parseArgs({
      args: argv,
      options: {
        help: { type: "boolean", short: "h" },
        out: { type: "string" },
        cols: { type: "string" },
        full: { type: "boolean" },
        look: { type: "boolean" },
        "ready-text": { type: "string" },
        sync: { type: "boolean" },
        plugin: { type: "string" },
        claude: { type: "string" },
        chrome: { type: "string", default: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
      },
      allowPositionals: false,
    }))
  } catch (error) {
    return usageError((error as Error).message)
  }
  if (values.help) {
    process.stdout.write(`${USAGE}\n\n문서의 /board 사진을 다시 찍는다. 자세한 것은 이 파일의 머리 주석에 있다.\n`)
    return 0
  }
  const cols = Number(values.cols ?? COLS)
  if (!Number.isInteger(cols) || cols < 100) return usageError("--cols 는 100 이상의 정수다. 더 좁으면 창이 대화 옆에 붙지 않는다")
  if (values.out === "") return usageError("--out 에 폴더를 준다")
  if (values.cols !== undefined && !values.out) return usageError("--cols 는 --out 과 함께 준다")
  if ((values.full || values.look || values.sync || values.plugin !== undefined) && !values.out) return usageError("--full, --look, --sync, --plugin 은 --out 과 함께 준다")
  if ([values.full, values.look, values.sync].filter(Boolean).length > 1) return usageError("--full, --look, --sync 는 하나만 준다")
  const readyText = values["ready-text"]
  if (readyText !== undefined) {
    if (!values.full && !values.look) return usageError("--ready-text 는 --full 또는 --look 과 함께 준다")
    if (!readyText.trim()) return usageError("--ready-text 에 빈 문구를 줄 수 없다")
  }
  const claude =
    values.claude ??
    (process.env.PATH ?? "")
      .split(delimiter)
      .map((dir) => join(dir, "claude"))
      .find(executable)
  if (!claude || !executable(claude)) return usageError("claude 실행 파일을 찾지 못했다. --claude 로 준다")
  if (!executable(values.chrome)) return usageError("Chrome 을 찾지 못했다. --chrome 으로 준다")

  const base = realpathSync(mkdtempSync(join(tmpdir(), "board-shots-")))
  try {
    fetchXterm(join(base, "vendor"))
    if (values.out) mkdirSync(values.out, { recursive: true })
    const size = { cols, rows: values.full || values.look ? FULL_ROWS : ROWS }
    const plugin = values.plugin ? realpathSync(values.plugin) : ROOT
    const compared: Scene[] = values.full ? ["full"] : values.look ? [...LOOK_SCENES] : values.sync ? [...SYNC_SCENES] : []
    const shots = compared.length > 0 ? compared.map((scene) => ({ scene, path: `${scene}.png` })) : SHOTS
    // 한쪽이 실패해도 다른 쪽이 끝나기를 기다린다. 먼저 나가면 쓰는 중인 임시 폴더를 지우게 된다
    const results = await Promise.allSettled(
      shots.map(async ({ scene, path }) => {
        const ansi = await capture(base, scene, plugin, realpathSync(claude), size)
        const output = values.out ? resolve(values.out, basename(path)) : join(ROOT, path)
        const text = await draw(base, scene, ansi, size, values.chrome, output, readyText)
        if (values.out) writeFileSync(output.replace(/\.png$/, ".txt"), `${text}\n`)
        process.stdout.write(`${values.out ? output : relative(ROOT, output)}\n`)
      }),
    )
    const failed = results.find((result) => result.status === "rejected")
    if (failed) throw failed.reason
    return 0
  } catch (error) {
    process.stderr.write(`render-board-shots: ${(error as Error).message}\n`)
    return 1
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  }
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = await main(process.argv.slice(2))
