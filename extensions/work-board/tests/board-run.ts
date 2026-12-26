// board.ts 를 부르는 테스트의 공용 도우미. 프로세스를 띄우지 않고 board-main-run.ts 의 runIn(board.ts 의 main)을 부른다.
// 종료 코드와 stdout, stderr 는 프로세스로 띄운 결과와 같은 꼴이다. env 는 main 이 읽는 값(BOARD_LOCK_WAIT_MS)만 넘기면 된다
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { runIn } from "./board-main-run.ts"

export const BOARD = fileURLToPath(new URL("../bin/board.ts", import.meta.url))
export type Result = { code: number | null; stdout: string; stderr: string }

export function tempBoard(): { dir: string; file: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "board-test-"))
  return { dir, file: join(dir, "board.json"), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

export function run(file: string, args: string[], env: Record<string, string> = {}): Result {
  return runIn(file, args, env)
}

export function write(file: string, ...items: Record<string, unknown>[]): void {
  writeFileSync(file, JSON.stringify({ items }))
}

export function item(file: string, id: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, "utf8")).items.find((row: Record<string, unknown>) => row.id === id)
}
