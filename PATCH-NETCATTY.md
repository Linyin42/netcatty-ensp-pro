# 修复 Netcatty 宿主补丁

## 症状

连接 eNSP Pro 设备后，只要敲键盘（包括输入密码），终端立刻断开并显示：

```text
[Plugin connection closed: Port at index 0 is not a valid port]
```

## 原因

`electron/plugins/utilityPluginRuntime.cjs` 把 `ArrayBuffer` 放进了
`UtilityProcess.postMessage` 的 transfer list。Electron 的 `postMessage`
transfer list 只接受 `MessagePort`，因此第一次向插件发送输入就抛出该错误。
`electron/plugins/browserPluginRuntime.cjs` 也有同类问题。

正确做法是把 transfer list 里的 `ArrayBuffer` 过滤掉，让字节随消息结构克隆传递：

```diff
- send: (message, transfer = []) => this.child?.postMessage(message, transfer),
+ send: (message, transfer = []) => {
+   this.child?.postMessage(
+     message,
+     transfer.filter((item) => !(item instanceof ArrayBuffer)),
+   );
+ },
```

## 自动修复（推荐）

从 `0.1.7` 开始，插件会在 Netcatty 启动完成后自动检查宿主补丁：

1. 如果补丁缺失，弹出“需要修复 Netcatty 宿主补丁”。
2. 选择“立即修复”，同意 UAC。
3. 修复完成后按提示重启 Netcatty。

也可以在命令面板手动运行：

```text
eNSP Pro: 修复 Netcatty 宿主补丁
```

补丁只修改 `app.asar` 头部，把以下文件标记为 `unpacked`，并把补丁后的副本写入
`app.asar.unpacked`：

- `electron/plugins/utilityPluginRuntime.cjs`
- `electron/plugins/browserPluginRuntime.cjs`（如果该版本仍需要）
- `dist/index.html`（记住设备复选框）

`app.asar` 里的原始 payload 不会被重写，因此修复速度快，也不会破坏其他文件。
原始头部会备份到 `app.asar.unpacked/.ensp-pro-patch/app.asar.header.original.bin`。

## 手动修复（兜底）

如果插件没有自动弹出提示，或 UAC 被拒绝，可以手动运行命令。仍然不行时，再使用
传统的 `@electron/asar` 解包/重打包方式：

> 需要 Node.js。先完全退出 Netcatty，并备份 `resources/app.asar` 与
> `resources/app.asar.unpacked`。

```powershell
$app = "C:\Program Files\Netcatty\resources"
$work = Join-Path $env:TEMP "netcatty-asar-patch"
$out = Join-Path $env:TEMP "netcatty-asar-out"
Remove-Item $work, $out -Recurse -Force -ErrorAction SilentlyContinue

npx --yes @electron/asar extract "$app\app.asar" $work

# 编辑 $work\electron\plugins\utilityPluginRuntime.cjs，按上面的 diff 修改 send。
# 编辑 $work\dist\index.html，插入插件包里的记住设备脚本（可选）。

npx --yes @electron/asar pack $work "$out\app.asar" --unpack "**/*"

Copy-Item "$app\app.asar" "$app\app.asar.bak" -Force
Copy-Item "$app\app.asar.unpacked" "$app\app.asar.unpacked.bak" -Recurse -Force
Remove-Item "$app\app.asar" -Force
Remove-Item "$app\app.asar.unpacked" -Recurse -Force
Copy-Item "$out\app.asar" "$app\app.asar" -Force
Copy-Item "$out\app.asar.unpacked" "$app\app.asar.unpacked" -Recurse -Force
```

重新启动 Netcatty 后，插件输入即可正常工作。

## 自动更新

Netcatty 自动更新会覆盖 `app.asar`，导致补丁丢失。`0.1.7` 的插件会在下次启动时
重新检测并提示修复，因此不需要再手动重新打包。若不想每次升级后都处理，也可以在
`Settings → System → Automatic Updates` 关闭自动更新，或者在
`%APPDATA%\netcatty\auto-update-pref.json` 写入：

```json
{"enabled":false}
```

上游修复合并并发布后，升级到包含修复的版本即可不再维护这个补丁。
