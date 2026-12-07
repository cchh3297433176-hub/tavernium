// 文件选择探针：把「选了文件但页面拿不到内容」从静默变成可见。
//
// SillyTavern 的导入是这么走的（public/script.js:12004 起）：
//   $('#character_import_file').on('change', ...)
//     → if (!e.target.files.length) return;        ← 静默返回，无提示
//     → importCharacter(file)                      ← 扩展名不对也静默返回
//
// WebView 里 allowContentAccess 关掉时，content:// 的文件渲染进程读不了，
// 拿到的 File 大小为 0 或者 files 直接为空；两条路径都不弹任何东西，
// 用户看到的就是「选了 png，什么都没发生」。
//
// 这里只在 change 之后检查一次，发现异常就通过原生桥弹提示，
// 正常路径完全不干预——不碰页面自己的处理逻辑。
(function () {
    if (window.__tkFileProbe) return;
    window.__tkFileProbe = 1;

    var MIN_WAIT_MS = 400;

    /** 最近一次 change 的原始记录，供「钩子自检」展示，不用翻日志。 */
    var lastPick = null;
    window.__tkLastPick = function () {
        return lastPick;
    };

    /**
     * 上一次选择之后，页面有没有真的把 /api/characters/import 请求发出去。
     *
     * <p>这是区分「页面没收到文件」和「收到了但酒馆自己静默 return」的唯一办法：
     * 前者请求根本不会发，后者也不会发——但两者的文件状态完全不同。</p>
     */
    var pickWatch = null;   // { at, files: [{name, size, ext}], sent: false }
    var IMPORT_WAIT_MS = 3000;
    /** 最近一次 /api/characters/import 发出的时间戳（毫秒）。 */
    var lastImportSentAt = 0;

    /**
     * 全量角色名缓存。
     *
     * <p><b>故意留空、不要启用。</b>曾经用 {@code POST /api/characters/all} 预加载
     * 全量名单来解决分页漏判，实测这个接口要 1.3–6 秒（服务端要 readdirSync 再对
     * 200 张 PNG、285MB 逐个读元数据），配合 15 秒 TTL + 导入后强刷，直接把酒馆拖卡：
     * 悬浮球 gif 停住、切界面卡死都是它造成的。</p>
     *
     * <p>现在只靠列表 DOM 判断（当前页，零开销）。重名的完整判定放到导入之后——
     * 服务端返回的 {@code file_name} 和请求的文件名不一致就说明被加了后缀，
     * 那时再提示，成本为零。</p>
     */
    var knownNames = null;
    var namesLoading = false;
    var namesLoadedAt = 0;
    var NAMES_TTL_MS = 15000;

    function notify(text) {
        try {
            if (bridge && typeof bridge.notify === 'function') {
                bridge.notify(text);
            }
        } catch (e) {
        }
        try {
            console.error('[tk-file] ' + text);
        } catch (e) {
        }
    }

    /** 一句话描述这批文件的真实情况，便于日志定位。 */
    function describe(input) {
        var files = input.files || [];
        var parts = [];
        for (var i = 0; i < files.length && i < 5; i++) {
            parts.push(files[i].name + ' (' + files[i].size + 'B, ' + (files[i].type || '?') + ')');
        }
        return parts.join('; ');
    }

    function check(input, before) {
        try {
            if (!input || !input.files) return;
            var files = input.files;
            // 用户取消了选择：files 为空、也没有新文件名，属于正常情况，不打扰
            if (files.length === 0) {
                return;
            }
            var names = describe(input);
            if (files.length !== before) {
                // 每个文件都读不出内容：allowContentAccess 关闭时的典型表现
                var allEmpty = true;
                for (var i = 0; i < files.length; i++) {
                    if (files[i].size > 0) {
                        allEmpty = false;
                        break;
                    }
                }
                if (allEmpty) {
                    notify('文件读不到内容：' + names
                        + '。如果一直这样，换从「文件」应用选，别从云盘/相册选');
                    return;
                }
                console.log('[tk-file] picked ' + names);

                // 文件读得到：页面接下来应该发 /api/characters/import。
                // 3 秒内没发出去，就是酒馆自己的静默 return —— 最常见的原因是
                // file.name 没有扩展名（importCharacter 第一行判断），或者 change
                // 处理里 files 被认为为空。这两种都不会弹任何提示。
                var exts = [];
                for (var j = 0; j < files.length && j < 8; j++) {
                    var e = (String(files[j].name).match(/\.(\w+)$/) || [])[1];
                    exts.push(e ? e.toLowerCase() : null);
                }
                var pickedAt = Date.now();
                pickWatch = {at: pickedAt, files: docsOf(files), sent: false, checked: false};
                setTimeout(function () {
                    try {
                        if (!pickWatch || pickWatch.at !== pickedAt) return;
                        if (pickWatch.sent) return;
                        // 关键：不能只看 pickWatch.sent。酒馆的 change 处理注册得更早、
                        // 跑在我们前面，请求可能在 pickWatch 创建之前就发出去了。
                        // 用时间戳兜底——这次选择之后发过 import 请求就算正常。
                        if (lastImportSentAt >= pickedAt) return;
                        pickWatch.checked = true;
                        var missingExt = exts.some(function (x) { return !x; });
                        var unsupported = exts.some(function (x) {
                            return x && ['json', 'png', 'yaml', 'yml', 'charx', 'byaf'].indexOf(x) < 0;
                        });
                        if (missingExt) {
                            notify('导入没进行：文件没有扩展名（' + names
                                + '）。酒馆靠扩展名判断类型，没有就直接跳过');
                        } else if (unsupported) {
                            notify('导入没进行：酒馆不支持这个格式（' + names
                                + '）。角色卡只能是 png、json、yaml、yml、charx、byaf');
                        } else {
                            notify('导入没进行：页面没有发出导入请求（已等 3 秒）。'
                                + '文件是 ' + names + '，可能是酒馆初始化未完成或页面报错');
                        }
                        console.warn('[tk-file] import request missing, pick=' + names);
                    } catch (e) {
                    }
                }, IMPORT_WAIT_MS);
                return;
            }
            // 文件数量没变但内容变了，说明同一个文件重选，不重复提示
            console.log('[tk-file] reselected ' + names);
        } catch (e) {
        }
    }

    /** 只取名字和大小，用于自检展示与「请求有没有发出」的判定。 */
    function docsOf(files) {
        var out = [];
        for (var i = 0; i < files.length && i < 8; i++) {
            out.push({name: files[i].name, size: files[i].size});
        }
        return out;
    }

    function attach(input) {
        try {
            if (!input || input.__tkFileProbe) return;
            input.__tkFileProbe = 1;
            var before = 0;
            // 捕获阶段先跑：同名检测要在酒馆自己的 change 处理之前完成。
            // 用户选「不导入」时把 files 清空，酒馆读到 files.length === 0
            // 会静默 return——正好是我们要的「这次不导」。
            // 只对角色导入入口生效，别影响背景图、头像那些上传。
            if (input.id === 'character_import_file') {
                input.addEventListener('change', function () {
                    nameExistsInImportedFiles(input);
                }, true);
            }
            input.addEventListener('change', function () {
                var current = input.files ? input.files.length : 0;
                var prev = before;
                before = current;
                // 立刻记一份原始事实：change 刚触发时的 name/size 才是页面真正拿到的
                raw(input);
                // 等页面自己的 change 处理跑完，再看它有没有把提示吞掉
                setTimeout(function () {
                    check(input, prev);
                }, MIN_WAIT_MS);
            }, false);
        } catch (e) {
        }
    }

    /**
     * 从角色列表 DOM 读出已存在的角色名。
     *
     * <p>{@code window.characters} 没有暴露到全局，只能从列表 DOM 拿。
     * 每个角色卡是 {@code .character_select}，名字在 {@code .ch_name}；
     * {@code .avatar} 的 title 里还带着 {@code File: xxx.png}，用它比名字更准。</p>
     *
     * <p>列表分页时只有当前页在 DOM 里，所以可能漏判——漏了也只是不提示，
     * 不会误拦，风险可控。</p>
     */
    function existingCharacterNames() {
        var names = [];
        try {
            var nodes = document.querySelectorAll(
                '#rm_print_characters_block .character_select');
            for (var i = 0; i < nodes.length; i++) {
                var node = nodes[i];
                try {
                    var title = node.querySelector('.avatar');
                    var t = title && title.getAttribute ? title.getAttribute('title') : null;
                    if (t) {
                        var m = String(t).match(/File:\s*(.+?)\.png/i);
                        if (m && m[1]) {
                            names.push(m[1].trim());
                            continue;
                        }
                    }
                    var nameEl = node.querySelector('.ch_name');
                    if (nameEl && nameEl.textContent) {
                        names.push(String(nameEl.textContent).trim());
                    }
                } catch (e) {
                }
            }
        } catch (e) {
        }
        return names;
    }

    /**
     * 异步拉全量角色名。
     *
     * <p><b>不要调用。</b>{@code POST /api/characters/all} 实测 1.3–6 秒
     * （200 张 PNG、285MB 逐个读元数据），调用一次整站就卡一下。
     * 留着只为说明「为什么不用这条路」，见 knownNames 的注释。</p>
     */
    function loadAllNames(force) {
        return;
        try {
            if (namesLoading) return;
            if (!force && knownNames && (Date.now() - namesLoadedAt) < NAMES_TTL_MS) return;
            if (typeof fetch !== 'function') return;
            namesLoading = true;
            fetch('/csrf-token', {method: 'GET'}).then(function (r) {
                return r.json();
            }).then(function (d) {
                var tok = d && d.token;
                if (!tok) throw new Error('no csrf token');
                return fetch('/api/characters/all', {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json', 'X-CSRF-Token': tok},
                    body: '{}'
                });
            }).then(function (r) {
                return r.json();
            }).then(function (list) {
                var names = {};
                var n = 0;
                for (var i = 0; i < (list ? list.length : 0); i++) {
                    try {
                        var file = String((list[i] && list[i].avatar) || '');
                        var base = file.replace(/\.(png|json)$/i, '').trim();
                        if (base) {
                            names[base] = 1;
                            n++;
                        }
                    } catch (e) {
                    }
                }
                knownNames = names;
                namesLoadedAt = Date.now();
                namesLoading = false;
                console.log('[tk-file] names loaded: ' + n);
            }).catch(function (e) {
                namesLoading = false;
                console.log('[tk-file] names load failed: ' + ((e && e.message) || e));
            });
        } catch (e) {
            namesLoading = false;
        }
    }

    /**
     * 选中的文件里有没有和现有角色重名的；有就弹窗问要不要继续。
     *
     * <p>返回 true 表示继续导入；false 表示用户选了取消，调用方已经清空 files。</p>
     *
     * <p>酒馆本身遇到重名不会询问，只在服务端自动加后缀（卢西安 → 卢西安1），
     * 静默多出一张卡。这里补上询问。</p>
     *
     * <p>只看列表 DOM（零开销）。分页时只有当前页，可能漏判——漏了就交给导入后的
     * {@link reportDuplicateByResult} 兜底，那次是零成本且 100% 准的。
     * 不要为了覆盖分页去拉全量名单，那个接口 1–6 秒，会把整个酒馆拖卡。</p>
     */
    function nameExistsInImportedFiles(input) {
        try {
            var files = input.files || [];
            if (files.length === 0) return true;
            var existing = existingCharacterNames();
            if (existing.length === 0) return true;
            var hits = [];
            for (var i = 0; i < files.length && i < 8; i++) {
                var name = String(files[i].name || '')
                    .replace(/\.(png|json|yaml|yml|charx|byaf)$/i, '');
                if (!name) continue;
                var dup = false;
                for (var j = 0; j < existing.length; j++) {
                    if (existing[j] === name) {
                        dup = true;
                        break;
                    }
                }
                if (dup) hits.push(name);
            }
            if (hits.length === 0) return true;
            var msg = '已存在同名角色：' + hits.join('、')
                + '\n\n继续导入会多出一张新卡（文件名会自动加后缀），不会覆盖原来那张。'
                + '\n\n要导入吗？';
            var ok = true;
            try {
                ok = typeof confirm === 'function' ? confirm(msg) : true;
            } catch (e) {
                ok = true;
            }
            if (ok) {
                console.log('[tk-file] duplicate confirmed: ' + hits.join(','));
                return true;
            }
            // 用户选了不导入：清空 files，酒馆的 change 处理会静默跳过
            try {
                input.value = '';
            } catch (e) {
            }
            try {
                if (typeof DataTransfer === 'function') {
                    input.files = new DataTransfer().files;
                }
            } catch (e) {
            }
            notify('已取消导入：' + hits.join('、') + '（同名角色还在）');
            console.log('[tk-file] duplicate cancelled: ' + hits.join(','));
            return false;
        } catch (e) {
            return true;
        }
    }

    /**
     * 把 change 事件里页面实际拿到的文件原样报出来，不判断、不推测。
     *
     * <p>酒馆的 importCharacter 靠 {@code file.name.match(/\.(\w+)$/)} 判断类型，
     * 拿不到扩展名就静默 return（script.js:10530 附近）。所以「name 到底是什么」
     * 是这条链路上最关键的一个值，必须原样记下来。</p>
     */
    function raw(input) {
        try {
            var files = input.files || [];
            if (files.length === 0) {
                lastPick = {id: input.id, count: 0, files: []};
                console.warn('[tk-file] change fired with 0 files (id=' + input.id + ')');
                return;
            }
            var parts = [];
            var records = [];
            for (var i = 0; i < files.length && i < 8; i++) {
                var f = files[i];
                var ext = (String(f.name).match(/\.(\w+)$/) || [])[1] || '(无扩展名)';
                parts.push('name="' + f.name + '" size=' + f.size
                    + ' type="' + (f.type || '') + '" ext=' + ext);
                records.push({name: f.name, size: f.size, type: f.type || '', ext: ext});
            }
            lastPick = {id: input.id, count: files.length, files: records};
            console.log('[tk-file] change id=' + input.id + ' count=' + files.length
                + ' | ' + parts.join(' | '));
        } catch (e) {
        }
    }

    function scan() {
        try {
            var inputs = document.querySelectorAll('input[type=file]');
            for (var i = 0; i < inputs.length; i++) {
                attach(inputs[i]);
            }
        } catch (e) {
        }
    }

    /**
     * 导入完成后按返回的文件名判断有没有重名。
     *
     * <p>酒馆遇到同名会在服务端加后缀（{@code 卢西安} → {@code 卢西安1}）。
     * 如果返回的 {@code file_name} 和我们提交的名字不一样，就说明原来那张还在、
     * 这次是多出来的一张。这样判断零额外请求，比预加载全量名单便宜得多。</p>
     */
    function reportDuplicateByResult(fileName) {
        try {
            var submitted = lastSubmittedName();
            if (!submitted) return;
            var got = String(fileName || '').replace(/\.png$/i, '').trim();
            if (!got || got === submitted) return;
            // 返回名和提交名不同：只可能是被加了后缀（重名）
            var text = '已存在同名角色「' + submitted + '」，这次导入成了「' + got
                + '」，原来那张没动';
            notify(text);
            console.log('[tk-file] ' + text);
        } catch (e) {
        }
    }

    /** 最近一次选中的文件名（去掉扩展名），供重名比对。 */
    function lastSubmittedName() {
        try {
            var pick = lastPick;
            if (!pick || !pick.files || pick.files.length === 0) return '';
            return String(pick.files[0].name || '')
                .replace(/\.(png|json|yaml|yml|charx|byaf)$/i, '')
                .trim();
        } catch (e) {
            return '';
        }
    }

    /**
     * 给 /api/characters/import 的响应补一条明确提示。
     *
     * <p>酒馆导入成功后走的是 {@code select_rm_info('char_import_no_toast', ...)}
     * （public/script.js:10519）——名字就写着 no_toast，它自己**不弹任何提示**，
     * 只刷新列表。用户很容易以为没成功。</p>
     *
     * <p>这里只读响应、不改响应：clone 一份自己解析，原 Response 原样返回给页面，
     * 不干扰酒馆自己的逻辑。失败时酒馆自己会弹 toastr，这里不重复。</p>
     */
    function reportImport(url, responsePromise) {
        // 请求发出去了：标记一下，3 秒的「没发出去」检测就不会误报
        if (pickWatch) {
            pickWatch.sent = true;
        }
        try {
            responsePromise.then(function (response) {
                try {
                    if (!response || !response.ok) return;
                    response.clone().json().then(function (data) {
                        try {
                            if (!data || data.error) return;
                            var name = data.file_name;
                            if (name === undefined) return;
                            var replaced = data.replaced || data.is_replaced || data.overwritten;
                            var text = replaced
                                ? '角色卡已覆盖：' + name
                                : '角色卡导入成功：' + name;
                            notify(text);
                            console.log('[tk-file] ' + text);
                            // 不再刷全量名单（那接口 1–6 秒，会把酒馆拖卡）。
                            // 改成比对返回的文件名：名字被加了后缀就说明重名。
                            reportDuplicateByResult(name);
                        } catch (e) {
                        }
                    }).catch(function () {
                    });
                } catch (e) {
                }
            }).catch(function () {
            });
        } catch (e) {
        }
    }

    function patchFetch(win) {
        try {
            if (!win || !win.fetch || win.fetch.__tkImportPatched) return;
            var original = win.fetch;
            var wrapped = function (input) {
                var url = '';
                try {
                    url = String(typeof input === 'string' ? input : (input && input.url) || '');
                } catch (e) {
                }
                var promise = original.apply(this, arguments);
                if (url.indexOf('/api/characters/import') >= 0) {
                    // 时间戳要在这里打：酒馆的 change 处理注册得比我们早，
                    // 请求可能发生在 pickWatch 创建之前。只靠 pickWatch.sent
                    // 会把「已经发出去了」误判成「没发出」——21:11 那次就是这样。
                    lastImportSentAt = Date.now();
                    if (pickWatch) {
                        pickWatch.sent = true;
                    }
                    reportImport(url, promise);
                }
                return promise;
            };
            wrapped.__tkImportPatched = 1;
            win.fetch = wrapped;
        } catch (e) {
        }
    }

    patchFetch(window);

    scan();

    /**
     * DOM 变化时补装探针，但必须节流。
     *
     * <p>酒馆聊天时 DOM 每几十毫秒就变一次（流式输出、悬浮球动画、状态刷新），
     * 而这个页面有 30+ 个 input[type=file]。不节流的话每变一次就全文档
     * querySelectorAll 扫一遍，跑久了主线程会被慢慢拖死——表现就是「用一会儿就卡」。</p>
     *
     * <p>1 秒一次足够：探针只关心「有没有新的 file input 出现」，
     * 晚一秒装上不影响用户（用户点导入前它会先扫一次）。</p>
     */
    var scanTimer = null;
    function scheduleScan() {
        if (scanTimer) return;
        try {
            scanTimer = setTimeout(function () {
                scanTimer = null;
                scan();
            }, 1000);
        } catch (e) {
            scanTimer = null;
        }
    }

    try {
        if (typeof MutationObserver === 'function' && document.documentElement) {
            new MutationObserver(scheduleScan).observe(document.documentElement, {
                childList: true, subtree: true
            });
        }
    } catch (e) {
    }

    // 不预加载全量名单：那个接口 1–6 秒，开页就拉会把酒馆拖卡。
    // 重名判断改成「事前看 DOM（零成本）+ 事后比对返回文件名（零成本）」。

    // 自检弹窗里能看到名单加载状态，排查时不用猜
    window.__tkNamesInfo = function () {
        return {
            loaded: !!knownNames,
            count: knownNames ? Object.keys(knownNames).length : 0,
            ageMs: namesLoadedAt ? (Date.now() - namesLoadedAt) : -1,
            lastImportSentAt: lastImportSentAt
        };
    };
})();
