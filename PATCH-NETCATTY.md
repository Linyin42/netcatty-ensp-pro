# 修复 Netcatty 1.2.0 / 1.2.1 的插件输入 bug

## 症状

连接 eNSP Pro 设备后，只要敲键盘（包括输入密码），终端立刻断开并显示：

```text
[Plugin connection closed: Port at index 0 is not a valid port]
```

## 原因

`electron/plugins/utilityPluginRuntime.cjs` 把 `ArrayBuffer` 放进了
`UtilityProcess.postMessage` 的 transfer list。Electron 的 UtilityProcess transfer list
只接受 `MessagePort`，因此第一次向插件发送输入就抛出该错误。

修复方式是把 transfer list 里的 `ArrayBuffer` 过滤掉，让字节随消息结构克隆传递：

```diff
- send: (message, transfer = []) => this.child?.postMessage(message, transfer),
+ send: (message, transfer = []) => {
+   this.child?.postMessage(
+     message,
+     transfer.filter((item) => !(item instanceof ArrayBuffer)),
+   );
+ },
```

## 手动修复已安装的 Netcatty

> 需要 Node.js。先完全退出 Netcatty，并备份 `resources/app.asar` 与
> `resources/app.asar.unpacked`。

```powershell
$app = "C:\Program Files\Netcatty\resources"
$work = Join-Path $env:TEMP "netcatty-asar-patch"
$out = Join-Path $env:TEMP "netcatty-asar-out"
Remove-Item $work, $out -Recurse -Force -ErrorAction SilentlyContinue

npx --yes @electron/asar extract "$app\app.asar" $work

# 编辑 $work\electron\plugins\utilityPluginRuntime.cjs，按上面的 diff 修改 send。

npx --yes @electron/asar pack $work "$out\app.asar" --unpack "**/*"

Copy-Item "$app\app.asar" "$app\app.asar.bak" -Force
Copy-Item "$app\app.asar.unpacked" "$app\app.asar.unpacked.bak" -Recurse -Force
Remove-Item "$app\app.asar" -Force
Remove-Item "$app\app.asar.unpacked" -Recurse -Force
Copy-Item "$out\app.asar" "$app\app.asar" -Force
Copy-Item "$out\app.asar.unpacked" "$app\app.asar.unpacked" -Recurse -Force
```

重新启动 Netcatty 后，插件输入即可正常工作。

## 关闭自动更新

Netcatty 自动更新会覆盖 `app.asar`，导致补丁丢失。可以在
`Settings → System → Automatic Updates` 关闭自动更新，或者在
`%APPDATA%\netcatty\auto-update-pref.json` 写入：

```json
{"enabled":false}
```

上游修复合并并发布后，升级到包含修复的版本即可不再维护这个补丁。
