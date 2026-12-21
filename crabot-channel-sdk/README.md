# @crabot/channel-sdk

Minimal public TypeScript SDK for Crabot Channel plugins (`host_api: 1`).

Exports:
- Base module lifecycle & RPC primitives (`ModuleBase`, `mountChannel`, `RpcClient`, `RpcError`, `RpcCallError`, `RuntimeRpcPeer`, `RuntimeRpcError`, `getProcessRpcPeer`)
- Channel message & onboarding contracts (`ChannelMessage`, `MessageContent`, `MessageFeatures`, `Onboarder`, `OnboarderFactory`, `validateInstanceId`)
- Shared proxy & media helpers (`ProxyManager`, `proxyManager`, `MediaHandleStore`, `MediaFetchManager`, `MediaCleaner`)
- Markdown formatting (`markdownToTelegramHtml`, `parseMarkdownFormat`, `decideMarkdownEnabled`)
- Public Voice wire & audio contracts (`VOICE_MODEL_VERSIONS`, `parseVoiceClientControl`, `encodeVoiceFrame`, `VoiceInputBuffer`, `synthesizeAudio`, `transcribeAudio`, `pcm16Wave`)
