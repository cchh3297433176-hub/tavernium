/* 复现酒馆助手 iframe 里的导出：和 API 管理器的 exportConfigs 一模一样 */
(function () {
    'use strict';

    // 模拟 toastr：用来判断页面代码有没有走完
    window.__toasts = [];
    window.toastr = {
        success: function (m) { window.__toasts.push('success:' + m); },
        error: function (m) { window.__toasts.push('error:' + m); }
    };

    window.__exportConfigs = function () {
        try {
            var exportData = {
                version: '1.0',
                exportTime: new Date().toISOString(),
                configs: [{id: 'a', name: '[慧慧云] gemini-4-argon'}]
            };
            var jsonStr = JSON.stringify(exportData, null, 2);
            var blob = new Blob([jsonStr], { type: 'application/json' });
            var url = URL.createObjectURL(blob);
            var a = document.createElement('a');
            a.href = url;
            a.download = 'api-configs-export-2026-12-05.json';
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

    // 父页面用一个按钮触发它（模拟用户点「导出」）
    window.parent.postMessage({ type: 'iframe-ready' }, '*');
})();
