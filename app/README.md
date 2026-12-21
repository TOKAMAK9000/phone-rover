# 本地通话演练

先按[首页](../README.md)装好依赖和角色。在这个目录新建 `.env`，写入下面两行，再运行 `npm run dev`。

```dotenv
GEMINI_DRY_RUN=1
GEMINI_DRY_RUN_DUPLEX=1
```

打开 [localhost:3100](http://localhost:3100)，选「虚拟音视频」，点「开始」并允许麦克风。试试把说话位置从「正前」换到「桌左」，再开「头部试音」。本地对端按预设规则回应，不调用云端模型。

要换成真实对话，关掉服务，把两个演练开关都改成 `0`，填好 `GEMINI_API_KEY` 和 `LAN_PASSWORD`，再启动。更多选项见 [.env.example](.env.example)。

通话记录在 `../_work/live-session.log`，可能含转写和工具参数。分享前请先检查内容。
