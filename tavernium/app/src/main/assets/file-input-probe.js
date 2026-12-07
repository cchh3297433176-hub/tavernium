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
                } else {
                    console.log('[tk-file] picked ' + names);
                }
                return;
            }
            // 文件数量没变但内容变了，说明同一个文件重选，不重复提示
            console.log('[tk-file] reselected ' + names);
        } catch (e) {
        }
    }

    function attach(input) {
        try {
            if (!input || input.__tkFileProbe) return;
            input.__tkFileProbe = 1;
            var before = 0;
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
    try {
        if (typeof MutationObserver === 'function' && document.documentElement) {
            new MutationObserver(function () {
                scan();
            }).observe(document.documentElement, {childList: true, subtree: true});
        }
    } catch (e) {
    }
})();
