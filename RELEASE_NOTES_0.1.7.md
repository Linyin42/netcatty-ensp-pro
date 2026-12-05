# eNSP Pro 0.1.7

这是让插件在 Netcatty 升级后仍能继续工作的版本。

## 自动修复 Netcatty 宿主补丁

- 插件在 `onStartupFinished` 时检查已安装 Netcatty 的宿主文件。
- 发现补丁缺失时，提示“立即修复（需要管理员权限）”或“稍后再说”。
- 通过 Netcatty 自带的 `elevate.exe` 请求 UAC，只修改 `app.asar` 头部和
  `app.asar.unpacked` 下的补丁文件；完成后提示重启 Netcatty。
- 新增命令 `eNSP Pro: 修复 Netcatty 宿主补丁`，可随时手动重试。
- 修复输入转发：从 `postMessage` 的 transfer list 中过滤 `ArrayBuffer`，解决
  `Port at index 0 is not a valid port`。
- Netcatty 自动更新覆盖宿主文件后，下次启动会自动重新检测，不再需要手动重新打包。

## 记住设备复选框

- “记住设备”复选框现在稳定显示在“选择 eNSP Pro 设备”标题行右侧。
- 不再依赖压缩后的 `App-*.js` 注入：改为在 `dist/index.html` 注入小脚本，并通过
  插件命令把勾选状态传给插件进程。
- 默认不勾选；只对当前主机生效；连接失败时会清除记录。
- 保留 `__remember__` 列表项作为兜底，即使界面脚本没有加载也可以切换记住状态。

## 兼容性

- 适用于 Netcatty 1.2.x（需要 `NETCATTY_PLUGIN_DEV=1`）。
- 如果 Netcatty 启用了 ASAR 完整性校验，插件会拒绝修改宿主文件，避免破坏启动；此时需要等待上游修复。
- 宿主补丁的兜底和手动修复说明见 [PATCH-NETCATTY.md](./PATCH-NETCATTY.md)。

## 升级

从旧版本直接导入 `com.linyin.ensp-pro-0.1.7.ncpkg` 覆盖安装即可。首次启动如提示
修复宿主补丁，请同意 UAC 并重启 Netcatty。
