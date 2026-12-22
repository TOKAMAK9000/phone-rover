# Phone Rover

我想把手机装在小车上，试试从旁边喊它一声，它能不能转过来看我，接着跟我聊天。

实车还没验证，我先在浏览器里搭了间卧室。左上角是小车看到的画面。接上 Gemini Live 后，可以一边说话，一边让它转头、移动，看看桌上有什么。

![桌面仿真和小车的第一视角](app/docs/desk.png)

[查看两次 OpenAI 仿真演示的通话与动作记录](docs/demos/2026-12-23/) · 找水杯、看《幸运星》、在床头柜旁调整朝向

## 跑起来

用 Node.js 22.13 以上版本和 Chrome 或 Edge。第一次启动要联网下载 Live2D 角色。

```sh
git clone https://github.com/TOKAMAK9000/phone-rover.git
cd phone-rover/app
npm ci
npm run fetch:assets
npm run dev
```

打开 [localhost:3100](http://localhost:3100)，点「左看」再点「回正」，观察小车的视角。窄屏上先点右上角的「模拟车」展开面板。手动试玩不需要密钥。

想跟它说话，把 [app/.env.example](app/.env.example) 复制为 `app/.env`，填好 `GEMINI_API_KEY` 和自己设置的 `LAN_PASSWORD`。重启服务，选「虚拟音视频」，点「开始」，允许麦克风访问。试着问一句「你能转过来看看我吗？」

通话会把麦克风声音和仿真画面发给 Gemini，可能产生费用。服务也会监听局域网，默认没有密码，请在可信网络里运行。

[本地通话演练](app/README.md) · [工具定义](app/shared/protocol.ts) · [仿真场景](app/src/rover-sim.ts) · [开发与测试](app/docs/development.md)
