# 저장소 스크립트에서 orch 부르기

`.orch/bin/` 의 스크립트나 git 훅, cron 처럼 PATH 의 `orch` 를 믿을 수 없는 셸에서 쓴다. 아래 한 줄을 스크립트마다 복사하고 `"$ORCH" <묶음> <동작>` 으로 부른다.
플러그인 폴더나 체크아웃의 경로는 적지 않는다. 버전마다 바뀌어 옛 스크립트를 부르게 된다. 쓸 설치본이 없으면 3 으로 끝난다.

```bash
ORCH=$(node -e 'const fs=require("node:fs"),os=require("node:os"),p=require("node:path");const h=p.join(os.homedir(),".claude"),d=process.env.CLAUDE_CONFIG_DIR||h;let l;try{l=JSON.parse(fs.readFileSync(p.join(d,"plugins","installed_plugins.json"),"utf8")).plugins["fos-skills@fos-skills"]}catch{}l=Array.isArray(l)?l.filter(e=>typeof e?.installPath==="string"&&e.installPath):[];const u=l.filter(e=>e.scope==="user");const dir=x=>{try{return fs.statSync(p.join(x,"skills","orch","scripts")).isDirectory()}catch{return false}};const moved=x=>{if(fs.existsSync(x))return [];const m=p.sep+"plugins"+p.sep,i=x.indexOf(m),t=x.slice(i+m.length);return i<0||!t||t.split(p.sep).includes("..")?[]:[p.join(d,"plugins",t),p.join(h,"plugins",t)]};const b=(u.length?u:l).flatMap(e=>u.length?[e.installPath,...moved(e.installPath)]:[e.installPath]).find(dir);if(!b||!fs.existsSync(p.join(b,"bin","orch"))){console.error("orch: fos-skills 설치본이 없거나 실행기가 없는 옛 번들이다. claude plugin update fos-skills@fos-skills");process.exit(3)}console.log(p.join(b,"bin","orch"))') && "$ORCH" slot mem --help
```

파일로 복사해 둘 것이 필요하면 플러그인의 `bin/orch` 를 쓴다. 이 한 파일은 복사해도 설치된 버전을 따라간다. `skills/orch/bin/orch.ts` 는 혼자 돌지 않는다.
