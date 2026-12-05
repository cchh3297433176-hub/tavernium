/**
 * 真浏览器复现：酒馆助手（JSR）用 srcdoc iframe 跑脚本，导出在 iframe 里点。
 *
 * 这个脚本做三件事：
 *   1. 起一个本地 HTTP 服务，父页面 + srcdoc iframe（和 JSR 的写法一致）
 *   2. 按 MainActivity.injectScripts 的方式把注入串拼好塞进父页面
 *   3. 用 CDP 驱动 Edge，点导出，看 window.TavernKeep.saveBlob 有没有被调用
 *
 * 用法: node iframe_export_repro.js <download-hook.js>
 */
'use strict';
const fs = require('fs');
const http = require('http');
const path = require('path');
const {spawn} = require('child_process');

const hookPath = process.argv[2];
if (!hookPath) {
    console.error('用法: node iframe_export_repro.js <download-hook.js>');
    process.exit(2);
}
const hook = fs.readFileSync(hookPath, 'utf8');
const ORIGIN = 'http://127.0.0.1:18765';

// 和 MainActivity 拼出来的结构一致：外层闭包 + bridge + 钩子
const INJECT = `(function(raw,token){
if(window.top!==window||location.origin!=='${ORIGIN}')return;
var bridge={noteNetActivity:function(){raw.noteNetActivity(token);},
saveBlob:function(n,m,b){raw.saveBlob(token,n,m,b);},
notify:function(t){raw.notify(token,t);},
replyReady:function(e){raw.replyReady(token,e);}};
${hook}
})(window.TavernKeep,'${'a'.repeat(64)}');`;

const PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>repro</title></head>
<body>
<h1>JSR iframe export repro</h1>
<div id="panel"></div>
<script>
  // 模拟 addJavascriptInterface 暴露的原生桥
  window.__saves = [];
  window.__errors = [];
  window.TavernKeep = {
    saveBlob: function (token, name, mime, b64) {
      window.__saves.push({token: String(token).slice(0, 4), name: name, mime: mime, len: (b64 || '').length});
    },
    noteNetActivity: function () {},
    replyReady: function () {}
  };
  window.onerror = function (m, s, l) { window.__errors.push(m + ' @' + l); };
  window.addEventListener('unhandledrejection', function (e) {
    window.__errors.push('rejection: ' + (e.reason && e.reason.message));
  });
</script>
<script>
${INJECT}
</script>
<script>
  // JSR 的做法：srcdoc iframe，里面跑「酒馆助手脚本」
  var IFRA = \`<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>
<script>
window.__toasts = [];
window.toastr = {
  success: function (m) { window.__toasts.push('success:' + m); },
  error: function (m) { window.__toasts.push('error:' + m); }
};
// API 管理器的 exportConfigs，原样
window.__exportConfigs = function () {
  try {
    var exportData = {version: '1.0', configs: [{id: 'a'}]};
    var jsonStr = JSON.stringify(exportData, null, 2);
    var blob = new Blob([jsonStr], {type: 'application/json'});
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'api-configs-export.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    window.toastr.success('配置已导出');
    window.__exportResult = 'ok';
  } catch (e) {
    window.__exportResult = 'throw:' + e.message;
    window.toastr.error('导出失败');
  }
};
window.__ready = true;
<\\/script></body></html>\`;

  // 关键：iframe 是「用户打开面板时」才创建的，不是页面加载时就有的
  window.__openPanel = function () {
    var f = document.createElement('iframe');
    f.id = 'TH-script--api--0';
    f.style.display = 'none';
    f.srcdoc = IFRA;
    document.getElementById('panel').appendChild(f);
    window.__frame = f;
    return true;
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
            } catch (e) {
                reject(e);
            }
        };
        ws.onmessage = (ev) => {
            const msg = JSON.parse(ev.data);
            if (msg.id && pending.has(msg.id)) {
                pending.get(msg.id)(msg);
                pending.delete(msg.id);
            }
        };
        ws.onerror = (e) => reject(new Error('ws error'));
    });
}

async function main() {
    await new Promise((r) => server.listen(18765, '127.0.0.1', r));

    const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
    const profile = path.join(require('os').tmpdir(), 'tk-repro-profile-' + Date.now());
    const proc = spawn(edge, [
        '--headless=new',
        '--remote-debugging-port=19222',
        '--user-data-dir=' + profile,
        '--no-first-run',
        '--disable-gpu',
        'about:blank'
    ], {stdio: 'ignore', env: {...process.env, ELECTRON_RUN_AS_NODE: undefined}});

    let targets = null;
    for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 500));
        try {
            const res = await fetch('http://127.0.0.1:19222/json/list');
            const list = await res.json();
            const page = list.find((t) => t.type === 'page');
            if (page) { targets = page; break; }
        } catch (e) {}
    }
    if (!targets) { console.error('Edge 没起来'); proc.kill(); server.close(); process.exit(1); }

    const wsUrl = targets.webSocketDebuggerUrl;
    const ev = (expr) => ['Runtime.evaluate', {expression: expr, returnByValue: true, awaitPromise: true}];

    await cdp(wsUrl, [
        ['Page.enable'],
        ['Runtime.enable'],
        ['Page.navigate', {url: ORIGIN + '/index.html'}],
    ]);
    await new Promise((r) => setTimeout(r, 1500));

    // 1. 钩子是否装上
    const r1 = await cdp(wsUrl, [ev('JSON.stringify({hooked: !!window.__tkBlobHooked, resolve: typeof window.__tkResolveDownload})')]);
    console.log('钩子状态:', r1[0].result.result.value);

    // 2. 打开面板（创建 srcdoc iframe）—— 模拟 JSR
    await cdp(wsUrl, [ev('window.__openPanel()')]);
    await new Promise((r) => setTimeout(r, 800));

    // 3. 看 iframe 里的 realm 有没有被打上标记
    const r2 = await cdp(wsUrl, [ev(`JSON.stringify({
        ready: !!(window.__frame && window.__frame.contentWindow && window.__frame.contentWindow.__ready),
        patched: !!(window.__frame && window.__frame.contentWindow &&
                    window.__frame.contentWindow.HTMLAnchorElement.prototype.__tkDlPatched),
        createMarked: !!(window.__frame && window.__frame.contentWindow &&
                    window.__frame.contentWindow.URL.__tkDlCreate)
    })`)]);
    console.log('iframe 状态:', r2[0].result.result.value);

    // 4. 在 iframe 里点导出
    await cdp(wsUrl, [ev('window.__frame.contentWindow.__exportConfigs()')]);
    await new Promise((r) => setTimeout(r, 1200));

    const r3 = await cdp(wsUrl, [ev(`JSON.stringify({
        saves: window.__saves,
        errors: window.__errors,
        exportResult: window.__frame.contentWindow.__exportResult,
        toasts: window.__frame.contentWindow.__toasts
    })`)]);
    console.log('导出结果:', r3[0].result.result.value);

    proc.kill();
    server.close();
    await new Promise((r) => setTimeout(r, 300));
}

main().catch((e) => { console.error(e); server.close(); process.exit(1); });
