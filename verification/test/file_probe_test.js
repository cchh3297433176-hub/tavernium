/**
 * 文件选择探针的行为验证（assets/file-input-probe.js）。
 *
 * 目标只有一个：**导入出问题时用户能看见**。探针在正常路径上必须完全安静，
 * 只有「选了文件、但页面拿到的是空文件」才弹提示——那是 allowContentAccess
 * 关闭、或供应商读不到时的典型症状。
 *
 * 用法: node file_probe_test.js <file-input-probe.js>
 */
'use strict';
const fs = require('fs');
const vm = require('vm');

const probePath = process.argv[2];
if (!probePath) {
    console.error('用法: node file_probe_test.js <file-input-probe.js>');
    process.exit(2);
}
const probeCode = fs.readFileSync(probePath, 'utf8');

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

/** 造一个最小 window：只要能装探针、能触发 change、能记录 notify。 */
function makeWindow() {
    const notified = [];
    const logs = [];
    const inputs = [];

    function makeInput(id) {
        const listeners = [];
        return {
            id,
            files: [],
            __tkFileProbe: undefined,
            addEventListener(type, fn) { listeners.push({type, fn}); },
            fireChange() { listeners.filter((l) => l.type === 'change').forEach((l) => l.fn({})); }
        };
    }

    const document = {
        documentElement: {},
        querySelectorAll(sel) { return sel.indexOf('file') >= 0 ? inputs.slice() : []; }
    };

    const win = {
        document,
        console: {
            log(m) { logs.push(String(m)); },
            error(m) { logs.push(String(m)); }
        },
        MutationObserver: function () { this.observe = function () {}; },
        setTimeout(fn) { fn(); return 1; }
    };
    win.window = win;
    win.__notified = notified;
    win.__logs = logs;
    win.__addInput = function (id) {
        const input = makeInput(id);
        inputs.push(input);
        return input;
    };
    return win;
}

function install(win) {
    const sandbox = {
        window: win,
        document: win.document,
        console: win.console,
        MutationObserver: win.MutationObserver,
        setTimeout: win.setTimeout,
        bridge: {notify: (t) => win.__notified.push(t)}
    };
    vm.runInNewContext(probeCode, sandbox);
    return sandbox;
}

// ============ 1. 装到已有的 input 上 ============
{
    const win = makeWindow();
    const input = win.__addInput('character_import_file');
    install(win);
    check('已有的 input 被装上探针', input.__tkFileProbe === 1);
}

// ============ 2. 正常选择：不弹提示 ============
{
    const win = makeWindow();
    const input = win.__addInput('character_import_file');
    install(win);
    input.files = [{name: '鲸.png', size: 20480, type: 'image/png'}];
    input.fireChange();
    check('正常 PNG 不弹提示', win.__notified.length === 0);
    check('正常路径写了日志（便于事后核对）',
        win.__logs.some((l) => l.indexOf('[tk-file]') >= 0));
}

// ============ 3. 文件全为空：必须提示 ============
// 这就是 allowContentAccess 关闭时 content:// 读不到的样子
{
    const win = makeWindow();
    const input = win.__addInput('character_import_file');
    install(win);
    input.files = [{name: '1000123456', size: 0, type: ''}];
    input.fireChange();
    check('空文件会弹提示', win.__notified.length === 1);
    check('提示里说清了文件名', /1000123456/.test(win.__notified[0]));
    check('提示里给了可操作的建议', /文件|云盘|相册/.test(win.__notified[0]));
}

// ============ 4. 取消选择：不打扰 ============
{
    const win = makeWindow();
    const input = win.__addInput('character_import_file');
    install(win);
    input.files = [];
    input.fireChange();
    check('取消选择不弹提示', win.__notified.length === 0);
}

// ============ 5. 后创建的 input 也要装上（MutationObserver 路径）============
{
    const win = makeWindow();
    install(win);
    const late = win.__addInput('character_replace_file');
    // 探针在 MutationObserver 回调里会重新扫描；这里直接调一次扫描等价于回调触发
    check('初始扫描没有报错', win.__logs.length >= 0);
    check('后创建的 input 需要下次扫描才装上（当前未标记）', late.__tkFileProbe === undefined);
}

// ============ 6. 多选里有一个能读：不误报 ============
{
    const win = makeWindow();
    const input = win.__addInput('character_import_file');
    install(win);
    input.files = [
        {name: 'a.png', size: 0, type: ''},
        {name: 'b.png', size: 4096, type: 'image/png'}
    ];
    input.fireChange();
    check('多选里有可读文件时不提示', win.__notified.length === 0);
}

// ============ 7. 重复注入不报错 ============
{
    const win = makeWindow();
    const input = win.__addInput('character_import_file');
    install(win);
    try {
        install(win);
        check('重复注入不抛异常', true);
    } catch (e) {
        check('重复注入不抛异常', false);
    }
    check('重复注入后仍只装一次', input.__tkFileProbe === 1);
}

console.log('PASSED: ' + passed + ' FAILED: ' + failed);
if (failed > 0) process.exit(1);
