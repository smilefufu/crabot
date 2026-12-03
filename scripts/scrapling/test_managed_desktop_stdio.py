import asyncio
import socket
import struct
import unittest
from unittest.mock import Mock

from managed_desktop_stdio import ManagedDesktopStdio, ManagedDesktopWireError


def record(kind, payload=b""):
    return struct.pack("!BI", kind, len(payload)) + payload


class ManagedDesktopStdioTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.input = asyncio.StreamReader()
        self.output = []
        self.viewer = Mock(password=b"12345678")

    async def send(self, frame):
        self.output.append(frame)

    async def test_separates_mcp_and_each_authenticated_viewer_connection(self):
        actual, remote = socket.socketpair()
        remote.setblocking(False)
        self.addCleanup(actual.close)
        self.addCleanup(remote.close)
        self.viewer.connect.return_value = actual
        loop = asyncio.get_running_loop()
        generation = struct.pack("!I", 1)
        async with asyncio.TaskGroup() as tasks:
            bridge = ManagedDesktopStdio(self.input, self.send, self.viewer, tasks)
            await bridge.ready()
            self.assertEqual(self.output, [record(5)])
            control_lookalike = record(2, generation)
            ongoing = bridge.mcp_input()
            self.input.feed_data(record(1, b"begin" + control_lookalike))
            self.input.feed_data(record(1, b"-end\n"))
            self.assertEqual(await anext(ongoing), b"begin" + control_lookalike + b"-end\n")
            self.viewer.connect.assert_not_called()

            opened = record(2, generation)
            self.input.feed_data(opened[:3])
            consume = tasks.create_task(anext(ongoing))
            await asyncio.sleep(0)
            self.viewer.connect.assert_not_called()
            self.input.feed_data(opened[3:] + record(3, generation + b"RFB key") + record(1, b"{}\n"))
            self.assertEqual(await consume, b"{}\n")
            self.assertEqual(await asyncio.wait_for(loop.sock_recv(remote, 7), 1), b"RFB key")
            self.assertEqual(self.output[1], record(6, generation + self.viewer.password))

            await loop.sock_sendall(remote, b"RFB screen")
            async with asyncio.timeout(1):
                while len(self.output) < 3:
                    await asyncio.sleep(0)
            self.assertEqual(self.output[2], record(7, generation + b"RFB screen"))

            self.input.feed_data(record(4, generation) + record(3, generation + b"old key") + record(1, b"{}\n"))
            self.assertEqual(await anext(ongoing), b"{}\n")
            self.assertEqual(self.output[3], record(4, generation))
            self.assertEqual(await asyncio.wait_for(loop.sock_recv(remote, 1), 1), b"")

            await bridge.write("a" * 17000 + "\n")
            first = b"a" * 16384
            self.assertEqual(self.output[4:], [record(1, first), record(1, b"a" * 616 + b"\n")])
            self.input.feed_eof()
            with self.assertRaises(StopAsyncIteration):
                await anext(ongoing)
            await bridge.close()

    async def test_frame_checks_terminate_before_viewer_use(self):
        invalid = [
            (struct.pack("!BI", 1, 16385), False),
            (record(5), False),
            (record(6, bytes(12)), False),
            (record(2, bytes(3)), False),
            (record(3, struct.pack("!I", 2) + b"input"), False),
            (record(2, bytes(4)), False),
            (record(1, b"abc")[:-1], True),
        ]
        async with asyncio.TaskGroup() as tasks:
            for frame, end in invalid:
                reader = asyncio.StreamReader()
                reader.feed_data(frame)
                if end:
                    reader.feed_eof()
                bridge = ManagedDesktopStdio(reader, self.send, self.viewer, tasks)
                with self.assertRaises(ManagedDesktopWireError):
                    await asyncio.wait_for(anext(bridge.mcp_input()), 1)
        self.viewer.connect.assert_not_called()
        self.assertEqual(self.output, [])

    async def test_unavailable_viewer_returns_only_original_connection_end(self):
        self.viewer.connect.side_effect = PermissionError
        generation = struct.pack("!I", 4)
        self.input.feed_data(record(2, generation) + record(1, b"{}\n"))
        async with asyncio.TaskGroup() as tasks:
            bridge = ManagedDesktopStdio(self.input, self.send, self.viewer, tasks)
            self.assertEqual(await anext(bridge.mcp_input()), b"{}\n")
            await bridge.close()
        self.assertEqual(self.output, [record(4, generation)])
