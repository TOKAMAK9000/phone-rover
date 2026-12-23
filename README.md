# Phone Rover

**[▶ 在 B 站观看仿真演示](https://b23.tv/Ky5UKZK)** · [查看两次演示的通话与动作记录](docs/demos/2026-12-23/)

我想把手机装在小车上，试试从旁边喊它一声，它能不能转过来看我，接着跟我聊天。

我在浏览器里搭了间卧室，让 Grace 去找桌上的水杯。她一边倒车，一边跟我聊房间的布置。后来我们一起看了《幸运星》，她还猜对了我放的是哪一集。

视频里用的是 GPT Live 1.2 和 GPT-6.3 Astra。左上角是 Grace 看到的画面。

![桌面仿真和小车的第一视角](app/docs/desk.png)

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

想用 Gemini Live 跟 Grace 说话，把 [app/.env.example](app/.env.example) 复制为 `app/.env`，填好 `GEMINI_API_KEY`，用 `LAN_PASSWORD` 设置局域网访问密码。

重启服务，选「虚拟音视频」，点「开始」，允许麦克风访问。Gemini Live 会收到你的声音和小车的第一视角画面。试着问一句「你能转过来看看我吗？」

[本地通话演练](app/README.md) · [工具定义](app/shared/protocol.ts) · [仿真场景](app/src/rover-sim.ts) · [开发与测试](app/docs/development.md)
