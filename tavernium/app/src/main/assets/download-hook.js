// 页面内下载接管：<a download> 指向 blob:/data: 的那些。
//
// WebView 自己没有 blob: 下载器。这类点击会落到 DownloadListener，被当成网络地址
// 去请求，最后变成「下载失败：unknown protocol: blob」。
//
// 还有一层更麻烦的：酒馆助手（JS-Slash-Runner）把脚本跑在同源 iframe 里，API 管理器
// 的「导出」就是在那儿 createElement('a') + a.click() 的。顶层 document 上装的 hook
// 碰不到那个 document，所以必须把同一套 hook 装进每个同源子框架——srcdoc / blob
// iframe 都继承父页面的源，contentWindow 可以直接访问。
//
// 本文件由 MainActivity.injectScripts 拼进带认证闭包的注入串里，因此可以直接用
// 闭包内的 bridge.saveBlob，token 不暴露到 window。
(function () {
    if (window.__tkBlobHooked) {
        // 已经装过：不能直接 return。页面每次重新注入都会带新的凭证，
        // 旧闭包里的 bridge 拿的是旧 token，原生侧校验不过会静默丢弃——
        // 表现就是「点了导出，什么也没发生」。这里换成新的 bridge 再走。
        if (typeof window.__tkRefreshBridge === 'function') {
            try {
                window.__tkRefreshBridge(bridge);
            } catch (e) {
            }
        }
        return;
    }
    window.__tkBlobHooked = 1;

    // 与原生侧 MAX_BLOB_BASE64_CHARS 保持一致：base64 是原文的 4/3
    var MAX_B64 = 64 * 1024 * 1024;
    // blob: URL -> {blob, win}：win 是创建它的 realm，读文件要用同一个 realm 的 FileReader
    var blobMap = {};

    /** 失败要说出来：静默失败比报错更难查，用户只会看到「点了没反应」。 */
    function fail(where, detail) {
        var text = '[下载] ' + where + '：' + detail;
        try {
            console.error('[tk-dl] ' + where + ': ' + detail);
        } catch (e) {
        }
        var notified = false;
        try {
            if (bridge && typeof bridge.notify === 'function'
                    && window.TavernKeep && typeof window.TavernKeep.notify === 'function') {
                bridge.notify(text);
                notified = true;
            }
        } catch (e) {
        }
        // 桥断了（接口对象没了）时 notify 也调不通，用户一个提示都看不到。
        // 退回 alert，它走的是 WebView 自己的对话框，不依赖原生接口。
        if (!notified) {
            try {
                if (typeof alert === 'function') {
                    alert(text);
                }
            } catch (e2) {
            }
        }
    }

    function canSave() {
        return !!(window.TavernKeep && window.TavernKeep.saveBlob);
    }

    function save(name, mime, b64) {
        if (!b64) {
            fail('导出', '文件内容为空');
            return false;
        }
        if (b64.length > MAX_B64) {
            fail('导出', '文件过大（超过 ' + Math.floor(MAX_B64 / 1024 / 1024 * 3 / 4) + 'MB）');
            return false;
        }
        if (!canSave()) {
            fail('导出', '原生接口不可用');
            return false;
        }
        try {
            bridge.saveBlob(name, mime, b64);
            // 原生侧落盘成功与否是异步的，这里只能确认「已交给原生」。
            // 原生的 Toast（已保存到下载/SillyTavern）是最终确认。
            console.log('[tk-dl] saveBlob sent: ' + name + ' ' + Math.round(b64.length / 1024) + 'KB');
            return true;
        } catch (e) {
            fail('导出', (e && e.message) || String(e));
            return false;
        }
    }

    /** 用创建该 blob 的那个 realm 的 FileReader 读，跨 realm 的 Blob 不能混用。 */
    function saveBlob(win, name, blob) {
        if (!blob) {
            fail('导出', 'blob 内容为空');
            return false;
        }
        // 已经预读好的（patchBlobUrls 里同步转的）：直接落盘，不受 revoke 影响
        if (blob.__tkB64) {
            return save(name, blob.__tkMime || 'application/octet-stream', blob.__tkB64);
        }
        try {
            var Reader = (win && win.FileReader) || FileReader;
            var reader = new Reader();
            reader.onload = function () {
                try {
                    var text = String(reader.result);
                    var comma = text.indexOf(',');
                    save(name, blob.type || 'application/octet-stream',
                        comma >= 0 ? text.slice(comma + 1) : '');
                } catch (e) {
                    fail('导出', '读取文件内容失败：' + ((e && e.message) || e));
                }
            };
            reader.onerror = function () {
                // 最常见的成因：blob 已被页面 revoke，或跨 realm 读不了
                fail('导出', '文件已被页面释放，读取失败');
            };
            reader.readAsDataURL(blob);
            return true;
        } catch (e) {
            return false;
        }
    }

    function saveData(name, href) {
        var comma = href.indexOf(',');
        if (comma < 0) return false;
        var meta = href.slice(5, comma);
        if (meta.indexOf('base64') < 0) return false;
        var mime = meta.split(';')[0] || 'application/octet-stream';
        return save(name, mime, href.slice(comma + 1));
    }

    /** 早于本脚本创建的 blob URL 没进表，只能在该框架里重新取一次。 */
    function fetchInto(win, name, href) {
        var target = (win && win.fetch) ? win : window;
        var promise;
        try {
            promise = target.fetch(href);
        } catch (e) {
            fail('导出', '取不到 blob 内容');
            return false;
        }
        promise.then(function (response) {
            return response.blob();
        }).then(function (blob) {
            saveBlob(win, name, blob);
        }).catch(function (e) {
            fail('导出', 'blob 读取失败：' + ((e && e.message) || String(e)));
        });
        return true;
    }

    /** 接住一个带 download 属性的 <a>；接住了返回 true，调用方负责 preventDefault。 */
    function handle(win, anchor) {
        if (!anchor || !anchor.download) return false;
        var name = anchor.download || 'download';
        var href = anchor.href || '';
        if (href.indexOf('data:') === 0) return saveData(name, href);
        if (href.indexOf('blob:') !== 0) return false;
        var entry = blobMap[href];
        if (entry) return saveBlob(entry.win || win, name, entry.blob);
        return fetchInto(win, name, href);
    }

    function docOf(win) {
        try {
            if (win && win.document) return win.document;
        } catch (e) {
        }
        try {
            if (win === window) return document;
        } catch (e) {
        }
        return null;
    }

    function onDocumentClick(win) {
        return function (event) {
            var target = event && event.target;
            if (!target || !target.closest) return;
            var anchor = target.closest('a');
            if (!anchor || !anchor.download) return;
            // 只拦默认行为：页面自己在 click 上挂的处理（埋点、状态更新）照常跑，
            // 我们只负责不让它落到浏览器的下载流程里。
            if (handle(win, anchor)) {
                event.preventDefault();
            }
        };
    }

    /**
     * 在某个 realm 里登记 createObjectURL。
     *
     * <p>这里必须**同步**把内容读出来，不能等到点击时才读。原因看酒馆的写法
     * （public/scripts/utils.js:405）：</p>
     *
     * <pre>
     * a.href = URL.createObjectURL(file);
     * a.download = fileName;
     * a.click();
     * URL.revokeObjectURL(a.href);   // ← 紧接着同一帧就 revoke 了
     * </pre>
     *
     * <p>点击里再用 FileReader 异步读，onload 触发时 blob 早已被 revoke，
     * 读出来是空的；退回 fetch(blobUrl) 更是一定失败。这就是「导出点了没反应」
     * 的真正原因——钩子接住了，但读不出内容，而且失败被吞掉。</p>
     *
     * <p>同步读取用 XHR + <code>responseType='blob'</code> 并设 <code>async=false</code>，
     * 只有这条路能在同一帧内拿到字节。主线程同步等待对几十 KB 的导出文件可以接受；
     * 超过 {@link #SYNC_READ_MAX} 的大文件跳过预读，仍走点击时的异步路径。</p>
     */
    function patchBlobUrls(win) {
        try {
            var urls = win && win.URL;
            var create = urls && urls.createObjectURL;
            if (typeof create === 'function' && !urls.__tkDlCreate) {
                urls.__tkDlCreate = 1;
                urls.createObjectURL = function (object) {
                    var url = create.call(this, object);
                    try {
                        // 优先用该 realm 的 Blob；测试沙箱里 Blob 只挂在全局上
                        var ctor = (win && win.Blob) || (typeof Blob !== 'undefined' ? Blob : null);
                        if (ctor && object instanceof ctor) {
                            var entry = {blob: object, win: win};
                            blobMap[url] = entry;
                            preload(win, url, entry);
                        }
                    } catch (e) {
                    }
                    return url;
                };
            }
            var revoke = urls && urls.revokeObjectURL;
            if (typeof revoke === 'function' && !urls.__tkDlRevoke) {
                urls.__tkDlRevoke = 1;
                urls.revokeObjectURL = function (url) {
                    // 只删表项；预读出来的 base64 挂在 blob 对象上，不受 revoke 影响
                    try {
                        delete blobMap[url];
                    } catch (e) {
                    }
                    return revoke.call(this, url);
                };
            }
        } catch (e) {
        }
    }

    /** 同步读上限：超过就放弃预读，避免大文件卡住主线程。 */
    var SYNC_READ_MAX = 4 * 1024 * 1024;

    /**
     * 把 blob 内容同步转成 base64 挂到 blob 对象上。
     *
     * <p>失败不抛异常、不弹提示——预读只是加速，真正落盘仍由点击时的路径决定。
     * 预读失败时点击那边会走 FileReader，那个路径有提示。</p>
     */
    function preload(win, url, entry) {
        var blob = entry.blob;
        if (!blob || typeof blob.size !== 'number') return;
        if (blob.size > SYNC_READ_MAX) return;
        try {
            var Xhr = (win && win.XMLHttpRequest) || XMLHttpRequest;
            var xhr = new Xhr();
            xhr.open('GET', url, false);   // 同步：必须在这一帧读完
            xhr.responseType = 'blob';
            xhr.send(null);
            var got = xhr.response;
            if (!got) return;
            var Reader = (win && win.FileReader) || FileReader;
            var reader = new Reader();
            reader.onload = function () {
                try {
                    var text = String(reader.result);
                    var comma = text.indexOf(',');
                    if (comma >= 0) {
                        blob.__tkB64 = text.slice(comma + 1);
                        blob.__tkMime = blob.type || 'application/octet-stream';
                    }
                } catch (e) {
                }
            };
            reader.readAsDataURL(got);
        } catch (e) {
            // 同步 XHR 在部分环境被禁；预读失败就交给点击时的异步路径
        }
    }

    /**
     * 把 hook 装进一个窗口。
     *
     * <p>原型上的 click 覆盖挂在 realm 上，document 换了也不会掉；document 上的
     * 捕获监听则按文档重新挂——srcdoc 框架从 about:blank 换到真实文档时会重建。</p>
     */
    function install(win) {
        if (!win) return;
        patchBlobUrls(win);
        try {
            var proto = win.HTMLAnchorElement && win.HTMLAnchorElement.prototype;
            if (proto && typeof proto.click === 'function' && !proto.__tkDlPatched) {
                proto.__tkDlPatched = 1;
                var original = proto.click;
                proto.click = function () {
                    var traced = false;
                    try {
                        // 只在真的带 download 时才动，其余原样透传
                        if (this.download) {
                            traced = true;
                            var href = String(this.href || '');
                            var scheme = href.slice(0, href.indexOf(':') + 1);
                            var handled = handle(win, this);
                            // 把每一次尝试都记下来：接住了记 OK，没接住记原因。
                            // 静默失败是这轮排查最大的障碍，这里必须说出来。
                            if (handled) {
                                console.log('[tk-dl] anchor.click handled: ' + this.download
                                    + ' (' + scheme + ')');
                                return;
                            }
                            console.warn('[tk-dl] anchor.click NOT handled: download=' + this.download
                                + ' scheme=' + scheme
                                + ' inBlobMap=' + !!(blobMap[href])
                                + ' hasFetch=' + (typeof win.fetch === 'function'));
                        }
                    } catch (e) {
                        console.error('[tk-dl] anchor.click threw: ' + ((e && e.message) || e));
                    }
                    try {
                        return original.apply(this, arguments);
                    } catch (e2) {
                        if (traced) {
                            console.error('[tk-dl] native click threw: ' + ((e2 && e2.message) || e2));
                        }
                        throw e2;
                    }
                };
            }
        } catch (e) {
        }
        try {
            var doc = docOf(win);
            if (doc && doc.addEventListener && doc.__tkDlDoc !== 1) {
                doc.__tkDlDoc = 1;
                doc.addEventListener('click', onDocumentClick(win), true);
            }
        } catch (e) {
        }
    }

    /** 递归进子框架：酒馆助手的脚本跑在 iframe 里，导出也在那儿点。 */
    function scanDocument(doc, depth) {
        if (!doc || depth > 4) return;
        var frames;
        try {
            frames = doc.querySelectorAll('iframe, frame');
        } catch (e) {
            return;
        }
        for (var i = 0; i < frames.length; i++) {
            var frame = frames[i];
            var child = null;
            try {
                child = frame.contentWindow;
            } catch (e) {
            }
            if (child) {
                install(child);
                try {
                    scanDocument(child.document, depth + 1);
                } catch (e) {
                }
            }
            // 框架里的文档是后加载的：srcdoc 落地时窗口换过一次，装完还得再来一遍
            try {
                if (frame.__tkDlLoad !== 1) {
                    frame.__tkDlLoad = 1;
                    frame.addEventListener('load', function () {
                        try {
                            install(this.contentWindow);
                            scanDocument(this.contentWindow.document, 1);
                        } catch (e) {
                        }
                    });
                }
            } catch (e) {
            }
        }
    }

    function scanFrames() {
        try {
            scanDocument(document, 0);
        } catch (e) {
        }
    }

    install(window);

    /**
     * 重新注入时换掉旧闭包里的 bridge。
     *
     * <p>页面每次导航/重注入都会带新凭证，而钩子的原型补丁和监听器只装一次，
     * 它们闭包里捕获的还是第一次那份 bridge。不换，原生侧就会因为 token 过期
     * 静默丢弃——用户看到的是「点了没反应」。</p>
     */
    window.__tkRefreshBridge = function (next) {
        if (next) {
            bridge = next;
        }
    };

    /**
     * 原生兜底入口：DownloadListener 收到 blob: 地址时调这里把字节要回去。
     *
     * <p>正常路径下走不到——点击在页面里就被接住了。只有框架还没装好 hook、
     * 或者锚点是别的方式触发时才会落到这里，比直接报「unknown protocol」好。</p>
     */
    window.__tkResolveDownload = function (url, name) {
        if (typeof url !== 'string') return false;
        name = name || 'download';
        if (url.indexOf('data:') === 0) return saveData(name, url);
        if (url.indexOf('blob:') !== 0) return false;
        var entry = blobMap[url];
        if (entry) return saveBlob(entry.win || window, name, entry.blob);
        return fetchInto(window, name, url);
    };

    scanFrames();

    // 子框架是打开面板时才创建的：DOM 一变就补装一次，但要节流。
    // 原来 300ms，太密：酒馆聊天时 DOM 每几十毫秒变一次（流式输出、悬浮球动画），
    // 再加上 file-input-probe 也挂了一个 MutationObserver，两个一起扫会把主线程
    // 慢慢拖死——「用一会儿就卡、清缓存才恢复」就有这一份。
    // 1 秒足够：导出是用户主动点的，框架早就建好了；真漏了还有 click 兜底。
    var scanPending = false;
    function scheduleScan() {
        if (scanPending) return;
        scanPending = true;
        try {
            setTimeout(function () {
                scanPending = false;
                scanFrames();
            }, 1000);
        } catch (e) {
            scanPending = false;
        }
    }

    try {
        if (typeof MutationObserver === 'function' && document.documentElement) {
            new MutationObserver(scheduleScan).observe(document.documentElement, {
                childList: true,
                subtree: true
            });
        }
    } catch (e) {
    }
    try {
        if (typeof setInterval === 'function') {
            // 定时兜底：框架漏装时最多漏 10 秒。原来 3 秒一次太频繁，
            // 每次都遍历全部 iframe 的 contentWindow 和 document。
            setInterval(scanFrames, 10000);
        }
    } catch (e) {
    }

    console.log('[TavernKeep] download hook injected');
})();
