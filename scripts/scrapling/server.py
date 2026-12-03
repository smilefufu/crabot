"""Crabot stdio entry. Upstream tool schemas and responses remain unchanged."""
import asyncio
import functools
import inspect
import json
import os
from pathlib import Path
import signal
import stat
import shutil
import locale
import site
import sys
import tempfile

RUNTIME = Path(__file__).resolve().parent
SYSTEM_BROWSER_TARGET_ERROR = "系统实例使用随发行的 Chromium。请移除自选浏览器或远程连接参数后重试。"
SYSTEM_DISPLAY_TARGET_ERROR = "有头浏览器需要本人已核验的受管桌面。"
DISPLAY_ENV = {"DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "WAYLAND_SOCKET", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"}
sys.path.insert(0, str(RUNTIME / "packages"))
if sys.platform == "win32":
    site.addsitedir(str(RUNTIME / "packages"))  # 加载锁定 pywin32 的相对路径与 DLL bootstrap。
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
os.environ["PLAYWRIGHT_BROWSERS_PATH"] = str(RUNTIME / "browsers")


def enforce_headless(method, *, managed_system=False, allow_headed=False):
    signature = inspect.signature(method)

    @functools.wraps(method)
    async def guarded(*args, **kwargs):
        parameters = signature.bind(*args, **kwargs)
        if managed_system and any(parameters.arguments.get(key) for key in ("cdp_url", "executable_path", "real_chrome")):
            from mcp.server.mcpserver.exceptions import ToolError
            raise ToolError(SYSTEM_BROWSER_TARGET_ERROR)
        # 显式 CDP 由远端拥有浏览器生命周期，保持上游语义。
        if not parameters.arguments.get("cdp_url"):
            if parameters.arguments.get("headless") is False and not allow_headed:
                from mcp.server.mcpserver.exceptions import ToolError
                raise ToolError("This Crabot instance has no desktop; local Scrapling browsers require headless=true")
            if parameters.arguments.get("headless") is not False:
                parameters.arguments["headless"] = True
        return await method(*parameters.args, **parameters.kwargs)

    return guarded


def paired_linux_core():
    if sys.platform != "linux":
        return False
    host = RUNTIME.parent / "desktop-host.json"
    try:
        info = host.lstat()
    except FileNotFoundError:
        return False
    if not stat.S_ISREG(info.st_mode) or info.st_size > 4096:
        raise RuntimeError("Invalid desktop program identity")
    record = json.loads(host.read_text())
    if isinstance(record, dict) and type(record.get("schema_version")) is int and record["schema_version"] == 1:
        package_type = RUNTIME.parent.parent / "package-type"
        if not package_type.exists():
            return False  # Historical embedded/independent CLI behavior is unchanged.
        package_info = package_type.lstat()
        if (set(record) != {"schema_version", "platform", "arch"} or record["platform"] != "linux" or record["arch"] != "x64"
                or not stat.S_ISREG(package_info.st_mode) or package_info.st_nlink != 1 or package_info.st_size > 64
                or package_info.st_uid != 0 or package_info.st_mode & 0o022
                or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o022 or package_type.read_text().strip() != "deb"):
            raise RuntimeError("Invalid DEB desktop program identity")
        return True
    if (not isinstance(record, dict) or set(record) != {"schema_version", "platform", "arch"}
            or type(record.get("schema_version")) is not int or record["schema_version"] != 2
            or record["platform"] != "linux" or record["arch"] != "x64"
            or info.st_uid != os.getuid() or info.st_nlink != 1 or info.st_mode & 0o022):
        raise RuntimeError("Invalid desktop program identity")
    return True


def enforce_browser_sandbox(method, *, fixed_executable=None, managed_display=None):
    @functools.wraps(method)
    async def guarded(browser_type, *args, **kwargs):
        if browser_type.name == "chromium":
            if fixed_executable is not None:
                requested = kwargs.get("executable_path")
                if (requested is not None and str(requested) != fixed_executable) or kwargs.get("channel") not in (None, "chromium"):
                    from mcp.server.mcpserver.exceptions import ToolError
                    raise ToolError(SYSTEM_BROWSER_TARGET_ERROR)
                kwargs["executable_path"] = fixed_executable
            arguments = list(kwargs.get("args") or ())
            flags = [str(flag).partition("=")[0] for flag in arguments]
            if kwargs.get("chromium_sandbox") is False or any(
                flag in ("--no-sandbox", "--single-process")
                or (flag.startswith("--disable-") and "sandbox" in flag and flag != "--disable-setuid-sandbox")
                for flag in flags
            ):
                from mcp.server.mcpserver.exceptions import ToolError
                raise ToolError("受管桌面浏览器必须启用 Chromium 沙箱，不能传入关闭沙箱的选项。")
            kwargs["chromium_sandbox"] = True
            if fixed_executable is not None and kwargs.get("headless") is False:
                if managed_display is None or any(flag in ("--display", "--ozone-platform", "--ozone-platform-hint") for flag in flags):
                    from mcp.server.mcpserver.exceptions import ToolError
                    raise ToolError(SYSTEM_DISPLAY_TARGET_ERROR)
                original_env = kwargs.get("env")
                if original_env is None:
                    original_env = os.environ
                env = {name: value for name, value in original_env.items() if name not in DISPLAY_ENV}
                kwargs["env"] = {**env, **managed_display.client_environment()}
                kwargs["args"] = [*arguments, "--ozone-platform=x11"]
        return await method(browser_type, *args, **kwargs)
    guarded._crabot_managed_sandbox = True
    return guarded


def enable_managed_browser_sandbox(*, fixed_executable=None, managed_display=None):
    from playwright.async_api import BrowserType as PlaywrightBrowserType
    from patchright.async_api import BrowserType as PatchrightBrowserType
    for browser_type in (PlaywrightBrowserType, PatchrightBrowserType):
        for name in ("launch", "launch_persistent_context"):
            method = getattr(browser_type, name)
            if not getattr(method, "_crabot_managed_sandbox", False):
                setattr(browser_type, name, enforce_browser_sandbox(method, fixed_executable=fixed_executable, managed_display=managed_display))


def apply_browser_policy(upstream, bundled_executable, *, managed_display=None):
    system_requested = os.environ.get("CRABOT_SCRAPLING_SYSTEM") == "1"
    managed_system = sys.platform == "linux" and system_requested
    if managed_display is not None and not managed_system:
        raise RuntimeError("MANAGED_DISPLAY_UNQUALIFIED_PLATFORM")
    if managed_system or paired_linux_core():
        enable_managed_browser_sandbox(fixed_executable=bundled_executable if managed_system else None, managed_display=managed_display)
    headless = system_requested or (
        sys.platform == "linux" and not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"))
    )
    if headless:
        for name in ("open_session", "fetch", "bulk_fetch", "stealthy_fetch", "bulk_stealthy_fetch"):
            setattr(upstream, name, enforce_headless(
                getattr(upstream, name), managed_system=managed_system, allow_headed=managed_display is not None,
            ))


async def run_stdio(server, *, desktop_viewer=None, desktop_output=None):
    if sys.platform == "win32":
        await server.run_stdio_async()
        return
    from mcp.server.stdio import stdio_server

    async def run_mcp(stdin, stdout=None):
        async with stdio_server(stdin=stdin, stdout=stdout) as (read_stream, write_stream):
            lowlevel = server._lowlevel_server
            await lowlevel.run(read_stream, write_stream, lowlevel.create_initialization_options())

    if desktop_viewer is not None:
        from crabot_managed_desktop_stdio import run_managed_stdio
        await run_managed_stdio(desktop_viewer, desktop_output, run_mcp)
        return

    # SDK 的文件读取线程会一直等 stdin，即使已收到 SIGTERM；POSIX 用可取消的 pipe。
    reader = asyncio.StreamReader()
    with os.fdopen(os.dup(0), "rb", buffering=0) as incoming:
        transport, _ = await asyncio.get_running_loop().connect_read_pipe(
            lambda: asyncio.StreamReaderProtocol(reader), incoming,
        )
        try:
            with open(os.devnull, "rb") as null:
                os.dup2(null.fileno(), 0)  # 子进程不能读取 MCP wire。
            await run_mcp(reader)
        finally:
            transport.close()


async def serve(*, prepare_managed_display=False, desktop_output=None):
    from scrapling.core.ai import ScraplingMCPServer
    from anyio import move_on_after
    display = None
    if prepare_managed_display or desktop_output is not None:
        if sys.platform != "linux" or os.environ.get("CRABOT_SCRAPLING_SYSTEM") != "1":
            raise RuntimeError("MANAGED_DISPLAY_UNQUALIFIED_PLATFORM")
        from crabot_managed_display import ManagedDisplay
        display = ManagedDisplay.start()
    try:
        viewer = display.enable_viewer() if display is not None else None
        manifest = json.loads((RUNTIME / "ready.json").read_text())
        os.environ["PLAYWRIGHT_NODEJS_PATH"] = str(RUNTIME / manifest["node"])
        if sys.platform == "linux":
            os.environ["FONTCONFIG_FILE"] = str(RUNTIME / "fonts.conf")
        bundled_executable = str(RUNTIME / manifest["browser"])
        upstream = ScraplingMCPServer(executable_path=bundled_executable)
        apply_browser_policy(upstream, bundled_executable, managed_display=display)
        server = upstream._build_server("127.0.0.1", 8000)
        running = asyncio.current_task()
        previous = signal.signal(signal.SIGTERM, lambda *_: running.cancel())
        try:
            await run_stdio(server, desktop_viewer=viewer if desktop_output is not None else None,
                            desktop_output=desktop_output)
        finally:
            # shield 防止取消截断清理；只关闭本进程创建的 session。
            with move_on_after(10, shield=True):
                for session_id in list(upstream._sessions):
                    try:
                        await upstream.close_session(session_id)
                    except Exception as exc:
                        print(f"Scrapling session cleanup failed: {exc}", file=sys.stderr)
            signal.signal(signal.SIGTERM, previous)
    finally:
        if display is not None:
            display.close()


def prepare_windows_ca(temporary):
    if sys.platform != "win32":
        return
    import curl_cffi.curl as curl
    import curl_cffi.aio as aio
    try:
        curl.DEFAULT_CACERT.encode(locale.getpreferredencoding(False))
    except UnicodeEncodeError:
        # libcurl 的 ANSI fopen 无法读取中文绝对路径；保留选定 CA 的原始内容。
        shutil.copyfile(curl.DEFAULT_CACERT, Path(temporary) / "ca.pem")
        original_cwd = os.getcwd()
        os.chdir(temporary)
        curl.DEFAULT_CACERT = aio.DEFAULT_CACERT = "ca.pem"
        return original_cwd


def main():
    data_dir = os.environ.get("CRABOT_SCRAPLING_DATA_DIR")
    if not data_dir:
        raise RuntimeError("CRABOT_SCRAPLING_DATA_DIR must identify the instance's private data directory")
    private = Path(data_dir) / "scrapling"
    private.mkdir(parents=True, exist_ok=True, mode=0o700)
    # 每个 MCP 进程自己的临时目录，不能清理其它 worker/用户。
    with tempfile.TemporaryDirectory(prefix="mcp-", dir=private) as temporary:
        os.environ["TMPDIR"] = temporary
        os.environ["TEMP"] = temporary
        os.environ["TMP"] = temporary
        os.environ["XDG_CACHE_HOME"] = str(private / "cache")
        if sys.platform == "linux":
            # Chromium crashpad 忽略 --user-data-dir，仍按默认配置目录创建数据库。
            os.environ["XDG_CONFIG_HOME"] = str(private / "config")
            os.environ["CHROME_CONFIG_HOME"] = str(private / "config")
        tempfile.tempdir = temporary
        original_cwd = None
        try:
            original_cwd = prepare_windows_ca(temporary)
            if sys.argv[1:] == ["--crabot-desktop-stdio-v1"]:
                with os.fdopen(os.dup(1), "wb", buffering=0) as desktop_output:
                    os.dup2(2, 1)  # 子进程日志不进入专属通道。
                    asyncio.run(serve(desktop_output=desktop_output))
            else:
                asyncio.run(serve())
        except asyncio.CancelledError:
            pass
        finally:
            if original_cwd is not None:
                os.chdir(original_cwd)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"Scrapling startup failed: {exc}", file=sys.stderr)
        sys.exit(1)
