#!/usr/bin/env python3
"""Automated tests for ShareMovie HTTP + RFC 6455 WebSocket signaling server."""

import asyncio
import base64
import json
import os
import secrets
import struct
import unittest
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from server import ShareMovieServer, PUBLIC_DIR


class MiniWSClient:
    """Tiny RFC 6455 WebSocket test client using asyncio streams."""

    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self.reader = reader
        self.writer = writer

    @classmethod
    async def connect(cls, host: str, port: int, path: str = "/ws") -> "MiniWSClient":
        reader, writer = await asyncio.open_connection(host, port)
        key = base64.b64encode(secrets.token_bytes(16)).decode("ascii")
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        writer.write(req.encode("ascii"))
        await writer.drain()
        resp = await reader.readuntil(b"\r\n\r\n")
        assert b"101 Switching Protocols" in resp, f"Handshake failed: {resp!r}"
        return cls(reader, writer)

    async def send_frame(self, opcode: int, payload: bytes) -> None:
        mask = secrets.token_bytes(4)
        header = bytearray([0x80 | opcode])
        length = len(payload)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        self.writer.write(bytes(header) + masked)
        await self.writer.drain()

    async def send_json(self, obj: dict) -> None:
        await self.send_frame(0x1, json.dumps(obj).encode("utf-8"))

    async def recv_frame(self, timeout: float = 3.0) -> tuple[int, bytes]:
        head = await asyncio.wait_for(self.reader.readexactly(2), timeout=timeout)
        opcode = head[0] & 0x0F
        length = head[1] & 0x7F
        if length == 126:
            length = struct.unpack("!H", await self.reader.readexactly(2))[0]
        elif length == 127:
            length = struct.unpack("!Q", await self.reader.readexactly(8))[0]
        payload = await asyncio.wait_for(self.reader.readexactly(length), timeout=timeout) if length else b""
        return opcode, payload

    async def recv_json(self, timeout: float = 3.0) -> dict:
        opcode, payload = await self.recv_frame(timeout=timeout)
        assert opcode == 0x1, f"Expected text frame, got opcode={opcode}"
        return json.loads(payload.decode("utf-8"))

    async def close(self) -> None:
        try:
            await self.send_frame(0x8, struct.pack("!H", 1000))
        except Exception:
            pass
        try:
            self.writer.close()
            await self.writer.wait_closed()
        except Exception:
            pass


async def http_get(host: str, port: int, path: str) -> tuple[int, dict, bytes]:
    reader, writer = await asyncio.open_connection(host, port)
    req = f"GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n"
    writer.write(req.encode("ascii"))
    await writer.drain()
    raw = await reader.read()
    writer.close()
    await writer.wait_closed()
    head, _, body = raw.partition(b"\r\n\r\n")
    lines = head.decode("latin-1").split("\r\n")
    status = int(lines[0].split(" ")[1])
    headers = {}
    for line in lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    return status, headers, body


class ShareMovieServerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.app = ShareMovieServer(PUBLIC_DIR)
        self.srv = await self.app.start("127.0.0.1", 0)
        self.port = self.srv.sockets[0].getsockname()[1]

    async def asyncTearDown(self) -> None:
        await self.app.stop()

    async def test_http_static_and_security(self) -> None:
        status, headers, body = await http_get("127.0.0.1", self.port, "/")
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers["content-type"])
        self.assertIn(b"ShareMovie", body)

        status, _, body = await http_get("127.0.0.1", self.port, "/healthz")
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)["ok"])

        status, _, _ = await http_get("127.0.0.1", self.port, "/../server.py")
        self.assertIn(status, (403, 404))

    async def test_ice_config_with_turn_env(self) -> None:
        old_url = os.environ.get("TURN_URL")
        old_user = os.environ.get("TURN_USERNAME")
        old_cred = os.environ.get("TURN_CREDENTIAL")
        try:
            os.environ["TURN_URL"] = "turn:turn.example.com:3478"
            os.environ["TURN_USERNAME"] = "demo"
            os.environ["TURN_CREDENTIAL"] = "secret"
            status, _, body = await http_get("127.0.0.1", self.port, "/api/ice-config")
            self.assertEqual(status, 200)
            servers = json.loads(body)["iceServers"]
            turn_entries = [s for s in servers if "turn:turn.example.com:3478" in s.get("urls", [])]
            self.assertEqual(len(turn_entries), 1)
            self.assertEqual(turn_entries[0]["username"], "demo")
        finally:
            for k, v in [("TURN_URL", old_url), ("TURN_USERNAME", old_user), ("TURN_CREDENTIAL", old_cred)]:
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

    async def test_ws_ping_and_large_sdp_relay(self) -> None:
        host = await MiniWSClient.connect("127.0.0.1", self.port)
        viewer = await MiniWSClient.connect("127.0.0.1", self.port)
        try:
            # Protocol-level ping/pong
            await host.send_frame(0x9, b"hello")
            op, payload = await host.recv_frame()
            self.assertEqual(op, 0xA)
            self.assertEqual(payload, b"hello")

            # App-level ping/pong
            await host.send_json({"type": "ping", "clientTime": 12345})
            pong = await host.recv_json()
            self.assertEqual(pong["type"], "pong")
            self.assertEqual(pong["clientTime"], 12345)

            # Create room with password
            await host.send_json({"type": "create", "password": "abc", "nickname": "Alice"})
            created = await host.recv_json()
            self.assertEqual(created["type"], "room-created")
            room_id = created["roomId"]

            # Wrong password rejected
            await viewer.send_json({"type": "join", "roomId": room_id, "password": "wrong"})
            err = await viewer.recv_json()
            self.assertEqual(err["type"], "error")
            self.assertEqual(err["code"], "WRONG_PASSWORD")

            # Correct password succeeds
            await viewer.send_json({"type": "join", "roomId": room_id, "password": "abc", "nickname": "Bob"})
            joined = await viewer.recv_json()
            self.assertEqual(joined["type"], "room-joined")
            self.assertEqual(joined["peersCount"], 2)
            viewer_id = joined["clientId"]

            notified = await host.recv_json()
            self.assertEqual(notified["type"], "viewer-joined")
            self.assertEqual(notified["viewerId"], viewer_id)
            _ = await viewer.recv_json()  # room-stats

            # Relay large (>70KB) SDP offer payload to verify 64-bit WS framing
            big_sdp = "v=0\r\n" + ("a=candidate:test\r\n" * 4500)
            await host.send_json({"type": "signal", "targetId": viewer_id, "data": {"kind": "offer", "sdp": big_sdp}})
            relayed = await viewer.recv_json()
            self.assertEqual(relayed["type"], "signal")
            self.assertEqual(relayed["data"]["sdp"], big_sdp)
        finally:
            await host.close()
            await viewer.close()

    async def test_url_sync_late_joiner_and_host_leave(self) -> None:
        host = await MiniWSClient.connect("127.0.0.1", self.port)
        viewer = await MiniWSClient.connect("127.0.0.1", self.port)
        try:
            await host.send_json({"type": "create", "nickname": "Host"})
            room_id = (await host.recv_json())["roomId"]

            # Host sets direct URL before viewer joins
            await host.send_json({
                "type": "url-sync",
                "url": "https://example.com/movie.mp4",
                "currentTime": 42.5,
                "paused": False,
                "playbackRate": 1.0,
            })

            await viewer.send_json({"type": "join", "roomId": room_id, "nickname": "LateViewer"})
            joined = await viewer.recv_json()
            self.assertEqual(joined["sourceMode"], "url")
            self.assertEqual(joined["syncState"]["url"], "https://example.com/movie.mp4")
            self.assertEqual(joined["syncState"]["currentTime"], 42.5)

            # Chat broadcast
            await viewer.send_json({"type": "chat", "text": "画质很清晰！"})
            _ = await host.recv_json()  # viewer-joined
            _ = await viewer.recv_json()  # room-stats
            host_chat = await host.recv_json()
            viewer_chat = await viewer.recv_json()
            self.assertEqual(host_chat["text"], "画质很清晰！")
            self.assertEqual(viewer_chat["nickname"], "LateViewer")

            # Host leaves -> viewer notified & room cleaned up
            await host.close()
            left = await viewer.recv_json()
            self.assertEqual(left["type"], "host-left")
            await asyncio.sleep(0.05)
            self.assertNotIn(room_id, self.app.rooms)
        finally:
            await viewer.close()


if __name__ == "__main__":
    unittest.main()
