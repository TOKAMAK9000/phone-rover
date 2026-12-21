# 开发速查

命令在 `app/` 下执行。启动见 [README](../README.md)，实车验收见 [实车文档](rover.md)。

## 测试与构建

浏览器测试会通过系统扬声器反复播放语音。运行前请先静音或接耳机。只想安静地检查代码，可以运行 
pm run build 和 
pm run test:unit。

- `npm test`（构建、单元、端到端），可单跑 `npm run test:unit`、`npm run test:e2e`。
- `npm run build` 后 `npm start`。
- `npm run check:rover -- --mock` 执行本地模拟台架检查。构建后可单跑以下端到端测试。

```bash
node scripts/e2e-dry-run.mjs
node scripts/e2e-webrtc.mjs
node scripts/e2e-openai.mjs
```

目前完整浏览器套件会在 `e2e-webrtc.mjs` 的 `checkVideo` 超时。它还在等 JPEG 消息，当前客户端已用 WebRTC 视频轨。单独测试本地通话可运行上面的 `e2e-dry-run.mjs`。

运行离线测试时将 `GEMINI_API_KEY` 和 `OPENAI_API_KEY` 显式设为空字符串。测试使用本机对端和模拟固件，可指定 `CHROME`。浏览器套件覆盖 3 段 WAV × 15 个声源位置，经 HRTF、JPEG 读数和单次转向检查目标是否可见。真机权限、系统后台冻结、云端行为及物理停轮需另验。

## 角色

- `npm run fetch:assets` 按[摘要](../scripts/assets-sha256.json)下载校验 Core/Haru，`-- --verify-only` 仅校验本地，运行时不校验。
- 默认使用 Haru。其他角色的 `.model3.json` 和关联文件可放入 `public/live2d/models/` 下的独立目录。

## 控制与会话

[工具协议](../shared/protocol.ts) · [控制器](../server/controller.ts) · [会话管理](../server/session-store.ts)

- `look({ azimuth_deg })` 按画面上的绝对方位转向。客户端换算成相对转角，控制器决定只转头还是连同底盘一起转。
- `move({ direction, distance_cm })` 沿当前视线前进或后退。新动作会接替正在执行的动作，旧调用返回 `superseded: true`。
- `emote({ preset })` 切换表情。`stop()` 或急停立即停轮并保持当前头角。后续动作无需解锁。驱动失败仍返回真实错误。
- 所有控制连接均可发指令。开始通话时默认启用音视频。插话、转写、输出中断和切换窗口不触发本地制动、静音或工具取消。新会话在后台撤销旧会话，撤销失败会重试，实际计费以服务商为准。

## 模型选择

[前端](../src/main.ts#L315)优先恢复用户手选的模型。没有有效偏好时，页面显式请求 `gemini-live-1`，即使服务器配置了 Duplex 1。只有请求未指定模型时才使用服务端的 `GEMINI_MODEL`。

实测 Duplex 有时会口头答应却没调用工具。调试时请核对实际调用、回执和画面。离线演练只验证收到调用后的处理。

## 双工与声源

- [Gemini](../src/gemini-client.ts) 的 Live 1 默认 `low`（可用 `GEMINI_THINKING_LEVEL` 覆盖为 `minimal` / `low` / `medium` / `high`），Duplex 1 默认 `medium`。[Duplex 1](https://aistudio.google.com/docs/live-api/duplex#limitations) 仅支持 `low`、`medium`、`high`，不使用会话中的独立图文唤醒。
- 顶层 `function_call` 直接执行，流式调用按 `index` 汇总 `step.start` 与 `step.delta`，在 `step.stop` 执行。两条路径在会话内按非空调用 ID 去重，完成即发 `function_result`。
- Gemini 页面默认选中 `Nika`，下拉框提供 `Nika`、`Zephyr`、`Cleo`、`Kore`、`Autonoe` 及「服务端默认」兜底（底层同时兼容 `Leda`），非兜底选项在 `POST /api/session` 中携带对应 `voice`。仅 Live 1 在 API 侧配置 `audio_config`（判停静音 1000 毫秒、`start_of_speech_sensitivity: "high"`、`end_of_speech_sensitivity: "low"`），仍可打断。
- Gemini 原生视频轨和虚拟前摄使用 720×1280 竖屏画面。虚拟镜头水平视野 62°、垂直视野约 94°，起始方位为 31°。设备前摄申请相同尺寸，实际清晰度取决于设备和网络。Live 1 唤醒图及演练使用 360×640 JPEG，单帧小于 44 KiB。
- 转动和行进期间原生视频轨持续刷新，停稳后补帧并回传动作结果。覆盖率只统计停稳方向。回执表示动作已完成，无法确认云端已解码对应画面。
- [OpenAI](../src/openai-client.ts) 使用 WebRTC 视频轨和 `session.thinking.append` 方位文本。关闭视频后仍可推送方位。两端使用同一份 Grace 提示词和四个工具。
- 声源有效期 20 秒，按头部和车身转角修正。比较 `voice_direction.sample_timestamp_ms` 和工具回执中的 `voice.timestamp_ms` 可核对采样。虚拟输入分析头部双声道，单声道无方位，双耳难以可靠区分正前和正后。

## 仿真

[服务端 API](../server/index.ts) · [浏览器 API](../src/sim-api.ts) · [类型](../shared/sim.ts)

模拟车支持 `POST /api/sim/pose`，设置位姿和复位都会先停止在途动作。位置单位为米，车身朝向用弧度，头角用度。前 +Z、左 +X，放置时避开底座。禁止实车桌边测试。

`GET /api/sim/trace` 可按调用 ID 关联原始模型事件、工具执行和回传结果。原始载荷见 `raw`，`video_frame.sensor` 和 `voice_push.sensor` 记录推送时的方位。高频音频块不逐块记录。诊断写入 `../_work/live-session.log` 并输出到服务端控制台，原始内容可能包含敏感信息。

听声定位的误差范围只适用于实测点。近距离高位（±0.32, 0.72, 0.30 米）曾测得约 12.5° 水平误差。目标超出相机垂直视野时，即使水平对准也可能不可见。

连接与场景就绪后，控制台只读检查。

```js
window.__ROVER_SIM__.getSnapshot()
window.__ROVER_SIM__.captureRoverCamera()
window.__ROVER_SIM__.getTrace()
```

媒体注入见浏览器 API，`/assets/sample.mp4` 仅画面验证（无音轨）。
