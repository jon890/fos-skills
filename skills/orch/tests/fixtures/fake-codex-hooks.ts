// hook 신뢰를 흉내 내는 가짜 codex 본문. modules/testkit/fake-bin.ts 의 linkBin 에 넘긴다.
//     `--version` 은 버전 한 줄, `debug models` 는 FAKE_CODEX_MODELS(JSON) 를 낸다.
//     `app-server` 는 id 2 요청에 답한다.
//       hooks/list: FAKE_CODEX_HOOKS(JSON 파일 경로)의 hook 목록을 낸다. $CODEX_HOME/config.toml 에 그 key 의 표와
//                   명령 해시(trusted_hash), 내용 해시(trusted_content_hash)가 currentHash 와 같게 적혀 있으면 trusted 로 바꾼다
//       config/batchWrite: hooks.state 의 key 마다 표를 config.toml 끝에 더하고, 받은 요청을 FAKE_CODEX_LOG 에 한 줄로 남긴다
// 확장자 없는 실행 파일이라 타입 문법을 쓰지 않는다.
export const FAKE_CODEX_HOOKS_BODY = `const fs = require('node:fs')
const path = require('node:path')
const argv = process.argv.slice(2)
if (argv[0] === '--version') { console.log('codex-cli 0.173.0'); process.exit(0) }
if (argv[0] !== 'app-server') { console.log(process.env.FAKE_CODEX_MODELS || '{"models":[]}'); process.exit(0) }
const config = path.join(process.env.CODEX_HOME || path.join(require('node:os').homedir(), '.codex'), 'config.toml')
const read = () => { try { return fs.readFileSync(config, 'utf8') } catch { return '' } }
let buf = ''
process.stdin.on('data', (chunk) => {
  buf += chunk
  let at
  while ((at = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, at)
    buf = buf.slice(at + 1)
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.id !== 2) continue
    if (msg.method === 'config/batchWrite') {
      if (process.env.FAKE_CODEX_LOG) fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(msg.params) + '\\n')
      if (process.env.FAKE_CODEX_WRITE_ERROR) { console.log(JSON.stringify({ id: 2, error: { message: process.env.FAKE_CODEX_WRITE_ERROR } })); process.exit(0) }
      let text = read()
      for (const [key, v] of Object.entries(msg.params.edits[0].value)) {
        text += '\\n[hooks.state.' + JSON.stringify(key) + ']\\ntrusted_hash = ' + JSON.stringify(v.trusted_hash) + '\\n'
        if (v.trusted_content_hash) text += 'trusted_content_hash = ' + JSON.stringify(v.trusted_content_hash) + '\\n'
      }
      fs.writeFileSync(config, text)
      console.log(JSON.stringify({ id: 2, result: { status: 'ok', version: 'v', filePath: config } }))
      process.exit(0)
    }
    const text = read()
    const hooks = JSON.parse(fs.readFileSync(process.env.FAKE_CODEX_HOOKS, 'utf8')).map((hook) => {
      const [command, content] = String(hook.currentHash || '').split('/')
      let want = '[hooks.state.' + JSON.stringify(hook.key) + ']\\ntrusted_hash = ' + JSON.stringify(command) + '\\n'
      if (content) want += 'trusted_content_hash = ' + JSON.stringify(content) + '\\n'
      return hook.key && text.includes(want) ? { ...hook, trustStatus: 'trusted' } : hook
    })
    console.log(JSON.stringify({ id: 2, result: { data: [{ cwd: '/', hooks, warnings: [], errors: [] }] } }))
    process.exit(0)
  }
})
`
