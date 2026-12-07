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
                // 等页面自己的 change 处理跑完，再看它有没有把提示吞掉
                setTimeout(function () {
                    check(input, prev);
                }, MIN_WAIT_MS);
            }, false);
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
