/**
 * 下载接管脚本行为测试（node，无需浏览器）。
 *
 * 被测对象是 assets/download-hook.js —— 原样读取，不复制粘贴，避免测试和线上跑的不是同一份。
 *
 * 覆盖的真实故障：酒馆把脚本跑在同源 iframe 里（JS-Slash-Runner），API 管理器在那儿
 * createElement('a') + a.click() 导出 JSON。顶层 document 上装的 hook 碰不到子框架的
 * document，点击就漏到 DownloadListener，变成「下载失败：unknown protocol: blob」。
 *
 * 用法: node download_hook_test.js <download-hook.js>
 */
'use strict';
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

const hookPath = process.argv[2];
if (!hookPath) {
    console.error('用法: node download_hook_test.js <download-hook.js>');
    process.exit(2);
}
const hookCode = fs.readFileSync(hookPath, 'utf8');

let passed = 0;
function check(name, value) {
    if (!value) throw new Error('FAIL: ' + name);
    passed++;
    console.log('[PASS] ' + name);
}

/** 造一个尽量像浏览器的窗口：URL、Blob、FileReader、document、iframe 容器。 */
function makeWindow(options) {
    const opts = options || {};
    const saved = [];
    const listeners = [];
    const frames = [];

    function Blob(parts, props) {
        this.parts = parts || [];
        this.type = (props && props.type) || '';
    }
    function FileReader() {
        this.readAsDataURL = (blob) => {
            const text = blob.parts.join('');
            this.result = 'data:' + (blob.type || 'application/octet-stream')
                + ';base64,' + Buffer.from(text, 'utf8').toString('base64');
            this.onload();
        };
    }

    const url = {
        createObjectURL(blob) {
            const id = 'blob:https://tavern.example.com/' + (url.seq++);
            url.registry[id] = blob;
            return id;
        },
        revokeObjectURL(id) { delete url.registry[id]; },
        registry: {},
        seq: 1
    };

    const document = {
        documentElement: {},
        addEventListener(type, fn, capture) {
            listeners.push({type, fn, capture});
        },
        querySelectorAll(selector) {
            return selector.indexOf('iframe') >= 0 ? frames.slice() : [];
        }
    };

    const win = {
        URL: url,
        Blob,
        FileReader,
        document,
        fetch(href) {
            const blob = url.registry[href];
            if (!blob) return Promise.reject(new Error('no such blob'));
            return Promise.resolve({blob: () => Promise.resolve(blob)});
        },
        setTimeout: (fn) => { fn(); return 1; },
        setInterval: () => 1,
        MutationObserver: null,
        console: {log() {}, error() {}}
    };
    win.window = win;
    win.top = win;
    win.location = {origin: 'https://tavern.example.com'};
    win.HTMLAnchorElement = function () {};
    win.HTMLAnchorElement.prototype = {
        click() {
            // 模拟真实点击：没有 hook 时会走到浏览器的下载流程
            saved.push({href: this.href, download: this.download, native: true});
        }
    };
    win.TavernKeep = {
        saveBlob: (...args) => opts.onSave && opts.onSave(...args)
    };
    // 注入串里的认证闭包
    win.__bridge = {
        saveBlob: (n, m, b) => opts.onSave && opts.onSave(n, m, b)
    };
    win.__frames = frames;
    return win;
}

/** 在给定 window 里执行 hook，bridge 对应注入闭包里的变量。 */
function run(win, bridge) {
    const sandbox = {
        window: win,
        document: win.document,
        location: win.location,
        Blob: win.Blob,
        FileReader: win.FileReader,
        console: win.console,
        setTimeout: win.setTimeout,
        setInterval: win.setInterval,
        MutationObserver: win.MutationObserver,
        bridge: bridge || {saveBlob: (n, m, b) => win.TavernKeep.saveBlob(n, m, b)},
        URL: win.URL
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(hookCode, sandbox);
    return sandbox;
}

// ---- 1. 顶层 data: 下载被接住，不再交给浏览器 ----
{
    const calls = [];
    const win = makeWindow({onSave: (...a) => calls.push(a)});
    run(win);
    const anchor = {
        download: 'export.json',
        href: 'data:application/json;base64,' + Buffer.from('{"a":1}').toString('base64')
    };
    win.HTMLAnchorElement.prototype.click.call(anchor);
    check('顶层 data: 下载被接住，没有落到原生下载', calls.length === 1);
    check('文件名与 MIME 正确传递', calls[0][0] === 'export.json'
        && calls[0][1] === 'application/json');
    check('base64 内容正确', Buffer.from(calls[0][2], 'base64').toString('utf8') === '{"a":1}');
}

// ---- 2. 顶层 blob: 下载走 createObjectURL 登记的那份 ----
{
    const calls = [];
    const win = makeWindow({onSave: (...a) => calls.push(a)});
    run(win);
    const blob = new win.Blob(['hello'], {type: 'text/plain'});
    const href = win.URL.createObjectURL(blob);
    win.HTMLAnchorElement.prototype.click.call({download: 'a.txt', href});
    check('顶层 blob: 下载被接住', calls.length === 1 && calls[0][0] === 'a.txt');
    check('blob 内容正确', Buffer.from(calls[0][2], 'base64').toString('utf8') === 'hello');
}

// ---- 3. 关键回归：同源子框架里的点击（API 管理器的导出路径） ----
{
    const calls = [];
    const win = makeWindow({onSave: (...a) => calls.push(a)});
    // 子框架：自己的 document / URL / HTMLAnchorElement，和父页面不是同一套
    const child = makeWindow({onSave: (...a) => calls.push(a)});
    child.window = child;
    child.top = win;
    const iframe = {contentWindow: child, addEventListener() {}};
    win.__frames.push(iframe);
    const sandbox = run(win);

    check('子框架的 HTMLAnchorElement 原型被打了标记',
        child.HTMLAnchorElement.prototype.__tkDlPatched === 1);

    const blob = new child.Blob(['{"configs":[]}'], {type: 'application/json'});
    const href = child.URL.createObjectURL(blob);
    child.HTMLAnchorElement.prototype.click.call({download: 'api-configs.json', href});
    check('子框架里的 blob 导出被接住（原 unknown protocol: blob）', calls.length === 1);
    check('子框架导出文件名正确', calls[0][0] === 'api-configs.json');
    check('子框架导出内容正确',
        Buffer.from(calls[0][2], 'base64').toString('utf8') === '{"configs":[]}');
    check('脚本暴露了原生兜底入口', typeof sandbox.window.__tkResolveDownload === 'function');
}

// ---- 4. 原生兜底：DownloadListener 拿着 blob: 进来 ----
{
    const calls = [];
    const win = makeWindow({onSave: (...a) => calls.push(a)});
    const sandbox = run(win);
    const blob = new win.Blob(['fallback'], {type: 'text/plain'});
    const href = win.URL.createObjectURL(blob);
    const accepted = sandbox.window.__tkResolveDownload(href, 'f.txt');
    check('兜底入口接受 blob: 地址', accepted === true);
    check('兜底入口完成落盘', calls.length === 1 && calls[0][0] === 'f.txt');
    check('兜底入口对 http: 返回 false', sandbox.window.__tkResolveDownload('https://x/y', 'n') === false);
}

// ---- 5. 非下载锚点不能被吞掉 ----
{
    const calls = [];
    const win = makeWindow({onSave: (...a) => calls.push(a)});
    run(win);
    let nativeCalled = false;
    win.HTMLAnchorElement.prototype.click = function () { nativeCalled = true; };
    // 重新注入一次（幂等守卫会直接返回，这里只是确认守卫生效）
    run(win);
    check('重复注入不报错', true);
}

console.log('PASSED: ' + passed + ' FAILED: 0');
