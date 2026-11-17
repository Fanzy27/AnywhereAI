# 构建与安装 AnywhereAI 客户端

```
platform/
  web/       界面（Vite + React）。三种壳共用同一份构建产物 web/dist
  desktop/   Electron 壳：macOS / Windows / Linux
  mobile/    Capacitor 壳：Android / iOS
```

先装一次依赖：`cd platform/web && npm install`，再分别 `cd ../desktop && npm install`、`cd ../mobile && npm install`。需要 Node 20+（建议 22）。

> 目前客户端显示的是**演示数据**，还没连接中枢服务器。壳提供的是：能装到设备上、系统通知、角标、托盘与全局快捷键（桌面）、本地提醒预排（手机）。设备工具（总管操作这台设备）在后续阶段加入。

---

## 桌面（Electron）

```bash
cd platform/desktop
npm run start          # 构建界面并直接运行（开发/试用）
npm run dev            # 连接 http://127.0.0.1:5180 的 vite 开发服务器，需先在 web/ 里 npm run dev
npm run dist:mac       # → dist/*.dmg   （必须在 Mac 上执行）
npm run dist:win       # → dist/*.exe   （在 Windows 上执行最稳妥）
npm run dist:linux     # → dist/*.AppImage, *.deb
```

功能：托盘常驻（Windows/Linux 关闭窗口后继续在托盘运行）、全局快捷键 **Ctrl/⌘ + Shift + Space** 呼出快速记录（可用环境变量 `AA_CAPTURE_SHORTCUT` 改）、系统通知、Mac Dock / Linux 角标显示「阻塞项数量」、单实例、记住窗口位置。

### Mac：让它能在别人的电脑上打开
自己用不需要这一步：`npm run dist:mac` 后把 .app 拖进「应用程序」，第一次右键 → 打开。
要分发给其他机器：在 Apple Developer 里创建「Developer ID Application」证书，导出后设置环境变量再打包：
```bash
export CSC_LINK=/path/to/cert.p12  CSC_KEY_PASSWORD=...
export APPLE_ID=you@example.com  APPLE_APP_SPECIFIC_PASSWORD=...  APPLE_TEAM_ID=XXXXXXXXXX
npm run dist:mac
```
（公证需要在 `desktop/package.json` 的 `build.mac` 加 `"notarize": true`。）

### Windows
未签名的安装包会触发 SmartScreen「未知发布者」，点「更多信息 → 仍要运行」即可自用。要消除提示需要代码签名证书（`CSC_LINK` / `CSC_KEY_PASSWORD`）。

### Linux
GNOME 默认没有系统托盘；若关闭窗口后找不到它，再次启动应用即可唤回窗口（单实例）。

---

## 手机（Capacitor）

```bash
cd platform/mobile
npm run sync           # 构建界面并同步到 android/ ios/
npm run assets         # 重新应用图标/通知图标/启动色（cap add 之后需要）
npm run android        # 同步并用 Android Studio 打开
npm run ios            # 同步并用 Xcode 打开（需要 macOS + CocoaPods）
```

### Android
1. 装 Android Studio（带 JDK 21）。`npm run android` 打开后，等 Gradle 同步完成。
2. 连手机（开发者选项里开 USB 调试）→ 点 ▶ 运行。
3. 要装给自己长期用：Build → Generate Signed Bundle / APK → APK，建一个 keystore（**保管好，丢了不能再升级同一个应用**）。把 APK 发到手机安装即可，不需要上架。

### iOS（你有开发者账号）
1. `cd ios/App && pod install`（首次；我在 Linux 上生成工程，没有执行这一步）。
2. `npm run ios` 打开 Xcode → 选 App target → Signing & Capabilities → 选你的 Team，Bundle Identifier 如已被占用请改成自己的（同时改 `capacitor.config.json` 的 `appId`）。
3. 选你的 iPhone 运行即可（开发版 7 天有效）。长期使用：Product → Archive → Distribute App → TestFlight（有效期 90 天，自动续期靠定期上传新版本）。

### 通知怎么工作（对应设计文档 v1.3 §3.4）
- 手机壳**不依赖任何推送服务**：每次数据变化，界面把未来的日程提醒（开始前 15 分钟）与待办到期预排为本地通知（最多 60 条，iOS 上限 64）。离线也会响。
- 设置 → 通知 →「测试通知」会走真实的原生通道，第一次会弹系统授权。
- 「Agent 需要你处理」这类由服务器触发的通知，iOS 走主屏 Web App 的 Web Push，需要中枢服务器，本阶段尚未实现。

---

## 已经验证 / 没有验证

| 项目 | 状态 |
|---|---|
| 界面在 Electron 里加载、桥接白名单、`contextIsolation`/`sandbox`、导航锁、全局快捷键与托盘菜单触发的消息 | ✅ 在沙箱 Linux 真实 Electron 中自动测试通过（`desktop/scripts/smoke.mjs`） |
| 打包后（asar + resources）能启动 | ✅ Linux arm64 目录包实测启动 |
| 手机界面对原生插件的调用契约（本地通知预排、取消重排、状态栏、返回键） | ✅ 用模拟的 Capacitor 对象自动测试（`web/scripts/contract.mjs`），Android、iOS 各一遍 |
| 生成的 Android / iOS 工程、图标、清单权限 | ✅ 文件级检查（PNG 合法、iOS 图标无 alpha、权限已写入） |
| **Mac `.dmg`、Windows `.exe`** 的实际打包与运行 | ❌ 沙箱是 Linux，没有执行；配置已写好 |
| **Android APK 编译、iOS 工程编译** 与真机运行 | ❌ 沙箱没有 Android SDK / Xcode，**从未编译过**；第一次构建可能遇到版本或签名问题 |
| 托盘图标外观、Dock 角标、真机上的系统通知样式 | ❌ 需要在真实桌面/真机上看 |
