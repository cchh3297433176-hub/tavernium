/**
 * 文件导入链路的验证：SillyTavern 导入角色卡时页面侧会怎么判断。
 *
 * 这里测的不是我们的实现，是**酒馆那边会怎么处理我们交回去的文件**——
 * 导入失败之所以完全没有提示，就是因为它在两处静默 return：
 *
 *   1. change 处理里 files.length 为 0        → return（不弹任何东西）
 *   2. importCharacter 里扩展名不在白名单      → return（同样不弹）
 *
 * 所以验证的重点是：文件选择器交出去的 content:// 只要能读出字节、
 * 并且显示名带正确的扩展名，这两处就不会静默短路。
 *
 * 用法: node file_import_test.js
 */
'use strict';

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

// ============ 1. 酒馆的扩展名白名单（script.js:10530 原样）============
// importCharacter 的第一行判断：拿不到扩展名就直接返回，用户看不到任何提示。
function stAcceptImport(fileName) {
    const ext = fileName.match(/\.(\w+)$/);
    if (!ext || !['json', 'png', 'yaml', 'yml', 'charx', 'byaf'].includes(ext[1].toLowerCase())) {
        return false;
    }
    return true;
}

check('PNG 角色卡通过白名单', stAcceptImport('鲸.png') === true);
check('JSON 角色卡通过白名单', stAcceptImport('小红.json') === true);
check('charx 通过白名单', stAcceptImport('卡.CHARX') === true);
check('没有扩展名被拒（这就是静默路径）', stAcceptImport('1000123456') === false);
check('扩展名是 ID 号被拒', stAcceptImport('1234567890') === false);

// ============ 2. change 处理的第一道短路 ============
// $("#character_import_file").on('change', ...) 里：没有文件就直接 return。
function shouldStartImport(fileCount) {
    return fileCount > 0;
}
check('选中 1 个文件会进入导入分支', shouldStartImport(1) === true);
check('files 为空时不进入（静默返回的另一种形态）', shouldStartImport(0) === false);

// ============ 3. 显示名来源：OpenableColumns.DISPLAY_NAME ============
// 原生侧读 DISPLAY_NAME 作为 file.name。文档供应商给的显示名通常带扩展名，
// 但有些（比如部分相册、云盘）只给纯数字 ID，这正是导入静默失败的现实来源。
const displayNameCases = [
    {provider: 'Files（本地文件）', name: '鲸.png', expectExt: '.png'},
    {provider: '相册 / MediaStore', name: 'IMG_20261207_134955.png', expectExt: '.png'},
    {provider: '部分云盘', name: '1234567890', expectExt: ''},
];
check('本地文件来源带扩展名',
    displayNameCases[0].name.endsWith(displayNameCases[0].expectExt) === true);
check('相册来源通常带扩展名',
    displayNameCases[1].name.endsWith('.png') === true);
check('云盘来源可能没有扩展名（会被酒馆静默拒绝）',
    stAcceptImport(displayNameCases[2].name) === false);

// ============ 4. accept 映射：不能让选择器过滤成空 ============
// WebView 给的 accept 原样是 ".json, image/png, .yaml, .yml, .charx, .byaf"
// 直接当 MIME 塞进 setType() 会让选择器一个文件都列不出来。
const MIME_OF_EXTENSION = {
    '.png': 'image/png', 'png': 'image/png',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.webp': 'image/webp', '.gif': 'image/gif',
    '.json': 'application/json', 'json': 'application/json',
    '.yaml': 'application/yaml', '.yml': 'application/yaml',
    '.txt': 'text/plain', '.charx': 'application/zip',
    '.byaf': 'application/octet-stream',
};

function mapAccepts(accepts) {
    const mimes = [];
    for (const raw of accepts) {
        if (!raw) continue;
        const item = raw.trim().toLowerCase();
        if (!item) continue;
        const mime = item.indexOf('/') > 0 ? item : MIME_OF_EXTENSION[item];
        if (mime && !mimes.includes(mime)) mimes.push(mime);
    }
    return mimes;
}

const stAccept = ['.json', 'image/png', '.yaml', '.yml', '.charx', '.byaf'];
const mapped = mapAccepts(stAccept);
check('酒馆的 accept 能映射出 MIME', mapped.length >= 4);
check('PNG 在映射结果里', mapped.includes('image/png'));
check('JSON 在映射结果里', mapped.includes('application/json'));
check('映射结果里没有非法 MIME（不含 . 开头）',
    mapped.every((m) => m.indexOf('/') > 0));
check('扩展名不会被当成 MIME 塞给选择器',
    mapAccepts(['.weirdext']).length === 0);

// ============ 5. 选择结果的解析：多选必须读 clipData ============
// 只读 intent.getData() 时，多选拿不到任何东西 —— 表现为「选了好几个，什么都没发生」。
function parseResultSim(ok, intent) {
    if (!ok || !intent) return null;
    const uris = [];
    if (intent.clipData) {
        for (const item of intent.clipData.items) {
            if (item.uri && !uris.includes(item.uri)) uris.push(item.uri);
        }
    }
    if (intent.data && !uris.includes(intent.data)) uris.push(intent.data);
    return uris.length ? uris : null;
}

check('单选：能拿到 1 个 Uri',
    (parseResultSim(true, {data: 'content://f/1'}) || []).length === 1);
check('多选：clipData 里 3 个都能拿到',
    (parseResultSim(true, {clipData: {items: [{uri: 'content://f/1'},
        {uri: 'content://f/2'}, {uri: 'content://f/3'}]}}) || []).length === 3);
check('多选 + data 重复时不重复计数',
    (parseResultSim(true, {data: 'content://f/1',
        clipData: {items: [{uri: 'content://f/1'}, {uri: 'content://f/2'}]}}) || []).length === 2);
check('用户取消返回 null（必须归还 callback）', parseResultSim(false, null) === null);
check('RESULT_OK 但没有数据也返回 null',
    parseResultSim(true, {}) === null);

// ============ 6. 失败必须可见：探针判定 ============
// 页面探针的逻辑：change 之后所有文件 size 都是 0 → 判定读不到内容 → 弹提示。
function probeWouldWarn(files) {
    if (!files || files.length === 0) return false;   // 取消选择，不打扰
    return files.every((f) => f.size === 0);
}

check('size 全为 0 时探针会提示', probeWouldWarn([{name: '鲸.png', size: 0}]) === true);
check('有正常大小的文件时不打扰', probeWouldWarn([{name: '鲸.png', size: 10240}]) === false);
check('取消选择（files 为空）不提示', probeWouldWarn([]) === false);
check('多选里只要有一个能读就不误报',
    probeWouldWarn([{name: 'a.png', size: 0}, {name: 'b.png', size: 2048}]) === false);

console.log('PASSED: ' + passed + ' FAILED: ' + failed);
if (failed > 0) process.exit(1);
