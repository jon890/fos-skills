// 셸 연결(lib/session.ts)의 상대편인 가짜 리눅스 서버. 프로세스를 띄우지 않고 메모리의 파일과 이미지로 명령에 답한다.
//
// 연결에 쓴 줄을 낱말로 풀어 명령 하나씩 답하고, 실제 셸처럼 표준 출력과 표준 오류에 끝 표시를 낸다.
// 아는 명령만 답한다. 모르는 명령은 127 이다. 셸 문법과 실제 명령의 동작은 여기서 확인하지 않는다(설계의 검증 전략).

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Sandbox, write, type Result } from "./helpers.ts"
import { overlayMarkdown } from "./server-samples.ts"
import type { Host, Pipe } from "../scripts/io.ts"
import type { Json } from "../scripts/lib/server_config.ts"

export type Reply = { code?: number; stdout?: string; stderr?: string; hang?: boolean; drop?: boolean }
export type Image = { id: string; tags: string[]; digests?: string[]; created?: string; lastTag?: string; size?: number }

export const ID = (c: string): string => `sha256:${c.repeat(64)}`
export const NOW = Date.parse("2026-12-24T12:00:00Z") / 1000
export const KEY_A = `ssh-ed25519 ${"A".repeat(60)}`
export const KEY_B = `ssh-ed25519 ${"B".repeat(60)}`
const OLD = "2026-01-01T00:00:00Z"
const NO_TIME = "0001-01-01T00:00:00Z"

const unquote = (word: string): string => word.replace(/'((?:[^']|'\\'')*)'/g, (_, inner: string) => inner.replace(/'\\''/g, "'"))

export class FakeServer {
  os = "Linux"
  hostname = "web-1"
  uid = 1000
  user = "example-user"
  home = "/home/example-user"
  machineId = "m-1"
  hostKeys = `${KEY_A} root@web-1\n`
  node: string | null = null
  zone = "+0000"
  tools = new Set(["docker", "npm", "journalctl", "timeout", "nice", "flock"])
  // 절대 경로와 내용. 폴더는 경로에서 짐작한다
  files = new Map<string, string>()
  images: Image[] = []
  // 컨테이너가 쓰는 이미지 ID
  used: string[] = []
  dockerInfo: Json = { ServerVersion: "27", DriverStatus: [] }
  dockerHost = "unix:///var/run/docker.sock"
  events: Json[] = []
  // 링크와 가리키는 실제 경로
  links = new Map<string, string>()
  snaps = "Name Version Rev Tracking Publisher Notes\n"
  // 도구가 답하는 캐시 자리. null 이면 옮기지 않은 것이다
  npmCache: string | null = null
  pnpmStore: string | null = null
  pnpmCache: string | null = null
  // 다른 사용자의 홈에 있는 snap 데이터(server_survey.ts 의 SNAP_HOMES 의 출력)
  snapHomes = ""
  // 접속하지 못하거나 잠금을 얻지 못할 때의 종료 코드
  refuse: number | null = null
  lockRefuse: number | null = null
  // 기록. opened 는 연결마다 [명령, 인자...], ran 은 돌린 명령이다
  opened: string[][] = []
  ran: string[][] = []
  // 명령보다 먼저 답한다. null 이면 원래 답이다
  before: (argv: string[]) => Reply | null = () => null

  text = (needle: string): string[] => this.ran.map((a) => a.join(" ")).filter((l) => l.includes(needle))

  readonly pipe: Host["pipe"] = (command, args): Pipe => {
    this.opened.push([command, ...args])
    let out: (b: Buffer) => void = () => {}
    let err: (b: Buffer) => void = () => {}
    let exit: (code: number | null, error: Error | null) => void = () => {}
    let closed = false
    const close = (code: number) => {
      if (closed) return
      closed = true
      queueMicrotask(() => exit(code, null))
    }
    const locked = args.at(-1)!.includes("flock ")
    // 설정의 잠금은 연결을 열 때 그 파일이 있어야 잡힌다
    const deployLock = locked && args.at(-1)!.includes("flock -E 75") && [...this.files.keys()].some((f) => args.at(-1)!.includes(f))
    const refused = this.refuse ?? (locked ? this.lockRefuse : null)
    return {
      write: (line) => {
        if (closed) return
        if (refused !== null) return close(refused)
        const [command_, mark] = [line.slice(0, line.indexOf(" </dev/null; ")), /mc-[0-9a-f]+-\d+/.exec(line)![0]]
        const argv = (command_.match(/(?:'(?:[^']|'\\'')*'|\\')+/g) ?? []).map(unquote)
        this.ran.push(argv)
        const r = this.before(argv) ?? (argv[2]?.includes("DEPLOY_LOCK") ? { stdout: deployLock ? "1" : "" } : this.answer(argv))
        if (r.hang) return
        if (r.drop) return close(255)
        queueMicrotask(() => {
          out(Buffer.from(`${r.stdout ?? ""}\n${mark} ${r.code ?? 0}\n`))
          err(Buffer.from(`${r.stderr ?? ""}\n${mark}\n`))
        })
      },
      end: () => close(0),
      kill: () => close(137),
      onStdout: (fn) => {
        out = fn
      },
      onStderr: (fn) => {
        err = fn
      },
      onExit: (fn) => {
        exit = fn
      },
    }
  }

  private isDir(path: string): boolean {
    return [...this.files.keys()].some((f) => f.startsWith(`${path}/`))
  }
  private exists(path: string): boolean {
    return this.files.has(path) || this.isDir(path)
  }
  private sizeKb(path: string): number {
    return [...this.files].filter(([f]) => f === path || f.startsWith(`${path}/`)).reduce((n, [, text]) => n + text.length, 0)
  }

  private answer(argv: string[]): Reply {
    const [cmd, ...a] = argv
    const last = argv.at(-1)!
    if (cmd === "timeout" || cmd === "nice") return this.answer(cmd === "timeout" ? a.slice(1) : a.slice(2))
    if (cmd === "export") return {}
    if (cmd === "uname") return { stdout: a[0] === "-s" ? this.os : this.hostname }
    if (cmd === "id") return { stdout: `${a[0] === "-un" ? this.user : this.uid}\n` }
    if (cmd === "date") return { stdout: a[0] === "+%s" ? `${NOW}\n` : `${NOW} ${this.zone}\n` }
    if (cmd === "node") return this.node ? { stdout: `${this.node}\n` } : { code: 127 }
    if (cmd === "flock") return { code: this.tools.has("flock") ? 0 : 1 }
    if (cmd === "sh") return this.shell(a[1], last)
    if (cmd === "cat" && last === "/proc/meminfo") return { stdout: "MemTotal: 8000 kB\nMemAvailable: 2000 kB\nSwapTotal: 4000 kB\nSwapFree: 1000 kB\n" }
    if (cmd === "cat") return last === "/etc/machine-id" ? { stdout: `${this.machineId}\n` } : this.files.has(last) ? { stdout: this.files.get(last) } : { code: 1, stderr: "No such file" }
    if (cmd === "readlink") return { stdout: `${this.links.get(last) ?? last}\n` }
    if (cmd === "test") return { code: (a[0] === "-d" ? this.isDir(last) || last === "/" : this.exists(last)) ? 0 : 1 }
    if (cmd === "df") return { stdout: `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 1000 600 400 60% ${last}\n` }
    if (cmd === "du") return this.du(argv)
    if (cmd === "find") {
      const names = new Set([...this.files.keys()].filter((f) => f.startsWith(`${a[0]}/`)).map((f) => f.slice(a[0].length + 1)))
      const picked = [...names].filter((n) => (a.includes("-type") ? n.includes("/") : true)).map((n) => n.split("/")[0])
      return { stdout: [...new Set(picked)].map((n) => `${a[0]}/${n}\0`).join("") }
    }
    if (cmd === "snap") return { stdout: this.snaps }
    if (cmd === "journalctl") return { stdout: "Archived and active journals take up 1.2G in the file system.\n" }
    if (cmd === "rm") {
      for (const f of this.files.keys()) if (f === last || f.startsWith(`${last}/`)) this.files.delete(f)
      return {}
    }
    if (cmd === "npm" && a[0] === "config") return { stdout: `${this.npmCache ?? `${this.home}/.npm`}\n` }
    if (cmd === "pnpm" && a[0] === "config") return { stdout: `${this.pnpmCache ?? "undefined"}\n` }
    if (cmd === "pnpm" && a[1] === "path") return { stdout: `${this.pnpmStore ?? `${this.home}/.local/share/pnpm/store`}/v10\n` }
    if (cmd === "npm" || cmd === "pnpm") return {}
    if (cmd === "docker") return this.docker(a)
    return { code: 127, stderr: `${cmd}: not found` }
  }

  private shell(script: string, last: string): Reply {
    if (script.includes("XDG_CACHE_HOME")) return { stdout: `${this.home}/.cache/pnpm` }
    if (script.includes("cksum")) return { stdout: `${this.machineId}-${this.uid}\n` }
    if (script.includes('"$HOME"')) return { stdout: this.home }
    if (script.includes("ssh_host_")) return { stdout: this.hostKeys }
    if (script.startsWith("command -v")) return { code: this.tools.has(last) ? 0 : 1 }
    if (script.startsWith("[ -e")) return { code: this.exists(last) ? 0 : 1 }
    if (script.includes("/snap/$1/$2")) return { stdout: this.snapHomes }
    if (script.includes("/status")) return { stdout: "Name:\tjava\nPid:\t10\nVmSwap:\t  2048 kB\nName:\tidle\nPid:\t11\nVmSwap:\t 0 kB\n" }
    return { code: 127 }
  }

  private du(argv: string[]): Reply {
    if (argv.includes("-d"))
      return { stdout: "40000\t/srv/app/data\n41000\t/srv/app\n41000\t/srv\n5000\t/var/lib\n46000\t/\n", stderr: "du: cannot read directory '/root': Permission denied\n", code: 1 }
    const paths = argv.filter((p) => p.startsWith("/"))
    return { stdout: paths.map((p) => `${this.sizeKb(p)}\t${p}\n`).join("") }
  }

  private docker(a: string[]): Reply {
    const key = `${a[0]} ${a[1]}`
    if (a[0] === "context") return { stdout: `${this.dockerHost}\n` }
    if (a[0] === "info") return { stdout: JSON.stringify(this.dockerInfo) }
    if (a[0] === "ps") return { stdout: this.used.map((_, i) => `c${i}\n`).join("") }
    if (a[0] === "inspect") {
      if (a[2].includes("HostConfig")) return { stdout: "" }
      return { stdout: this.used.map((id) => (a[2].includes("Config") ? `${id} app:1\n` : `${id}\n`)).join("") }
    }
    if (a[0] === "stats") return { stdout: "" }
    if (a[0] === "events") return { stdout: this.events.map((e) => `${JSON.stringify(e)}\n`).join("") }
    if (a[0] === "system") return { stdout: '{"Type":"Images","Size":"1GB","Reclaimable":"1GB"}\n' }
    if (a[0] === "volume") return { stdout: "" }
    if (key === "image ls") return { stdout: this.images.map((i) => `${i.id}\n`).join("") }
    const find = (ref: string) => this.images.find((i) => i.id === ref || i.tags.includes(ref))
    if (key === "image inspect" && a[2] === "--format") {
      const i = find(a.at(-1)!)
      return i
        ? { stdout: `${JSON.stringify(i.id)} ${JSON.stringify(i.created ?? OLD)} ${JSON.stringify(i.lastTag ?? NO_TIME)} ${JSON.stringify(i.tags)} ${JSON.stringify(i.digests ?? [])}\n` }
        : { code: 1, stderr: "No such image" }
    }
    if (key === "image inspect")
      return {
        stdout: JSON.stringify(
          this.images.map((i) => ({ Id: i.id, RepoTags: i.tags, RepoDigests: i.digests ?? [], Created: i.created ?? OLD, Size: i.size ?? 10, Metadata: { LastTagTime: i.lastTag ?? NO_TIME } })),
        ),
      }
    if (key === "image rm") {
      const i = find(a[2])!
      i.tags = i.tags.filter((t) => t !== a[2])
      if (!i.tags.length) this.images = this.images.filter((x) => x !== i)
      return {}
    }
    return { code: 127 }
  }
}

// ---------- 이 컴퓨터 쪽 ----------

// 접속 이름마다 `ssh -G` 가 푸는 주소와 사용자
const ADDRESS: Record<string, [string, string, string?]> = {
  web: ["web.example.com", "example-user"],
  "web-ip": ["192.0.2.10", "example-user"],
  "root-web": ["web.example.com", "root"],
  other: ["other.example.com", "example-user"],
  "site-a": ["10.0.0.5", "example-user", "gate-a"],
  "site-b": ["10.0.0.5", "example-user", "gate-b"],
}

// 임시 홈과 가짜 서버 하나. 개인 오버레이와 설정 파일, known_hosts 를 이 홈에 쓴다
export class Flow {
  readonly box = new Sandbox("srv-", [])
  readonly server = new FakeServer()
  readonly known = new Map<string, string>()
  // remote_survey.ts 처럼 서버로 보낸 스크립트의 답. 없으면 테스트 실수다
  script: ((body: string) => Reply) | null = null
  sent: string[] = []

  constructor() {
    this.box.builtin("ssh", ({ args }) => {
      if (args[0] === "-G") {
        const [host, user, jump] = ADDRESS[args[1]] ?? [args[1], "example-user"]
        return { stdout: `user ${user}\nhostname ${host}\nport 22\n${jump ? `proxyjump ${jump}\n` : ""}userknownhostsfile ~/.ssh/known_hosts\n` }
      }
      if (!this.script) throw new Error("서버로 스크립트를 보내지 않는 테스트다")
      this.sent.push(args.at(-1)!)
      return this.script(args.at(-1)!)
    })
    this.box.builtin("ssh-keygen", ({ args }) => {
      const key = this.known.get(args[1])
      return key ? { stdout: `# Host ${args[1]} found\n${args[1]} ${key}\n` } : { code: 1 }
    })
    this.box.builtin("tar", () => ({ stdout: "tar" }))
  }

  file = (name: string): string => join(this.box.root, name)
  json = (name: string): any => JSON.parse(readFileSync(this.file(name), "utf8"))

  // 개인 오버레이에 설정 줄을 두고 설정 파일을 쓴다. text 를 주면 그 본문을 그대로 쓴다
  configs(...items: (Json | string)[]): string[] {
    const paths = items.map((item, i) => write(this.file(`config-${i}.md`), typeof item === "string" ? item : overlayMarkdown(item)))
    this.overlay(...paths.map((p) => `서버 설정: ${p}`))
    return paths
  }
  overlay(...lines: string[]): void {
    write(join(this.box.home, ".claude/overlays/machine-cleanup.md"), `# 예외\n${lines.join("\n")}\n`)
  }

  run = (name: string, args: string[]): Promise<Result> => this.box.runAsync(name, args, { pipe: this.server.pipe })
  target = (...where: string[]): Promise<Result> => this.run("server_target", [...(where.length ? where : ["--host", "web"]), "--json-out", this.file("target.json")])

  // 대상 확인부터 분류까지. 분류의 결과를 돌려준다
  async classify(...where: string[]): Promise<Result> {
    const t = await this.target(...where)
    if (t.code !== 0 && t.code !== 3) throw new Error(`${t.code} ${t.stderr}`)
    const s = await this.run("server_survey", [this.file("target.json"), "--json-out", this.file("survey.json")])
    if (s.code !== 0) throw new Error(s.stderr)
    const outs = ["clearance.json", "git.json", "orphans.json", "images.tsv", "hermes.tsv"].flatMap((n) => [`--${n.split(".")[0]}-out`, this.file(n)])
    return this.run("server_classify", [this.file("survey.json"), "--target", this.file("target.json"), ...outs])
  }
  delete = (kind: string, ...args: string[]): Promise<Result> => this.run("server_delete", [kind, "--target", this.file("target.json"), "--clearance", this.file("clearance.json"), ...args])

  trash(name: string, moved = "2026-11-01T10:00:00"): void {
    const base = `${this.server.home}/.local/share/Trash`
    this.server.files.set(`${base}/info/${name}.trashinfo`, `[Trash Info]\nPath=/x\nDeletionDate=${moved}\n`)
    this.server.files.set(`${base}/files/${name}`, "x")
  }
}
