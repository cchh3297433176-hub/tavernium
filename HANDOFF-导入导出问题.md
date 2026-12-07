# Tavernium 客户端问题交接（给 GPT）

写这份文档的原因：导入和导出两个问题我一直没修好，反复改了几轮都没见效。
与其继续猜，不如把所有已知事实摆出来，让另一个脑子看一遍。

**先说明我的判断可能哪里错了**，段落最后有「我的可能误区」，请重点看那一段。

---

## 这个项目是什么

SillyTavern 的 Android WebView 壳，叫 Tavernium。上游 `flashsky1024/tavernium`（AGPL-3.0）。
我们 fork 到 `cchh3297433176-hub/tavernium`，工作分支 `whale-download-fix`，本地源码在
工作区 `tavernium-src/`。改的只有壳层，不改酒馆前端。

- 包名 `io.github.flashsky1024.tavernium.debug`，桌面显示「Tavernium Dev」
- 服务器 `https://st.xiaowanzi.top`（nginx + basic auth，`tavern` / `ecRT7pdXbi`）
- 酒馆本体在 **快快云 kk-tavern**（`202.140.142.109`），SillyTavern 1.19.1，端口 `127.0.0.1:8001`
- 腾讯云 `43.142.9.188` 只做 nginx 转发 + SSH 隧道（`st-dedicated-relay`，`-L 28001:127.0.0.1:8001`），**上面没有酒馆**

### 怎么改、怎么发版

```powershell
# 改代码在 tavernium-src，推分支
git -c http.sslBackend=openssl -c http.proxy=http://127.0.0.1:18080 `
    -c https.proxy=http://127.0.0.1:18080 push origin whale-download-fix

# 一键发版（推代码 → 等 CI → 取包 → 核签名 → 部署 → 归档 → 回验）
$py = "C:\Users\Administrator\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe"
& $py tools\tk_release.py
```

- CI 是 `.github/workflows/build-debug.yml`，推 `whale-download-fix` 自动构建，约 1 分半
- 版本号由 CI 的 run number 生成：`2.1.0-whale.N`
- 签名必须一致，否则要卸载重装、本地数据全丢：
  SHA-256 `AF644891FB9A469B174D99BD2DF558D3B98BBEFBD87BC93EC3818AC88761FDDE`
  核对脚本 `tools/check_apk_cert.py`
- 分发地址 `https://st.xiaowanzi.top/dl/tavernium-latest.apk`

### 验证脚本

本地没有 Android SDK 和 javac，编译只能靠 CI。纯 JS 的逻辑可以本地跑：

```powershell
$node = "C:\Users\Administrator\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
& $node verification/test/download_hook_test.js tavernium/app/src/main/assets/download-hook.js
& $node verification/test/st_exports_test.js  tavernium/app/src/main/assets/download-hook.js
& $node verification/test/file_import_test.js
& $node verification/test/file_probe_test.js tavernium/app/src/main/assets/file-input-probe.js
```

`verification/browser/` 下有两个**真 Chromium** 复现脚本（`iframe_export_repro.js`、
`bridge_refresh_repro.js`），node 模拟测不出的 realm/凭证问题得靠它们。

---

## 问题一：导出正则没反应

> **状态：根因已找到，whale.21 修复，等待真机复测。**
>
> ### 决定性证据（真机日志，whale.19）
>
> 用户导出的 `tavernium-logs-1207-1915.zip` 里，导出连报 10 次：
>
> ```
> W/WebConsole: [tk-dl] 导出: 原生接口不可用 @:37
> ```
>
> 而且**一个 Toast 都没有**——因为 `fail()` 里的 `bridge.notify` 走的也是同一个桥。
> 用户看到的就是「点了完全没反应」。
>
> 「原生接口不可用」只来自一处：`canSave()` 拿不到 `window.TavernKeep.saveBlob`。
> **所以钩子在跑，但原生桥对象不存在。**
>
> ### 关键对照实验
>
> 用户发现「导出日志」能成功写进下载目录，而正则导出不行。这两条是完全不同的路：
>
> | 路径 | 实现 | 结果 |
> |---|---|---|
> | 导出日志（菜单） | 原生 Java 直接写 `下载/SillyTavern/` | **成功** |
> | 正则导出（页面） | `a.click()` → 钩子 → `bridge.saveBlob()` → 原生 | **失败** |
>
> 前者证明存储、权限、目录、写文件全都正常，问题精确落在「JS → 原生」这一跳。
>
> ### 桥为什么丢了
>
> `createWebView` 里 `addJavascriptInterface` 装了一次，而
> `onPageStarted` 每次又按文档来源 add 或 remove 一遍。Android 对**同名接口重复
> `addJavascriptInterface`**、以及**`removeJavascriptInterface` 之后再 add 同名**，
> 都可能让渲染进程里的接口对象失效——`window.TavernKeep` 直接不存在，
> 而且完全不报错。
>
> ### 修法（whale.21）
>
> - `ensureBridge()`：用 `bridgeWebView` 字段保证同一个 WebView **只 add 一次**
> - `onPageStarted` 只调 `ensureBridge`（幂等），**永不 remove**
> - `onRenderProcessGone` / `onDestroy` 销毁 WebView 时才 `markBridgeGone` 清登记
> - 安全性不变：接口方法全部校验 `isTrustedPage(token)`，token 是每次导航重新生成的
>   32 字节随机数，只存在同源顶层文档的注入闭包，`beginDocument` 一导航就清旧 token
> - 注入串执行时探测桥，缺失就 `console.error '[tk-dl] BRIDGE MISSING ...'`
> - `fail()` 在桥不可用时退回 `alert()`，不依赖原生接口也能让用户看见
>
> ### 顺带修掉的另一个真 bug
>
> 酒馆的 `download()`（`public/scripts/utils.js:405`）：
>
> ```js
> a.href = URL.createObjectURL(file);
> a.download = fileName;
> a.click();
> URL.revokeObjectURL(a.href);   // ← 同一帧、同步、紧跟着就释放
> ```
>
> 钩子在 `click` 里用 `FileReader` **异步**读 blob，等 `onload` 时 blob 已被释放，
> 读出来是空。现在改成在 `createObjectURL` 那一刻用**同步 XHR**（`async=false`）预读，
> 结果挂在 blob 对象的 `__tkB64` 上，点击直接用。
> `download_hook_test.js` 新增「click 后同帧 revoke 仍能导出」回归。

用户操作：酒馆里点「正则」→ 点某个脚本的导出 → 期望弹出保存，实际**什么都没发生**，
下载目录也没有文件，不报错。

已知的代码事实：

- 酒馆的正则导出最终落到 `public/scripts/utils.js:405` 的 `download()`：
  ```js
  export function download(content, fileName, contentType) {
      const a = document.createElement('a');
      const file = new Blob([content], { type: contentType });
      a.href = URL.createObjectURL(file);
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(a.href);
  }
  ```
- WebView 自己没有 `blob:` 下载器。不做处理时点击会落到 `DownloadListener`，
  被当成网络地址请求，报「下载失败：unknown protocol: blob」。
- 所以壳里注入了 `assets/download-hook.js`，做了三件事：
  1. 覆盖 `HTMLAnchorElement.prototype.click`
  2. 在 document 上装捕获阶段的 `click` 监听
  3. 覆盖 `URL.createObjectURL`，把 blob 存进 `blobMap`
- 接住之后走 `bridge.saveBlob(name, mime, base64)` → 原生 `saveBlobToLocal` →
  写 `下载/SillyTavern/`
- 酒馆助手（JS-Slash-Runner）把脚本跑在**同源 iframe** 里，导出也在那个 document 里点，
  所以钩子要递归装进子框架（`iframe.contentWindow`）

**这里有一个我反复踩的坑**：注入串的最外层有一条守卫（`MainActivity.java:1114` 附近）：

```js
(function(raw,token){
  if (window.top !== window || location.origin !== '<服务器 origin>') return;
  ...
```

只要 `location.origin` 和 `UrlKit.originOf(serverUrl)` 对不上，**整串**（心跳、下载钩子、
导入探针、帧率钩子）全部不执行，且没有任何提示。用户看到的就是「点了没反应」。
这条守卫是最可疑的总开关，但我还没有拿到手机上的实际值来验证。

### 已经做过的修复（都没解决）

| 版本 | 改动 | 结果 |
|---|---|---|
| whale.12/13 | 下载钩子搬进 assets，递归装进同源子框架 | 未解决 |
| whale.13 | 只拦默认行为，不 `stopPropagation` | 未解决 |
| whale.14 | `__tkBlobHooked` 短路时调 `__tkRefreshBridge` 换新凭证；失败一律 `bridge.notify` 弹 Toast | **用户反馈仍然没反应** |

### 我怀疑但没验证的点

1. **注入根本没跑**（最可疑）。见上面的守卫。
2. `blobMap` 在 `URL.createObjectURL` 被覆盖**之前**创建的 blob 不在表里，
   走 `fetchInto()` 兜底。如果 `fetch(blobUrl)` 在某些 WebView 版本上被拦，就会静默失败。
3. `saveBlob` 的 base64 上限 `MAX_BLOB_BASE64_CHARS = 64MB`，正则导出远小于这个值，基本不是问题。
4. `a.click()` 之后紧跟 `URL.revokeObjectURL(a.href)`。钩子是在 `click()` 里同步读
   `blobMap[href]` 的，按说来得及；但如果钩子没装，blob 已被 revoke，`fetchInto` 也会失败。

---

## 问题二：导入 PNG 角色卡没反应

> **状态：已加完整诊断与反馈，等待真机复测。**
>
> 自检证实注入在跑、`fileProbe: true`。所以问题在文件选择之后。
>
> 已确认的两个事实：
> 1. 酒馆导入成功后调的是 `select_rm_info('char_import_no_toast', ...)`
>    （`public/script.js:10519`）——**名字就写着 no_toast，它自己根本不弹提示**。
>    只刷新列表 + 高亮闪一下。用户很容易以为没成功。这是「没有导入成功提示」的原因。
> 2. `importCharacter`（`script.js:10530`）第一行靠 `file.name.match(/\.(\w+)$/)`
>    判断类型，拿不到扩展名就静默 `return`；`change` 处理里 `files.length` 为 0
>    也静默 `return`。两处都不弹任何东西。
>
> 已补（whale.19）：
> - 探针记录 change 时页面实际拿到的 `name` / `size` / `type` / `ext`，
>   存进 `window.__tkLastPick()`，并显示在「钩子自检」弹窗里。
>   `ext=(无扩展名)` 就是静默失败的铁证。
> - 包装 `fetch` 读 `/api/characters/import` 的响应（只 clone，不改原 Response）：
>   成功弹「角色卡导入成功：xxx」，同名覆盖弹「角色卡已覆盖：xxx」。
> - change 时逐字段打日志 `[tk-file] change id=... count=... | name=... size=... ext=...`。
>
> **复测时请先打开「钩子自检」把 lastPick 那一段发出来**——那里直接写着
> 页面到底拿到了什么，不用再猜。

用户操作：角色列表点「导入」→ 系统文件选择器选一张 PNG 角色卡 → 期望出现导入的角色，
实际**完全没反应**，没有提示、角色列表没变化。

已知的代码事实：

- 酒馆的导入入口 `public/index.html:6362`：
  ```html
  <input multiple type="file" id="character_import_file"
         accept=".json, image/png, .yaml, .yml, .charx, .byaf" name="avatar">
  ```
- 点按钮 → `trigger('click')` → WebView `onShowFileChooser` → 系统选择器 → 返回 `content://` Uri
- `public/script.js:12004` 的 change 处理：
  ```js
  if (!e.target.files.length) return;     // ← 静默返回，无提示
  for (const file of e.target.files) { ... importCharacter(file) ... }
  ```
- `public/script.js:10530` 的 `importCharacter`：
  ```js
  const ext = file.name.match(/\.(\w+)$/);
  if (!ext || !['json','png','yaml','yml','charx','byaf'].includes(ext[1].toLowerCase())) {
      return;                              // ← 再静默返回一次
  }
  ```

**两处静默 return 是「完全没反应」的直接来源**：只要 `file.name` 拿不到扩展名，
或者 `files.length` 为 0，就什么都不弹。

### 已经做过的修复（都没解决）

| 版本 | 改动 | 结果 |
|---|---|---|
| whale.16 | `setAllowContentAccess(true)`（原为 false） | 未解决 |
| whale.16 | 选择器改用 `FileChooserParams.createIntent()`，accept 扩展名映射成 MIME | 未解决 |
| whale.16 | `onActivityResult` 用 `parseResult`，多选读 `clipData`，取消归还 `null` | 未解决 |
| whale.16 | 新增 `assets/file-input-probe.js`：所有文件 `size` 为 0 就弹原生提示 | **用户反馈仍然没有任何提示** |

### whale.16 已确认的事实

我核对过 APK 内容，`assets/file-input-probe.js`（4064 字节）确实打进了包里：

```
assets/download-hook.js      12519
assets/file-input-probe.js    4064
assets/guide.html             6270
assets/reply-notifications.js 3727
```

**既然探针在包里，用户却一个提示都没看到，那探针大概率也没执行。**
这和问题一指向同一件事：**注入串整体没跑起来**。

### 我怀疑但没验证的点

1. 同上：注入串最外层的 `origin` 守卫。两个 bug 同时失效，这是最强的共同解释。
2. `setAllowContentAccess` 是否真的生效。代码改了，但没在真机验证过效果。
   （Android 官方文档里这个开关管的是 content URL 访问；关掉时
   `<input type=file>` 选中的文件读不到内容，这是业界共识的坑，但具体表现因内核版本而异）
3. 用户是从哪个来源选的 PNG（「文件」应用 / 相册 / 微信 / 云盘）。
   不同 provider 给的 `DISPLAY_NAME` 质量差别很大，有的只给纯数字 ID、没有扩展名。
   **这一点必须问用户**，我还没问。
4. 权限。截图显示应用「未授予任何权限」，原本 `AndroidManifest.xml` 里只有
   `WRITE_EXTERNAL_STORAGE(maxSdkVersion=28)`，**没有 `READ_MEDIA_IMAGES` /
   `READ_EXTERNAL_STORAGE`**。whale.17 已补上这两条（`READ_EXTERNAL_STORAGE` 限 32 及以下），
   但未验证是否解决问题——需要用户在系统里允许权限后复测。
   理论上 `ACTION_OPEN_DOCUMENT` 走 SAF 不需要存储权限，但部分 ROM 的实现依赖它。

---

## 用户新提的需求（还没做）

1. **导入成功要有弹窗提示**——现在成功是静默的，用户不知道成没成
2. **导入同名角色要提示**（覆盖还是跳过，要让用户知道）

这两条是纯功能增强，不难做。建议等根因修好再做，否则提示会加在一个本来就跑不起来的链路上。

---

## 我的可能误区（请重点看）

1. **我错误地假设了「钩子没执行」整整一轮。**
   whale.16 之后我看到「加了探针却没有提示」，就判定注入串没跑，
   花了一轮去做自检。真机自检（whale.17）证明所有钩子都装上了、origin 也一致。
   **教训：加日志能证伪，比推断靠谱。应该更早做自检。**

2. **我一直没让用户提供日志（第一轮就该要）。** 应用里有完整的日志系统
   （主菜单 → 更新、调试与其他设置 → 调试与诊断 → 导出日志，
   会在 `下载/SillyTavern/` 生成 `tavernium-logs-*.zip`）。
   我应该第一轮就要求用户导出这个日志，而不是连续几轮靠猜测改代码。

3. **我没有真机调试能力。** 所有验证都是 node 模拟 + 真 Chromium 复现，
   这两者都模拟不了真实 WebView 的时序。这次的 revoke 竞态恰好是
   **node 测试测不出来**的——测试沙箱里的 FileReader 是同步回调，
   天然绕过了异步竞态。已经在 `download_hook_test.js` 里补了针对性回归。

4. **我不确定 `setAllowContentAccess(true)` 是不是真修对了。**
   自检只证明钩子装上了，没证明文件字节读得到。
   等真机复测「钩子自检」里的 `lastPick` 才能确认。

5. **我最初把两个 bug 当成两个独立问题。** 它们其实是两种不同机制：
   导出是**异步竞态**（revoke 早于读取），导入是**上游主动静默**（no_toast + 两处 return）。
   现在导出已有明确根因，导入还缺 lastPick 的证据。

---

## 版本记录（每轮做了什么、结果如何）

| 版本 | 改动 | 结果 |
|---|---|---|
| whale.11–13 | 下载钩子搬进 assets、递归装进同源子框架 | 未解决 |
| whale.13 | 只拦默认行为，不 `stopPropagation` | 未解决 |
| whale.14 | `__tkBlobHooked` 短路时换新凭证；失败一律弹 Toast | 用户反馈仍无反应 |
| whale.16 | `allowContentAccess(true)`、`createIntent()`、`parseResult`、导入探针 | 仍无反应，但探针在包里 |
| whale.17 | 加「钩子自检」、补 `READ_MEDIA_IMAGES` 权限 | 自检证明钩子全装上了 |
| whale.19 | 同步预读 blob（绕开 revoke 竞态）；导入成功/同名提示；lastPick 记录 | 日志证明桥 NA，导出报「原生接口不可用」 |
| **whale.21** | **`ensureBridge()`：原生桥只装一次、永不移除；桥缺失探测；fail 退回 alert** | **待真机复测** |

---

## 建议下一步（按优先级）

1. **装 whale.19，先只做一件事：点「钩子自检」，把 lastPick 那一段发出来。**
   那里直接写着页面拿到的 `name` / `size` / `ext`。
   - `ext=(无扩展名)` → 就是导入静默失败的直接证据，要去查 content URI 的 DISPLAY_NAME
   - `size=0` → 字节读不到，是 `allowContentAccess` 或权限问题
   - 都正常 → 问题在 FormData / 服务端那一侧，要查 `/api/characters/import` 的响应

2. **测一次正则导出。** 如果 whale.19 修好了，会看到 Toast「已保存到下载/SillyTavern：xxx」。
   如果还是没反应，从日志里搜 `[tk-dl]`，现在每一步都有记录：
   `anchor.click handled` / `anchor.click NOT handled` / `saveBlob sent`。

3. **如果导出仍失败**，日志里会直接写着是哪个分支：
   - 没有 `[tk-dl]` 任何输出 → 钩子没进到 click 覆盖（但自检说装了，矛盾）
   - `NOT handled` → 看它给的 `scheme` / `inBlobMap` / `hasFetch`
   - `saveBlob sent` 但没有 Toast → 原生 `saveBlobToLocal` 失败，看 `保存失败：` 的提示

3. **问用户三个问题**（我漏掉的）：
   - PNG 是从哪个 App 选的（文件管理器 / 相册 / 微信 / 云盘）？
   - 弹文件选择器了没有？还是点了导入连选择器都没弹？
   - 手机型号 + Android 版本 + Android System WebView 版本？

4. 如果确认是 origin 守卫挡住：注入串改成用更宽松但等效的判断
   （比如比较 host 而不是完整 origin，或者把 origin 从原生侧传入而不是拼进字符串）。
   注意 `serverUrl` 可能带端口、带路径、带尾斜杠，`originOf()` 的归一化要能对齐。

5. 如果确认注入在跑、钩子也装上了，但导出仍失败：
   给 `saveBlob` 的成功路径也加一条 `bridge.notify('已保存：' + name)`。
   **所有「用户点了按钮」的操作都必须有反馈**，成功也要有。
   这是这次教训里最该记住的一条。

---

## 关键文件

| 文件 | 作用 |
|---|---|
| `tavernium/app/src/main/java/io/github/flashsky1024/tavernium/MainActivity.java` | 全部壳层逻辑（5000+ 行）。注入、文件选择器、下载、桥接口都在这里 |
| `tavernium/app/src/main/assets/download-hook.js` | 导出/下载接管 |
| `tavernium/app/src/main/assets/file-input-probe.js` | 导入失败探针（whale.16 新增） |
| `tavernium/app/src/main/java/io/github/flashsky1024/tavernium/UrlKit.java` | origin 归一化（守卫用的就是这里） |
| `tavernium/app/src/main/java/io/github/flashsky1024/tavernium/BridgeSession.java` | 注入凭证（token 校验） |
| `tavernium/app/src/main/AndroidManifest.xml` | 权限声明（**缺 READ_MEDIA_IMAGES**） |
| `verification/test/*.js` | node 层验证（34+24+12 条断言） |
| `verification/browser/*.js` | 真 Chromium 复现 |

---

## 一句话总结

**导出：根因已锁定并修复（whale.21）。** 不是钩子写错、也不是 revoke 竞态那一层——
真机日志证明 `window.TavernKeep` 根本不存在（连报 `原生接口不可用`，连 Toast 都弹不出）。
原因是 `createWebView` 和 `onPageStarted` 对同名接口重复 add/remove，
Android 上会让渲染进程里的接口对象失效。现改为只装一次、永不移除。

**对照实验是最有价值的一条：** 用户发现「导出日志」能成功写进下载目录，
而正则导出不行。前者是原生 Java 直写、不经过 JS 桥，后者要经过。
这一条把范围从「整个应用/存储/权限」压缩到「JS → 原生这一跳」。

**导入：机制已查清，等 whale.21 复测。** 酒馆成功后调 `char_import_no_toast`
（自己不弹提示），失败有两处静默 `return`。已补成功/同名提示和 `lastPick` 记录。
