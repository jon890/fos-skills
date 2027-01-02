// 터미널 출력(ANSI)을 xterm.js 로 그리고 보드 창의 필요한 줄만 잘라 PNG 로 찍는다. 글자와 색은 출력 그대로다.

import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { spawnSync } from "../../lib/spawn.ts"
import type { Size } from "./capture.ts"
import type { Scene } from "./demo.ts"

const FONT = "D2Coding"
const FONT_PX = 15
const PAD = 12
const CHROME_MS = 60_000
// 저장소 의존성에 넣지 않고 찍을 때만 임시 폴더에 받는다. 버전과 해시를 고정한다
const PACKAGES = [
  { name: "xterm", version: "6.0.0", integrity: "sha512-TQwDdQGtwwDt+2cgKDLn0IRaSxYu1tSUjgKarSDkUM0ZNiSRXFpjxEsvc/Zgc5kq5omJ+V0a8/kIM2WD3sMOYg==" },
  { name: "addon-unicode11", version: "0.9.0", integrity: "sha512-FxDnYcyuXhNl+XSqGZL/t0U9eiNb/q3EWT5rYkQT/zuig8Gz/VagnQANKHdDWFM2lTMk9ly0EFQxxxtZUoRetw==" },
  { name: "addon-webgl", version: "0.19.0", integrity: "sha512-b3fMOsyLVuCeNJWxolACEUED0vm7qC0cy4wRvf3oURSzDTYVQiGPhTnhWZwIHdvC48Y+oLhvYXnY4XDXPoJo6A==" },
]

export type Dump = { w: number; h: number; font: boolean; lines: string[] }
export type Crop = { top: number; end: number; left: number; right: number }

function run(command: string, args: string[], timeout: number): string {
  const done = spawnSync(command, args, { encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024 })
  if (done.error || done.status !== 0) throw new Error(`${command} 가 실패했다: ${done.error?.message ?? (done.stderr.trim() || `종료 코드 ${done.status ?? done.signal}`)}`)
  return done.stdout
}

// macOS 의 Chrome 은 결과를 다 쓴 뒤 닫히다가 실패 코드로 끝날 때가 있다. 종료 코드 대신 부르는 쪽이 결과물을 검사한다
function runChrome(chrome: string, args: string[]): Promise<string> {
  return new Promise((done) => execFile(chrome, args, { encoding: "utf8", timeout: CHROME_MS, maxBuffer: 64 * 1024 * 1024 }, (_error, stdout) => done(stdout)))
}

// 끝까지 쓴 PNG 이고 크기가 맞는가
export function completePng(file: Buffer, width: number, height: number): boolean {
  return (
    file.length > 32 &&
    file.toString("latin1", 1, 4) === "PNG" &&
    file.readUInt32BE(16) === width &&
    file.readUInt32BE(20) === height &&
    file.toString("latin1", file.length - 8, file.length - 4) === "IEND"
  )
}

export function fetchXterm(vendor: string): void {
  mkdirSync(vendor, { recursive: true })
  run("npm", ["pack", ...PACKAGES.map(({ name, version }) => `@xterm/${name}@${version}`), "--ignore-scripts", "--silent", "--pack-destination", vendor], 120_000)
  for (const { name, version, integrity } of PACKAGES) {
    const into = join(vendor, name)
    mkdirSync(into)
    const file = join(vendor, `xterm-${name}-${version}.tgz`)
    const got = `sha512-${createHash("sha512").update(readFileSync(file)).digest("base64")}`
    if (got !== integrity) throw new Error(`@xterm/${name}@${version} 의 해시가 고정한 값과 다르다: ${got}`)
    run("tar", ["-xzf", file, "-C", into], 60_000)
  }
}

// 터미널에서 두 칸을 차지하는 글자를 두 칸으로 센다. 보드에 나오는 한글, 한자, 전각 기호만 본다
export function cellWidth(text: string): number {
  return [...text].reduce((sum, char) => sum + (/[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/.test(char) ? 2 : 1), 0)
}

// 보드 창에서 자를 자리. overview 와 sync-* 는 지금 볼 것 상자부터 맨 아래 단축키 줄까지, progress 는 진행 중 상자의 위 테두리부터 아래 테두리까지다.
// 대화와 창을 나누는 첫 세로줄 다음 칸이 왼쪽 끝이다. 창이나 상자를 찾지 못하면 오류를 낸다
// full 과 look-* 은 고치기 전 화면에도 쓰므로 상자 이름을 보지 않고 창에서 글자가 있는 줄을 모두 담는다
export function cropOf(lines: string[], scene: Scene, readyText?: string): Crop {
  const pane = lines.map((text) => (text.includes("│") ? text.slice(text.indexOf("│") + 1) : ""))
  if (scene === "full" || scene.startsWith("look-")) {
    const marker = readyText ?? "작업 중"
    if (!marker.trim() || !pane.some((text) => text.includes(marker))) {
      if (readyText !== undefined) throw new Error(`촬영 대기 시간이 끝났지만 보드에 「${marker}」 문구가 없다`)
      throw new Error("보드가 worker 조회를 마치기 전에 찍혔다. 다시 돌린다")
    }
    const written = (text: string) => text.trim() !== ""
    const top = pane.findIndex(written)
    const end = pane.findLastIndex(written)
    const line = lines[top]
    const left = cellWidth(line.slice(0, line.indexOf("│"))) + 1
    return { top, end, left, right: left + Math.max(...pane.map((text) => cellWidth(text.trimEnd()))) }
  }
  const whole = scene !== "progress"
  const box = pane.findIndex((text) => /│ 진행 중 {2}\d/.test(text)) // 수 한 줄의 「진행 중 2」 와 가린다
  if (box < 0) throw new Error("화면에 보드의 진행 중 칸이 없다")
  // worker 와 터미널 조회가 끝나야 붙는 표시다. 「터미널 이동」 은 펼친 항목에만 있다
  const ready = whole ? ["작업 중"] : ["작업 중", "터미널 이동"]
  if (!ready.every((word) => pane.some((text) => text.includes(word)))) throw new Error("보드가 worker 조회를 마치기 전에 찍혔다. 다시 돌린다")
  let top = whole ? pane.findIndex((text) => text.includes("지금 볼 것")) : box
  if (top < 0) throw new Error("화면에 지금 볼 것 상자가 없다")
  while (top >= 0 && !pane[top].includes("╭")) top -= 1
  const bottom = pane.findIndex((text, at) => at > box && text.includes("╰"))
  const end = whole ? pane.findLastIndex((text) => text.includes("작성자: ")) : bottom
  if (top < 0 || bottom < 0 || end < bottom) throw new Error("진행 중 칸의 테두리나 단축키 줄이 화면 밖으로 잘렸다. 줄 수를 늘린다")
  const left = cellWidth(lines[box].slice(0, lines[box].indexOf("│"))) + 1
  return { top, end, left, right: left + cellWidth(pane[bottom].trimEnd()) }
}

function pageOf(ansi: Buffer, vendor: string, size: Size): string {
  const file = (name: string, path: string) => `file://${join(vendor, name, "package", path)}`
  const theme = {
    background: "#1e1e1e",
    foreground: "#d4d4d4",
    black: "#1e1e1e",
    red: "#f14c4c",
    green: "#23d18b",
    yellow: "#e5c04b",
    blue: "#5aa9f8",
    magenta: "#d670d6",
    cyan: "#29b8db",
    white: "#d4d4d4",
    brightBlack: "#7f7f7f",
  }
  const options = { ...size, fontFamily: FONT, fontSize: FONT_PX, lineHeight: 1, scrollback: 0, allowProposedApi: true, cursorInactiveStyle: "none", minimumContrastRatio: 1, theme }
  return `<!doctype html><meta charset=utf8><link rel=stylesheet href="${file("xterm", "css/xterm.css")}">
<style>html,body{margin:0;background:#262626;overflow:hidden}.xterm-viewport{overflow:hidden!important}</style><div id=t></div>
<script src="${file("xterm", "lib/xterm.js")}"></script><script src="${file("addon-unicode11", "lib/addon-unicode11.js")}"></script><script src="${file("addon-webgl", "lib/addon-webgl.js")}"></script>
<script>
const term = new Terminal(${JSON.stringify(options)})
term.loadAddon(new Unicode11Addon.Unicode11Addon()); term.unicode.activeVersion = "11"
term.open(document.getElementById("t"))
term.loadAddon(new WebglAddon.WebglAddon(true))
const pen = document.createElement("canvas").getContext("2d")
const widthIn = (family) => { pen.font = "100px " + family; return pen.measureText("iiiiWWWW").width }
const font = ["serif", "sans-serif"].every((other) => widthIn("${FONT}, " + other) !== widthIn(other))
term.write(Uint8Array.from(atob("${ansi.toString("base64")}"), (c) => c.charCodeAt(0)), () => {
  const buffer = term.buffer.active, lines = []
  for (let i = 0; i < term.rows; i++) lines.push(buffer.getLine(buffer.viewportY + i).translateToString(true))
  const { width: w, height: h } = document.querySelector(".xterm-screen").getBoundingClientRect()
  const dump = document.createElement("pre"); dump.id = "dump"; dump.hidden = true
  dump.textContent = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify({ w, h, font, lines })))); document.body.append(dump)
})
</script>`
}

// base 아래에 중간 파일을 두고 PNG 를 output 에 쓴다. 찍은 창의 글자를 돌려준다
export async function draw(base: string, scene: Scene, ansi: Buffer, size: Size, chrome: string, output: string, readyText?: string, runBrowser = runChrome): Promise<string> {
  const vendor = join(base, "vendor")
  const page = join(base, `${scene}.html`)
  const html = pageOf(ansi, vendor, size)
  writeFileSync(page, html)
  // 쓰던 Chrome 프로필을 건드리지 않게 장면마다 임시 프로필로 연다
  const flags = [
    "--headless",
    "--allow-file-access-from-files",
    "--hide-scrollbars",
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    "--virtual-time-budget=8000",
    "--no-first-run",
    "--force-device-scale-factor=2",
    `--user-data-dir=${join(base, `${scene}-chrome`)}`,
  ]
  const dom = await runBrowser(chrome, [...flags, "--window-size=3000,3000", "--dump-dom", `file://${page}`])
  const found = /<pre id="dump" hidden="">([^<]*)<\/pre>/.exec(dom)
  if (!found) throw new Error("Chrome 이 터미널 화면을 그리지 못했다")
  const dump = JSON.parse(Buffer.from(found[1], "base64").toString("utf8")) as Dump
  if (!dump.font) throw new Error(`글꼴 ${FONT} 이 설치돼 있지 않다. 다른 글꼴로 그리면 칸이 어긋난다`)
  const crop = cropOf(dump.lines, scene, readyText)
  const cell = dump.w / size.cols
  const row = dump.h / size.rows
  const width = Math.round((crop.right - crop.left) * cell + 2 * PAD)
  const height = Math.round((crop.end - crop.top + 1) * row + 2 * PAD)
  const inset = [crop.top * row, dump.w - crop.right * cell, dump.h - (crop.end + 1) * row, crop.left * cell].map((px) => `${px}px`).join(" ")
  const style = `<style>#t{position:absolute;left:${PAD - crop.left * cell}px;top:${PAD - crop.top * row}px;clip-path:inset(${inset})}</style>`
  const cropped = join(base, `${scene}-crop.html`)
  writeFileSync(
    cropped,
    html.replace("<div id=t>", () => `${style}<div id=t>`),
  )
  const shot = join(base, `${scene}.png`)
  await runBrowser(chrome, [...flags, `--window-size=${width},${height}`, `--screenshot=${shot}`, `file://${cropped}`])
  const image = existsSync(shot) ? readFileSync(shot) : Buffer.alloc(0)
  if (!completePng(image, width * 2, height * 2)) throw new Error("Chrome 이 사진을 끝까지 쓰지 못했다")
  writeFileSync(output, image)
  return dump.lines
    .slice(crop.top, crop.end + 1)
    .map((text) => text.slice(text.indexOf("│") + 1).trimEnd())
    .join("\n")
}
