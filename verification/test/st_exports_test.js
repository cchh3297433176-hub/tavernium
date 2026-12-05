/**
 * 云酒馆各类导出/下载的实测：把 SillyTavern 真实调用写法搬进 node 跑一遍。
 *
 * 被测对象是 assets/download-hook.js。这里不测"我们的实现"，测的是
 * **酒馆那边怎么写、我们能不能接住**：
 *
 *   1. utils.js download()          —— 正则导出、聊天导出、角色卡 JSON 导出全走它
 *   2. 角色卡 PNG 导出              —— script.js 里手写的 createElement('a') 那段
 *   3. 酒馆助手 iframe 里的导出      —— API 管理器那条（已经修过，防回归）
 *   4. 用户真实点击（事件冒泡路径）  —— 不是 a.click()，是点到 <a> 上
 *
 * 用法: node st_exports_test.js <download-hook.js>
 */
'use strict';
const fs = require('fs');
const vm = require('vm');

const hookPath = process.argv[2];
if (!hookPath) {
    console.error('用法: node st_exports_test.js <download-hook.js>');
    process.exit(2);
}
const hookCode = fs.readFileSync(hookPath, 'utf8');

let passed = 0;
let failed = 0;
function check(name, ok) {
    if (ok) {
        passed++;
        console.log('[PASS] ' + name);
    } else {
        failed++;
        console.log('[FAIL] ' + name);
    }
}

/** 一个够用的浏览器窗口：真实 Blob / URL / FileReader / document。 */
function makeWindow() {
    const listeners = [];
    const frames = [];
    const nativeClicks = [];

    function Blob(parts, props) {
        this.parts = parts || [];
        this.type = (props && props.type) || '';
    }
    function FileReader() {
        this.readAsDataURL = (blob) => {
            const text = blob.parts.map((p) => (typeof p === 'string' ? p : '')).join('');
            this.result = 'data:' + (blob.type || 'application/octet-stream')
                + ';base64,' + Buffer.from(text, 'utf8').toString('base64');
            this.onload();
        };
    }

    const url = {
        registry: {},
        seq: 1,
        createObjectURL(blob) {
            const id = 'blob:https://tavern.example.com/' + (url.seq++);
            url.registry[id] = blob;
            return id;
        },
        revokeObjectURL(id) { delete url.registry[id]; }
    };

    const body = {
        children: [],
        appendChild(node) { body.children.push(node); return node; },
        removeChild(node) {
            const i = body.children.indexOf(node);
            if (i >= 0) body.children.splice(i, 1);
            return node;
        }
    };

    const document = {
        documentElement: {},
        body,
        createElement(tag) {
            const el = {tagName: tag.toUpperCase(), style: {}, attrs: {}};
            el.setAttribute = (k, v) => { el.attrs[k] = v; if (k === 'download') el.download = v; };
            el.getAttribute = (k) => el.attrs[k];
            // 真浏览器里 createElement('a') 拿到的就是 HTMLAnchorElement 实例，
            // 原型上有 click()。这里必须照做，否则测的就不是真实路径。
            if (tag.toLowerCase() === 'a') {
                Object.setPrototypeOf(el, win.HTMLAnchorElement.prototype);
            }
            return el;
        },
        addEventListener(type, fn, capture) { listeners.push({type, fn, capture}); },
        querySelectorAll(sel) { return sel.indexOf('iframe') >= 0 ? frames.slice() : []; }
    };

    const win = {
        URL: url,
        Blob,
        FileReader,
        document,
        fetch(href) {
            const blob = url.registry[href];
            return blob ? Promise.resolve({blob: () => Promise.resolve(blob)})
                : Promise.reject(new Error('no blob'));
        },
        setTimeout: (fn) => { fn(); return 1; },
        setInterval: () => 1,
        console: {log() {}, error() {}}
    };
    win.window = win;
    win.top = win;
    win.location = {origin: 'https://tavern.example.com'};
    win.HTMLAnchorElement = function () {};
    win.HTMLAnchorElement.prototype = {
        click() {
            // 没被 hook 接住时，这里就是浏览器的下载流程
            nativeClicks.push({href: this.href, download: this.download});
        }
    };
    // 真实 WebView 里 addJavascriptInterface 对所有 frame 都生效，
    // 所以 window.TavernKeep 在子框架里也存在——下载钩子的 canSave() 靠它判断。
    win.TavernKeep = {saveBlob() {}, noteNetActivity() {}, replyReady() {}};
    win.__listeners = listeners;
    win.__frames = frames;
    win.__nativeClicks = nativeClicks;
    return win;
}

function install(win, saves) {
    const sandbox = {
        window: win,
        document: win.document,
        location: win.location,
        Blob: win.Blob,
        FileReader: win.FileReader,
        console: win.console,
        setTimeout: win.setTimeout,
        setInterval: win.setInterval,
        URL: win.URL,
        bridge: {saveBlob: (n, m, b) => saves.push({name: n, mime: m, b64: b})}
    };
    vm.runInNewContext(hookCode, sandbox);
    return sandbox;
}

// ============ 1. utils.js 的 download() —— 正则 / 聊天 / 角色卡 JSON 共用 ============
// 源码原样搬过来（public/scripts/utils.js:405）
function stDownload(win, content, fileName, contentType) {
    const a = win.document.createElement('a');
    const file = new win.Blob([content], {type: contentType});
    a.href = win.URL.createObjectURL(file);
    a.download = fileName;
    a.click();
    win.URL.revokeObjectURL(a.href);
}

{
    const saves = [];
    const win = makeWindow();
    install(win, saves);

    // 正则导出：JSON.stringify(script, null, 4)
    const regexScript = {scriptName: '去AI味', findRegex: '/\\*[\\s\\S]*?\\*/', replaceString: ''};
    stDownload(win, JSON.stringify(regexScript, null, 4), 'regex-去AI味.json', 'application/json');
    check('正则导出被接住', saves.length === 1 && saves[0].name === 'regex-去AI味.json');
    check('正则导出 MIME 正确', saves[0] && saves[0].mime === 'application/json');
    check('正则导出内容完整',
        saves[0] && JSON.parse(Buffer.from(saves[0].b64, 'base64').toString('utf8')).scriptName === '去AI味');
    check('正则导出没有落到原生下载', win.__nativeClicks.length === 0);

    // 聊天导出：data.result 是纯文本，format=txt
    stDownload(win, '用户: 你好\nAI: 你也好\n', '我的聊天.txt', 'text/plain');
    check('聊天 txt 导出被接住', saves.length === 2 && saves[1].name === '我的聊天.txt');
    check('聊天 txt 内容正确',
        saves[1] && Buffer.from(saves[1].b64, 'base64').toString('utf8').indexOf('你也好') > 0);

    // 角色卡 JSON 导出：format=json 时 MIME 是 octet-stream
    stDownload(win, '{"spec":"chara_card_v3"}', '小红.json', 'application/octet-stream');
    check('角色卡 JSON 导出被接住', saves.length === 3 && saves[2].name === '小红.json');
}

// ============ 2. 角色卡 PNG 导出 —— script.js:12050 那段手写代码 ============
// a.setAttribute('download', ...) + appendChild + click + revoke + removeChild
{
    const saves = [];
    const win = makeWindow();
    install(win, saves);
    const pngBytes = '89504e470d0a1a0a-fake-png-payload';
    const blob = new win.Blob([pngBytes], {type: 'image/png'});
    const a = win.document.createElement('a');
    a.href = win.URL.createObjectURL(blob);
    a.setAttribute('download', '角色卡.png');
    win.document.body.appendChild(a);
    a.click();
    win.URL.revokeObjectURL(a.href);
    win.document.body.removeChild(a);

    check('角色卡 PNG 导出被接住（setAttribute 写法）', saves.length === 1);
    check('角色卡 PNG 文件名正确', saves[0] && saves[0].name === '角色卡.png');
    check('角色卡 PNG 内容是原字节',
        saves[0] && Buffer.from(saves[0].b64, 'base64').toString('utf8') === pngBytes);
    check('角色卡 PNG 没落到原生下载', win.__nativeClicks.length === 0);
    check('导出后 DOM 里没留下锚点', win.document.body.children.length === 0);
}

// ============ 3. 酒馆助手 iframe（API 管理器导出）—— 防回归 ============
{
    const saves = [];
    const win = makeWindow();
    const child = makeWindow();
    child.window = child;
    child.top = win;
    win.__frames.push({contentWindow: child, addEventListener() {}});
    install(win, saves);

    const blob = new child.Blob(['{"version":"1.0","configs":[]}'], {type: 'application/json'});
    const a = child.document.createElement('a');
    a.href = child.URL.createObjectURL(blob);
    a.download = 'api-configs-export-2026-12-05.json';
    a.click();

    check('iframe 里导出被接住', saves.length === 1);
    check('iframe 导出文件名正确',
        saves[0] && saves[0].name === 'api-configs-export-2026-12-05.json');
    check('iframe 导出内容正确',
        saves[0] && Buffer.from(saves[0].b64, 'base64').toString('utf8').indexOf('configs') > 0);
}

// ============ 4. 用户真实点击（事件冒泡，不是 a.click()） ============
{
    const saves = [];
    const win = makeWindow();
    install(win, saves);
    const blob = new win.Blob(['clicked'], {type: 'text/plain'});
    const href = win.URL.createObjectURL(blob);
    const anchor = {download: 'x.txt', href};
    const clickListener = win.__listeners.filter((l) => l.type === 'click')[0];
    check('document 上装了捕获阶段的 click 监听', !!clickListener && clickListener.capture === true);

    let defaultPrevented = false;
    clickListener.fn({
        target: {closest: () => anchor},
        preventDefault() { defaultPrevented = true; },
        stopPropagation() {}
    });
    check('真实点击被接住', saves.length === 1 && saves[0].name === 'x.txt');
    check('真实点击阻止了浏览器默认下载', defaultPrevented === true);
}

// ============ 5. 不该被拦的：普通链接、无 download 属性的锚点 ============
{
    const saves = [];
    const win = makeWindow();
    install(win, saves);
    const clickListener = win.__listeners.filter((l) => l.type === 'click')[0];

    let prevented = false;
    clickListener.fn({
        target: {closest: () => ({href: 'https://example.com/page'})},   // 没有 download
        preventDefault() { prevented = true; },
        stopPropagation() {}
    });
    check('普通链接不被拦', saves.length === 0 && prevented === false);

    // 服务器直链下载（http/https + download）：不归我们管，交给 DownloadListener
    const httpAnchor = {download: 'a.png', href: 'https://tavern.example.com/user/images/a.png'};
    clickListener.fn({
        target: {closest: () => httpAnchor},
        preventDefault() { prevented = true; },
        stopPropagation() {}
    });
    check('服务器直链下载不被拦（留给原生带 Cookie 请求）',
        saves.length === 0 && prevented === false);
}

console.log('PASSED: ' + passed + ' FAILED: ' + failed);
if (failed > 0) process.exit(1);
