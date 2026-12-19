"""Bounded stdio for the fixed Scrapling service with an admitted desktop."""

import asyncio
from contextlib import suppress
from dataclasses import dataclass
import os
import struct


MCP, VIEW_OPEN, VIEW_INPUT, VIEW_END, DESKTOP_READY, VIEW_AUTH, VIEW_OUTPUT = range(1, 8)
HEADER = struct.Struct("!BI")
GENERATION = struct.Struct("!I")
MAX_FRAME = 16384
MAX_MCP_LINE = 24 * 1024 * 1024
INPUT_SIZES = {MCP: (1, MAX_FRAME), VIEW_OPEN: (4, 4), VIEW_INPUT: (5, MAX_FRAME), VIEW_END: (4, 4)}


class ManagedDesktopWireError(RuntimeError):
    pass


@dataclass
class AttachedViewer:
    generation: int
    writer: asyncio.StreamWriter
    output: asyncio.Task | None = None


class ManagedDesktopStdio:
    def __init__(self, incoming, send, viewer, tasks):
        self._incoming = incoming
        self._send = send
        self._viewer = viewer
        self._tasks = tasks
        self._view = None
        self._last_generation = 0

    async def _emit(self, kind, payload=b""):
        await self._send(HEADER.pack(kind, len(payload)) + payload)

    async def ready(self):
        await self._emit(DESKTOP_READY)

    async def write(self, line):
        encoded = line.encode("utf-8")
        for offset in range(0, len(encoded), MAX_FRAME):
            await self._emit(MCP, encoded[offset : offset + MAX_FRAME])
        return len(line)

    async def flush(self):
        # Each frame is already drained through the original stdout.
        pass

    async def mcp_input(self):
        pending = bytearray()
        while True:
            try:
                header = await self._incoming.readexactly(HEADER.size)
            except asyncio.IncompleteReadError as error:
                if not error.partial and not pending:
                    return
                raise ManagedDesktopWireError("MANAGED_DESKTOP_TRUNCATED_FRAME") from None
            kind, size = HEADER.unpack(header)
            limits = INPUT_SIZES.get(kind)
            if limits is None or not limits[0] <= size <= limits[1]:
                raise ManagedDesktopWireError("MANAGED_DESKTOP_INVALID_FRAME")
            try:
                payload = await self._incoming.readexactly(size)
            except asyncio.IncompleteReadError:
                raise ManagedDesktopWireError("MANAGED_DESKTOP_TRUNCATED_FRAME") from None
            if kind != MCP:
                await self._viewer_input(kind, payload)
                continue
            fragments = payload.split(b"\n")
            for fragment in fragments[:-1]:
                self._extend_line(pending, fragment + b"\n")
                yield bytes(pending)
                pending.clear()
            self._extend_line(pending, fragments[-1])

    @staticmethod
    def _extend_line(pending, fragment):
        if len(pending) + len(fragment) > MAX_MCP_LINE:
            raise ManagedDesktopWireError("MANAGED_DESKTOP_MCP_LINE_LIMIT")
        pending.extend(fragment)

    async def _viewer_input(self, kind, payload):
        (generation,) = GENERATION.unpack_from(payload)
        if generation == 0:
            raise ManagedDesktopWireError("MANAGED_DESKTOP_INVALID_CONNECTION")
        if kind == VIEW_OPEN:
            if generation <= self._last_generation or self._view is not None:
                raise ManagedDesktopWireError("MANAGED_DESKTOP_INVALID_CONNECTION")
            self._last_generation = generation
            await self._attach(generation)
            return
        if generation > self._last_generation:
            raise ManagedDesktopWireError("MANAGED_DESKTOP_INVALID_CONNECTION")
        view = self._view
        if view is None or generation != view.generation:
            return  # Bytes in flight for a closed viewer have no target.
        if kind == VIEW_END:
            await self.close()
        else:
            try:
                view.writer.write(payload[GENERATION.size :])
                async with asyncio.timeout(2):
                    await view.writer.drain()
                return
            except OSError:
                if self._view is not view:
                    return
                await self.close()
        await self._emit(VIEW_END, GENERATION.pack(generation))

    async def _attach(self, generation):
        try:
            connection = self._viewer.connect()
        except (OSError, RuntimeError):
            await self._emit(VIEW_END, GENERATION.pack(generation))
            return
        try:
            connection.setblocking(False)
            readable, writable = await asyncio.open_unix_connection(sock=connection)
        except BaseException:
            connection.close()
            raise
        view = AttachedViewer(generation, writable)
        self._view = view
        await self._emit(VIEW_AUTH, GENERATION.pack(generation) + self._viewer.password)
        view.output = self._tasks.create_task(self._viewer_output(view, readable))

    async def _viewer_output(self, view, readable):
        prefix = GENERATION.pack(view.generation)
        try:
            while chunk := await readable.read(MAX_FRAME - GENERATION.size):
                await self._emit(VIEW_OUTPUT, prefix + chunk)
        except OSError:
            pass
        finally:
            if self._view is view:
                self._view = None
                view.writer.close()
                await self._emit(VIEW_END, prefix)

    async def close(self):
        view, self._view = self._view, None
        if view is not None:
            view.writer.transport.abort()
            if view.output is not None:
                view.output.cancel()
                with suppress(asyncio.CancelledError):
                    await view.output


async def run_managed_stdio(viewer, output_file, run_mcp):
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader()
    with os.fdopen(os.dup(0), "rb", buffering=0) as input_file:
        incoming, _ = await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), input_file)
        try:
            with open(os.devnull, "rb") as null:
                os.dup2(null.fileno(), 0)
            outgoing, protocol = await loop.connect_write_pipe(asyncio.streams.FlowControlMixin, output_file)
            try:
                outgoing.set_write_buffer_limits(high=0)
                writer = asyncio.StreamWriter(outgoing, protocol, None, loop)

                async def send(frame):
                    writer.write(frame)
                    await writer.drain()

                async with asyncio.TaskGroup() as tasks:
                    stdio = ManagedDesktopStdio(reader, send, viewer, tasks)
                    try:
                        await stdio.ready()
                        await run_mcp(stdio.mcp_input(), stdio)
                    finally:
                        await stdio.close()
            finally:
                outgoing.close()
        finally:
            incoming.close()
