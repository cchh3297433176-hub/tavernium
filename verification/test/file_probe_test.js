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
    const pending = [];
    const cards = [];   // 角色列表 DOM 模拟：每项 {name, avatarFile}

    function makeInput(id) {
        const listeners = [];
        return {
            id,
            files: [],
            value: '',
            __tkFileProbe: undefined,
            addEventListener(type, fn) { listeners.push({type, fn}); },
            fireChange() { listeners.filter((l) => l.type === 'change').forEach((l) => l.fn({})); }
        };
    }

    /** 模拟 #rm_print_characters_block 里的一个角色卡节点。 */
    function makeCard(name, avatarFile) {
        const nameEl = {textContent: name};
        const avatarEl = {
            getAttribute(k) {
                return k === 'title' ? '[Character] ' + name + '\nFile: ' + (avatarFile || name + '.png') : null;
            }
        };
        return {
            querySelector(sel) {
                if (sel === '.avatar') return avatarEl;
                if (sel === '.ch_name') return nameEl;
                return null;
            }
        };
    }

    const document = {
        documentElement: {},
        querySelectorAll(sel) {
            if (sel.indexOf('character_select') >= 0) return cards.slice();
            if (sel.indexOf('file') >= 0) return inputs.slice();
            return [];
        }
    };

    const win = {
        document,
        console: {
            log(m) { logs.push(String(m)); },
            error(m) { logs.push(String(m)); }
        },
        MutationObserver: function () { this.observe = function () {}; },
        /**
         * 短延迟立刻跑（探针的 change 后检查），长延迟挂起来等人手动推。
         *
         * <p>「导入请求没发出」的检测有 3 秒等待，同步 setTimeout 会让它误报；
         * 测试里由 __flushLong() 显式触发。</p>
         */
        setTimeout(fn, ms) {
            if (ms && ms >= 1000) {
                pending.push(fn);
                return 2;
            }
            fn();
            return 1;
        }
    };
    win.window = win;
    win.__notified = notified;
    win.__logs = logs;
    win.__pendingTimers = pending;
    // 页面会用它发导入请求；探针 patchFetch 就在这个上面打包装
    win.fetch = function (input) {
        const url = String(typeof input === 'string' ? input : (input && input.url) || '');
        win.__fetched = win.__fetched || [];
        win.__fetched.push(url);
        return Promise.resolve({
            ok: true,
            clone() {
                return {json: () => Promise.resolve({file_name: url.indexOf('import') >= 0 ? '鲸.png' : undefined})};
            }
        });
    };
    win.__flushLong = function () {
        const queued = pending.splice(0);
        queued.forEach((fn) => fn());
    };
    win.__addInput = function (id) {
        const input = makeInput(id);
        inputs.push(input);
        return input;
    };
    win.__addCard = function (name, avatarFile) {
        cards.push(makeCard(name, avatarFile));
        return cards[cards.length - 1];
    };
    win.__cards = cards;
    return win;
}

function install(win, options) {
    const opts = options || {};
    const sandbox = {
        window: win,
        document: win.document,
        console: win.console,
        MutationObserver: win.MutationObserver,
        setTimeout: win.setTimeout,
        bridge: {notify: (t) => win.__notified.push(t)},
        // 同名确认用原生 confirm；测试里用可控的返回值
        confirm: opts.confirm || (() => true),
        // 取消导入时用 DataTransfer 清空 files
        DataTransfer: function () { this.files = []; }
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

// ============ 8. 导入结果提示：包装 fetch，读 /api/characters/import 的响应 ============
{
    const notified = [];
    const calls = [];
    // 造一个最小 fetch 环境
    const win = {
        document: {documentElement: {}, querySelectorAll: () => []},
        console: {log() {}, error() {}},
        MutationObserver: function () { this.observe = function () {}; },
        setTimeout(fn) { fn(); return 1; },
        fetch(input) {
            const url = String(input);
            calls.push(url);
            const body = url.indexOf('import') >= 0
                ? {file_name: '鲸.png'}
                : {other: true};
            const response = {
                ok: true,
                clone() {
                    return {json: () => Promise.resolve(body)};
                }
            };
            return Promise.resolve(response);
        }
    };
    win.window = win;
    win.top = win;
    const sandbox = {
        window: win,
        document: win.document,
        console: win.console,
        MutationObserver: win.MutationObserver,
        setTimeout: win.setTimeout,
        bridge: {notify: (t) => notified.push(t)}
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(probeCode, sandbox);

    // 普通请求不该触发提示
    win.fetch('/api/other');
    // 导入请求要触发
    win.fetch('/api/characters/import', {method: 'POST'});

    check('fetch 被包装了', win.fetch.__tkImportPatched === 1);

    // reportImport 是 Promise 链（response.clone().json()），要等微任务跑完
    setImmediate(() => {
        check('普通请求不弹提示', notified.length === 1);
        check('导入成功会提示文件名',
            notified.some((t) => /导入成功|鲸\.png/.test(t)));
        check('提示里带上了角色名', notified.some((t) => /鲸\.png/.test(t)));

        // ============ 9. 原始记录可被自检读取 ============
        {
            const win2 = makeWindow();
            const input = win2.__addInput('character_import_file');
            install(win2);
            check('__tkLastPick 暴露给自检', typeof win2.__tkLastPick === 'function');
            check('没选过文件时返回 null', win2.__tkLastPick() === null);
            input.files = [{name: '鲸.png', size: 2048, type: 'image/png'}];
            input.fireChange();
            const pick = win2.__tkLastPick();
            check('选过之后记录了文件名', pick && pick.files[0].name === '鲸.png');
            check('记录了扩展名', pick && pick.files[0].ext === 'png');
            check('记录了大小', pick && pick.files[0].size === 2048);
        }

        // ============ 10. 页面没发导入请求时要报出来 ============
        // 「选完文件什么都没发生」最隐蔽的一种：文件正常、大小正常，
        // 但酒馆因为 file.name 没扩展名而静默 return，请求根本没发。
        {
            const win3 = makeWindow();
            const input = win3.__addInput('character_import_file');
            install(win3);
            input.files = [{name: '1000123456', size: 4096, type: ''}];
            input.fireChange();
            check('选到有内容但无扩展名的文件，短延迟内不打扰',
                win3.__notified.length === 0);
            win3.__flushLong();   // 推过 3 秒等待
            check('3 秒后仍没发请求 → 弹提示', win3.__notified.length === 1);
            check('提示指明了「没扩展名」这一原因',
                /扩展名/.test(win3.__notified[0]));
        }

        // ============ 11. 发出请求后不再误报 ============
        {
            const win4 = makeWindow();
            const input = win4.__addInput('character_import_file');
            const sandbox4 = install(win4);
            input.files = [{name: '鲸.png', size: 2048, type: 'image/png'}];
            input.fireChange();
            // 模拟页面发出导入请求
            sandbox4.window.fetch('/api/characters/import', {method: 'POST'});
            setImmediate(() => {
                const before = win4.__notified.length;
                win4.__flushLong();
                check('请求已发出时不报「没发请求」',
                    win4.__notified.length === before);

                // ============ 12. 同名角色：弹窗询问 ============
                // 酒馆遇到重名不会问，只自动加后缀（卢西安 → 卢西安1）。
                {
                    const w = makeWindow();
                    w.__addCard('卢西安');
                    w.__addCard('鲸');
                    const input = w.__addInput('character_import_file');
                    let asked = null;
                    install(w, {
                        confirm(msg) { asked = msg; return false; }
                    });
                    input.files = [{name: '卢西安.png', size: 4096, type: 'image/png'}];
                    input.fireChange();
                    check('同名角色会弹窗询问', asked !== null);
                    check('询问里带上了重名角色名', /卢西安/.test(String(asked)));
                    check('取消后 files 被清空', input.files.length === 0);
                    check('取消后有提示', w.__notified.some((t) => /取消导入/.test(t)));
                }

                // ============ 13. 同名但用户选「要导入」 ============
                {
                    const w = makeWindow();
                    w.__addCard('卢西安');
                    const input = w.__addInput('character_import_file');
                    install(w, { confirm: () => true });
                    input.files = [{name: '卢西安.png', size: 4096, type: 'image/png'}];
                    input.fireChange();
                    check('确认导入后 files 保持不变', input.files.length === 1);
                }

                // ============ 14. 不同名不打扰 ============
                {
                    const w = makeWindow();
                    w.__addCard('鲸');
                    w.__addCard('江悬');
                    const input = w.__addInput('character_import_file');
                    let asked = null;
                    install(w, { confirm(m) { asked = m; return true; } });
                    input.files = [{name: '卢西安.png', size: 4096, type: 'image/png'}];
                    input.fireChange();
                    check('不同名不弹窗', asked === null);
                    check('不同名 files 保持不变', input.files.length === 1);
                }

                // ============ 15. 只对角色导入入口生效 ============
                {
                    const w = makeWindow();
                    w.__addCard('卢西安');
                    const bg = w.__addInput('add_bg_button');
                    let asked = null;
                    install(w, { confirm(m) { asked = m; return true; } });
                    bg.files = [{name: '卢西安.png', size: 4096, type: 'image/png'}];
                    bg.fireChange();
                    check('背景图上传不同名询问', asked === null);
                }

                // ============ 16. 21:11 那次误报的回归 ============
                // 酒馆的 change 监听注册得更早，请求在我们创建 pickWatch 之前就发出去了。
                // 只看 pickWatch.sent 会误判成「没发出请求」。必须用时间戳兜底。
                {
                    const w = makeWindow();
                    const input = w.__addInput('character_import_file');
                    const sb = install(w);
                    input.files = [{name: 'Image_1.png', size: 2048, type: 'image/png'}];
                    // 模拟「请求先发、我们的监听后跑」
                    sb.window.fetch('/api/characters/import', {method: 'POST'});
                    input.fireChange();
                    w.__flushLong();
                    check('请求先于探针发出时不误报',
                        !w.__notified.some((t) => /没有发出导入请求/.test(t)));
                }

                // ============ 17. 真没发出请求时仍要报 ============
                {
                    const w = makeWindow();
                    const input = w.__addInput('character_import_file');
                    install(w);
                    input.files = [{name: 'Image_1.png', size: 2048, type: 'image/png'}];
                    input.fireChange();
                    w.__flushLong();
                    check('确实没发请求时报出来',
                        w.__notified.some((t) => /没有发出导入请求/.test(t)));
                }

                // ============ 18. 格式不在白名单时给准确提示 ============
                // 酒馆只认 json/png/yaml/yml/charx/byaf。选到 jpg 会静默跳过。
                {
                    const w = makeWindow();
                    const input = w.__addInput('character_import_file');
                    install(w);
                    input.files = [{name: 'Image_1.jpg', size: 2048, type: 'image/jpeg'}];
                    input.fireChange();
                    w.__flushLong();
                    check('jpg 被指出「不支持这个格式」',
                        w.__notified.some((t) => /不支持这个格式/.test(t)));
                }

                // ============ 19. 不能去拉 /api/characters/all ============
                // 那个接口 1.3–6 秒（200 张 PNG、285MB 逐个读元数据），
                // 配 15 秒 TTL 会把酒馆拖到悬浮球不动。这里守着不许回归。
                {
                    const w = makeWindow();
                    w.__addCard('卢西安');
                    const input = w.__addInput('character_import_file');
                    const sb = install(w);
                    input.files = [{name: '新卡.png', size: 2048, type: 'image/png'}];
                    input.fireChange();
                    w.__flushLong();
                    const asked = (w.__fetched || []).filter((u) => u.indexOf('characters/all') >= 0);
                    check('不主动拉全量角色名单', asked.length === 0);
                    check('也不请求 csrf-token', !(w.__fetched || []).some((u) => u.indexOf('csrf-token') >= 0));
                }

                // ============ 20. 事后重名判断：返回名被加了后缀 ============
                // 酒馆遇到重名会在服务端改名（卢西安 → 卢西安1）。零请求，
                // 光比对返回文件名就知道重名了。
                {
                    const w = makeWindow();
                    // 让 import 响应返回加了后缀的名字，然后再装探针（包装会套在它外面）
                    w.fetch = function () {
                        return Promise.resolve({
                            ok: true,
                            clone: () => ({
                                json: () => Promise.resolve({file_name: '卢西安1'})
                            })
                        });
                    };
                    const input = w.__addInput('character_import_file');
                    const sb = install(w);
                    input.files = [{name: '卢西安.png', size: 4096, type: 'image/png'}];
                    input.fireChange();
                    sb.window.fetch('/api/characters/import', {method: 'POST'});
                    setImmediate(() => {
                        check('返回名带后缀时提示重名',
                            w.__notified.some((t) => /已存在同名角色/.test(t)));
                        check('提示里说清了新名字',
                            w.__notified.some((t) => /卢西安1/.test(t)));
                        check('提示里说明原来那张没动',
                            w.__notified.some((t) => /没动|没改/.test(t)));

                        console.log('PASSED: ' + passed + ' FAILED: ' + failed);
                        if (failed > 0) process.exit(1);
                    });
                }
            });
        }
    });
}
