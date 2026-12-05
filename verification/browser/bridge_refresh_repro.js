/**
 * 真浏览器复现「凭证过期导致点了没反应」。
 *
 * 场景：页面加载时装了钩子（token A）。之后 MainActivity 又注入了一次（token B），
 * 钩子的原型补丁只装一次、闭包里还是 token A。原生侧比对的是当前 token B，
 * 于是 saveBlob 被静默拒绝 —— 用户看到「点了导出，什么也没发生」。
 *
 * 这个脚本验证：重新注入之后，钩子用的是新 token。
 *
 * 用法: node bridge_refresh_repro.js <download-hook.js>
 */
'use strict';
const fs = require('fs');
const http = require('http');
const path = require('path');
const {spawn} = require('child_process');

const hookPath = process.argv[2];
if (!hookPath) {
    console.error('用法: node bridge_refresh_repro.js <download-hook.js>');
    process.exit(2);
}
const hook = fs.readFileSync(hookPath, 'utf8');
const ORIGIN = 'http://127.0.0.1:18766';

/** 完全照 MainActivity.injectScripts 的结构拼。 */
function buildInject(token) {
    return `(function(raw,token){
if(window.top!==window||location.origin!=='${ORIGIN}')return;
var bridge={noteNetActivity:function(){raw.noteNetActivity(token);},
saveBlob:function(n,m,b){raw.saveBlob(token,n,m,b);},
notify:function(t){raw.notify(token,t);},
replyReady:function(e){raw.replyReady(token,e);}};
${hook}
})(window.TavernKeep,'${token}');`;
}

const TOKEN_A = 'a'.repeat(64);
const TOKEN_B = 'b'.repeat(64);

const PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>
<script>
  // 模拟原生侧：只认「当前」凭证
  window.__currentToken = '${TOKEN_A}';
  window.__saves = [];
  window.__notes = [];
  window.TavernKeep = {
    saveBlob: function (token, name, mime, b64) {
      if (token !== window.__currentToken) {
        window.__saves.push({rejected: true, got: String(token).slice(0, 4)});
        return;
      }
      window.__saves.push({ok: true, name: name, got: String(token).slice(0, 4)});
    },
    notify: function (token, text) {
      if (token === window.__currentToken) window.__notes.push(text);
    },
    noteNetActivity: function () {},
    replyReady: function () {}
  };
</script>
<script id="inject-a">${buildInject(TOKEN_A)}</script>
<script>
  // 页面里点导出的那个函数（酒馆 exportConfigs 的等价物）
  window.__export = function (tag) {
    var blob = new Blob(['{"x":1}'], {type: 'application/json'});
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = tag + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };
</script>
</body></html>`;

const server = http.createServer((req, res) => {
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    res.end(PAGE);
});

function cdp(wsUrl, messages) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        let id = 0;
        const pending = new Map();
        const results = [];
        ws.onopen = async () => {
            try {
                for (const [method, params] of messages) {
                    const mid = ++id;
                    const p = new Promise((res2) => pending.set(mid, res2));
                    ws.send(JSON.stringify({id: mid, method, params: params || {}}));
                    results.push(await p);
                }
                ws.close();
                resolve(results);
            } catch (e) { reject(e); }
        };
        ws.onmessage = (ev) => {
            const msg = JSON.parse(ev.data);
            if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
        };
        ws.onerror = () => reject(new Error('ws error'));
    });
}

let passed = 0;
let failed = 0;
function check(name, ok, extra) {
    if (ok) { passed++; console.log('[PASS] ' + name); }
    else { failed++; console.log('[FAIL] ' + name + (extra ? '  ' + extra : '')); }
}

async function main() {
    await new Promise((r) => server.listen(18766, '127.0.0.1', r));

    const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
    const profile = path.join(require('os').tmpdir(), 'tk-refresh-' + Date.now());
    const proc = spawn(edge, [
        '--headless=new', '--remote-debugging-port=19223',
        '--user-data-dir=' + profile, '--no-first-run', '--disable-gpu', 'about:blank'
    ], {stdio: 'ignore', env: {...process.env, ELECTRON_RUN_AS_NODE: undefined}});

    let target = null;
    for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 500));
        try {
            const list = await (await fetch('http://127.0.0.1:19223/json/list')).json();
            target = list.find((t) => t.type === 'page');
            if (target) break;
        } catch (e) {}
    }
    if (!target) { console.error('Edge 没起来'); proc.kill(); server.close(); process.exit(1); }

    const wsUrl = target.webSocketDebuggerUrl;
    const ev = (expr) => ['Runtime.evaluate', {expression: expr, returnByValue: true, awaitPromise: true}];

    await cdp(wsUrl, [['Page.enable'], ['Runtime.enable'],
        ['Page.navigate', {url: ORIGIN + '/index.html'}]]);
    await new Promise((r) => setTimeout(r, 1200));

    // 第一次导出：token A 有效
    await cdp(wsUrl, [ev('window.__export("first")')]);
    await new Promise((r) => setTimeout(r, 600));
    let r = await cdp(wsUrl, [ev('JSON.stringify(window.__saves)')]);
    let saves = JSON.parse(r[0].result.result.value);
    check('首次导出成功（token A）', saves.length === 1 && saves[0].ok === true, JSON.stringify(saves));

    // 模拟重新注入：原生侧换成 token B，页面再注入一次（JSR 的 onPageFinished 会再来一遍）
    await cdp(wsUrl, [ev(`window.__currentToken = '${TOKEN_B}';`)]);

    // 关键：重注入前先导出一次，此时钩子还是旧 token —— 应当被拒（复现 bug）
    await cdp(wsUrl, [ev('window.__export("stale")')]);
    await new Promise((r) => setTimeout(r, 600));
    r = await cdp(wsUrl, [ev('JSON.stringify(window.__saves)')]);
    saves = JSON.parse(r[0].result.result.value);
    check('凭证切换后、重注入前：旧 token 被拒（这正是「点了没反应」）',
        saves.length === 2 && saves[1].rejected === true, JSON.stringify(saves));

    // 重新注入（带 token B）
    await cdp(wsUrl, [ev(`(function(){
        var s = document.createElement('script');
        s.textContent = ${JSON.stringify(buildInject(TOKEN_B))};
        document.body.appendChild(s);
    })()`)]);

    // 重注入后导出：应该用新 token 成功
    await cdp(wsUrl, [ev('window.__export("fresh")')]);
    await new Promise((r) => setTimeout(r, 600));
    r = await cdp(wsUrl, [ev('JSON.stringify(window.__saves)')]);
    saves = JSON.parse(r[0].result.result.value);
    check('重注入后：新 token 生效，导出成功',
        saves.length === 3 && saves[2].ok === true && saves[2].got === 'bbbb', JSON.stringify(saves));
    check('重注入后文件名正确', saves[2] && saves[2].name === 'fresh.json');

    proc.kill();
    server.close();
    await new Promise((r) => setTimeout(r, 300));

    console.log('PASSED: ' + passed + ' FAILED: ' + failed);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); server.close(); process.exit(1); });
