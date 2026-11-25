# Crabot 的固定 OpenSandbox 适配

目标版本为 OpenSandbox `release-1.2.1`，源码归档 SHA256：
`3790ea1856f9542b5bb1b3bbd8fb00257b9c0826470ca1318a9a2e4284a2a72d`。
上游项目及 Apache-2.0 许可见 <https://github.com/opensandbox-group/OpenSandbox/tree/release-1.2.1>。
本目录只保存 Crabot 适配器与固定补丁，不包含完整上游源码。

```bash
python3 crabot-core/vendor/opensandbox/test_policy.py
python3 crabot-core/vendor/opensandbox/test_pinned_patch.py --source "$OPENSANDBOX_SOURCE"
python3 crabot-core/vendor/opensandbox/patch.py --source "$OPENSANDBOX_SOURCE" --check
python3 crabot-core/vendor/opensandbox/patch.py --source "$OPENSANDBOX_SOURCE"
```

补丁校验四个上游文件的完整摘要、唯一锚点及 Python 语法；新增一个策略文件。
版本、源文件或已应用补丁不匹配时拒绝继续，不自动适配浮动上游。
标记同时绑定补丁程序、策略和五个输出摘要；旧标记不能冒充本次适配，需从固定原始源码重新准备。
执行补丁本身不连接 Docker、不下载依赖、不安装服务。

Crabot 负责 root 私有执行计划、实例身份及资源承诺，上游继续负责通用环境生命周期。
同一个 server 的实际创建线程绑定各自计划，恢复逐容器核验原计划。
main 以所属实例的非 root UID/GID 运行；work、auxiliary、infrastructure 分别落实限制，
拒绝额外特权、设备及 unconfined 配置。sidecar 的运行文件使用原域有界挂载，
不能借主容器可写层额度冒充共享卷配额。metadata 和 labels 只是查找线索，不是身份凭据。
基础镜像必须已随包准备：本地缺失或 OS/架构不符时拒绝自动拉取，并保留管理员修复原因。
上述额外回归执行真实补丁后的上游镜像方法，使用无网络 Docker 替身；不替代发行包离线验收。

这不是产品安装器，也不代表完整平台已获资格。生产启用仍需可信 Core 启动、
管理网络、真实文件/内核边界、完整容量 profile、残留缓存计账、故障修复及发行验证。
可丢弃 Linux VM 的双 UID 后端检查不等于完整 Crabot、浏览器或 Windows/macOS 已通过。
