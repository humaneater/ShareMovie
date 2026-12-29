#!/usr/bin/env python3
"""
ShareMovie - Zero-dependency asyncio HTTP + RFC 6455 WebSocket Signaling Server.
Supports static hosting, /api/ice-config, room management, WebRTC signaling,
direct URL sync, chat, and optional TLS (SSL_CERT / SSL_KEY).
"""

import asyncio
import base64
import hashlib
import json
import mimetypes
import os
import secrets
import ssl
import struct
import time
from pathlib import Path
from typing import Any, Dict, Optional, Set
from urllib.parse import unquote, urlparse

WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_WS_PAYLOAD = 2 * 1024 * 1024  # 2 MB
ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

BASE_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = BASE_DIR / "public"

mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("image/svg+xml", ".svg")


def load_dotenv(env_path: Path) -> None:
    if not env_path.is_file():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if (value.startswith('"') and value.endswith('"')) or (
            value.startswith("'") and value.endswith("'")
        ):
            value = value[1:-1]
        if key and key not in os.environ:
            os.environ[key] = value


def get_ice_servers() -> list:
    custom_json = os.environ.get("ICE_SERVERS_JSON", "").strip()
    if custom_json:
        try:
            parsed = json.loads(custom_json)
            if isinstance(parsed, list) and parsed:
                return parsed
        except json.JSONDecodeError:
            pass

    servers: list = [
        {"urls": ["stun:stun.qq.com:3478", "stun:stun.miwifi.com:3478"]},
        {"urls": ["stun:stun.chat.bilibili.com:3478", "stun:stun.cloudflare.com:3478"]},
        {"urls": ["stun:stun.l.google.com:19302"]},
    ]

    turn_url = os.environ.get("TURN_URL", "").strip()
    if turn_url:
        turn_entry: Dict[str, Any] = {
            "urls": [u.strip() for u in turn_url.split(",") if u.strip()]
        }
        turn_user = os.environ.get("TURN_USERNAME", "").strip()
        turn_cred = os.environ.get("TURN_CREDENTIAL", "").strip()
        if turn_user:
            turn_entry["username"] = turn_user
        if turn_cred:
            turn_entry["credential"] = turn_cred
        servers.append(turn_entry)

    return servers


def generate_room_id(existing: Set[str]) -> str:
    for _ in range(100):
        code = "".join(secrets.choice(ROOM_CODE_ALPHABET) for _ in range(6))
        if code not in existing:
            return code
    return secrets.token_hex(4).upper()


class WebSocketConnection:
    """Minimal RFC 6455 WebSocket server connection over asyncio streams."""

    def __init__(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        client_id: str,
    ) -> None:
        self.reader = reader
        self.writer = writer
        self.client_id = client_id
        self.room_id: Optional[str] = None
        self.role: Optional[str] = None
        self.nickname: str = "访客"
        self.closed = False
        self._write_lock = asyncio.Lock()

    async def send_frame(self, opcode: int, payload: bytes = b"") -> None:
        if self.closed:
            return
        header = bytearray()
        header.append(0x80 | (opcode & 0x0F))
        length = len(payload)
        if length < 126:
            header.append(length)
        elif length < 65536:
            header.append(126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(127)
            header.extend(struct.pack("!Q", length))
        async with self._write_lock:
            if self.closed:
                return
            try:
                self.writer.write(bytes(header) + payload)
                await self.writer.drain()
            except (ConnectionError, OSError, RuntimeError):
                self.closed = True

    async def send_json(self, data: Dict[str, Any]) -> None:
        encoded = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode(
            "utf-8"
        )
        await self.send_frame(0x1, encoded)

    async def close(self, code: int = 1000, reason: str = "") -> None:
        if self.closed:
            return
        payload = struct.pack("!H", code) + reason.encode("utf-8")[:120]
        try:
            await self.send_frame(0x8, payload)
        finally:
            self.closed = True
            try:
                self.writer.close()
                await self.writer.wait_closed()
            except Exception:
                pass

    async def recv_text(self) -> Optional[str]:
        """Read next complete text message; handles ping/pong/close & fragmentation."""
        fragments = bytearray()
        in_fragment = False

        while not self.closed:
            try:
                head = await self.reader.readexactly(2)
            except (asyncio.IncompleteReadError, ConnectionError, OSError):
                return None

            b1, b2 = head[0], head[1]
            fin = bool(b1 & 0x80)
            opcode = b1 & 0x0F
            masked = bool(b2 & 0x80)
            length = b2 & 0x7F

            if length == 126:
                try:
                    length = struct.unpack("!H", await self.reader.readexactly(2))[0]
                except (asyncio.IncompleteReadError, ConnectionError, OSError):
                    return None
            elif length == 127:
                try:
                    length = struct.unpack("!Q", await self.reader.readexactly(8))[0]
                except (asyncio.IncompleteReadError, ConnectionError, OSError):
                    return None

            if length > MAX_WS_PAYLOAD:
                await self.close(1009, "Message too big")
                return None

            mask_key = b""
            if masked:
                try:
                    mask_key = await self.reader.readexactly(4)
                except (asyncio.IncompleteReadError, ConnectionError, OSError):
                    return None

            try:
                payload = await self.reader.readexactly(length) if length else b""
            except (asyncio.IncompleteReadError, ConnectionError, OSError):
                return None

            if masked and length:
                payload = bytes(b ^ mask_key[i & 3] for i, b in enumerate(payload))

            if opcode == 0x8:  # Close
                await self.close(1000)
                return None
            if opcode == 0x9:  # Ping
                await self.send_frame(0xA, payload)
                continue
            if opcode == 0xA:  # Pong
                continue

            if opcode == 0x1:  # Text
                fragments = bytearray(payload)
                if fin:
                    return fragments.decode("utf-8", errors="replace")
                in_fragment = True
            elif opcode == 0x0 and in_fragment:  # Continuation
                fragments.extend(payload)
                if len(fragments) > MAX_WS_PAYLOAD:
                    await self.close(1009, "Message too big")
                    return None
                if fin:
                    return fragments.decode("utf-8", errors="replace")
            elif opcode == 0x2:  # Ignore binary frames gracefully
                continue
            else:
                await self.close(1002, "Protocol error")
                return None

        return None


class Room:
    def __init__(self, room_id: str, host: WebSocketConnection, password: str = "") -> None:
        self.room_id = room_id
        self.host = host
        self.password = password
        self.viewers: Dict[str, WebSocketConnection] = {}
        self.source_mode: str = "none"
        self.sync_state: Optional[Dict[str, Any]] = None
        self.created_at = time.time()

    @property
    def peers_count(self) -> int:
        return 1 + len(self.viewers)

    def all_clients(self) -> list[WebSocketConnection]:
        return [self.host, *self.viewers.values()]

    def get_client(self, client_id: str) -> Optional[WebSocketConnection]:
        if self.host.client_id == client_id:
            return self.host
        return self.viewers.get(client_id)


class ShareMovieServer:
    def __init__(self, public_dir: Path = PUBLIC_DIR) -> None:
        self.public_dir = public_dir.resolve()
        self.rooms: Dict[str, Room] = {}
        self._server: Optional[asyncio.AbstractServer] = None

    async def start(
        self,
        host: str = "0.0.0.0",
        port: int = 3000,
        ssl_context: Optional[ssl.SSLContext] = None,
    ) -> asyncio.AbstractServer:
        self._server = await asyncio.start_server(
            self._handle_connection, host, port, ssl=ssl_context
        )
        return self._server

    async def stop(self) -> None:
        for room in list(self.rooms.values()):
            for client in room.all_clients():
                await client.close(1001, "Server shutting down")
        self.rooms.clear()
        if self._server:
            self._server.close()
            await self._server.wait_closed()
            self._server = None

    async def _handle_connection(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        try:
            raw_headers = await asyncio.wait_for(
                reader.readuntil(b"\r\n\r\n"), timeout=15.0
            )
        except Exception:
            writer.close()
            return

        header_text = raw_headers.decode("latin-1", errors="replace")
        lines = header_text.split("\r\n")
        if not lines:
            writer.close()
            return

        parts = lines[0].split(" ")
        if len(parts) < 3:
            writer.close()
            return
        method, raw_target, _ = parts[0].upper(), parts[1], parts[2]

        headers: Dict[str, str] = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()

        parsed = urlparse(raw_target)
        path = unquote(parsed.path)

        if (
            path == "/ws"
            and headers.get("upgrade", "").lower() == "websocket"
            and "sec-websocket-key" in headers
        ):
            await self._handle_websocket(reader, writer, headers["sec-websocket-key"])
            return

        await self._handle_http(method, path, writer)

    async def _send_http(
        self,
        writer: asyncio.StreamWriter,
        status: int,
        reason: str,
        body: bytes,
        content_type: str = "text/plain; charset=utf-8",
        extra_headers: Optional[Dict[str, str]] = None,
    ) -> None:
        hdrs = {
            "Content-Type": content_type,
            "Content-Length": str(len(body)),
            "Connection": "close",
            "Cache-Control": "no-cache",
            "X-Content-Type-Options": "nosniff",
        }
        if extra_headers:
            hdrs.update(extra_headers)
        head = f"HTTP/1.1 {status} {reason}\r\n" + "".join(
            f"{k}: {v}\r\n" for k, v in hdrs.items()
        ) + "\r\n"
        try:
            writer.write(head.encode("latin-1") + body)
            await writer.drain()
        except Exception:
            pass
        finally:
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass

    async def _handle_http(
        self, method: str, path: str, writer: asyncio.StreamWriter
    ) -> None:
        if method not in ("GET", "HEAD"):
            await self._send_http(writer, 405, "Method Not Allowed", b"Method Not Allowed")
            return

        if path == "/healthz":
            body = json.dumps({"ok": True, "rooms": len(self.rooms)}).encode("utf-8")
            await self._send_http(
                writer,
                200,
                "OK",
                b"" if method == "HEAD" else body,
                "application/json; charset=utf-8",
            )
            return

        if path == "/api/ice-config":
            body = json.dumps({"iceServers": get_ice_servers()}).encode("utf-8")
            await self._send_http(
                writer,
                200,
                "OK",
                b"" if method == "HEAD" else body,
                "application/json; charset=utf-8",
            )
            return

        rel_path = "index.html" if path in ("", "/") else path.lstrip("/")
        target = (self.public_dir / rel_path).resolve()

        # Prevent directory traversal
        try:
            target.relative_to(self.public_dir)
        except ValueError:
            await self._send_http(writer, 403, "Forbidden", b"Forbidden")
            return

        if not target.is_file():
            await self._send_http(writer, 404, "Not Found", b"Not Found")
            return

        mime, _ = mimetypes.guess_type(str(target))
        if not mime:
            mime = "application/octet-stream"
        if mime.startswith("text/") or mime in (
            "application/javascript",
            "application/json",
            "image/svg+xml",
        ):
            mime = f"{mime}; charset=utf-8"

        data = target.read_bytes()
        await self._send_http(
            writer,
            200,
            "OK",
            b"" if method == "HEAD" else data,
            mime,
        )

    async def _handle_websocket(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        ws_key: str,
    ) -> None:
        accept = base64.b64encode(
            hashlib.sha1((ws_key + WS_MAGIC_GUID).encode("ascii")).digest()
        ).decode("ascii")
        response = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n"
            "\r\n"
        )
        writer.write(response.encode("ascii"))
        await writer.drain()

        client_id = f"c_{secrets.token_hex(4)}"
        ws = WebSocketConnection(reader, writer, client_id)

        try:
            while True:
                raw_msg = await ws.recv_text()
                if raw_msg is None:
                    break
                try:
                    msg = json.loads(raw_msg)
                    if isinstance(msg, dict):
                        await self._dispatch_ws_message(ws, msg)
                except json.JSONDecodeError:
                    await ws.send_json({"type": "error", "message": "消息格式无效"})
        finally:
            await self._handle_disconnect(ws)
            await ws.close()

    async def _dispatch_ws_message(
        self, ws: WebSocketConnection, msg: Dict[str, Any]
    ) -> None:
        msg_type = msg.get("type")

        if msg_type == "ping":
            await ws.send_json(
                {
                    "type": "pong",
                    "clientTime": msg.get("clientTime"),
                    "serverTime": int(time.time() * 1000),
                }
            )
            return

        if msg_type == "create":
            await self._handle_disconnect(ws)
            raw_room = str(msg.get("roomId", "")).strip().upper()
            if raw_room:
                room_id = "".join(c for c in raw_room if c.isalnum())[:16]
                if not room_id or room_id in self.rooms:
                    await ws.send_json({"type": "error", "message": "房间号不可用或已存在"})
                    return
            else:
                room_id = generate_room_id(set(self.rooms.keys()))

            password = str(msg.get("password", "")).strip()[:32]
            nickname = str(msg.get("nickname", "")).strip()[:24] or "房主"
            ws.room_id = room_id
            ws.role = "host"
            ws.nickname = nickname

            room = Room(room_id=room_id, host=ws, password=password)
            self.rooms[room_id] = room

            await ws.send_json(
                {
                    "type": "room-created",
                    "roomId": room_id,
                    "clientId": ws.client_id,
                    "role": "host",
                    "nickname": nickname,
                    "hasPassword": bool(password),
                    "peersCount": room.peers_count,
                }
            )
            return

        if msg_type == "join":
            await self._handle_disconnect(ws)
            room_id = str(msg.get("roomId", "")).strip().upper()
            password = str(msg.get("password", "")).strip()
            nickname = str(msg.get("nickname", "")).strip()[:24] or f"观众{ws.client_id[-4:]}"

            room = self.rooms.get(room_id)
            if not room:
                await ws.send_json({"type": "error", "message": "房间不存在或房主已离开"})
                return
            if room.password and room.password != password:
                await ws.send_json(
                    {"type": "error", "code": "WRONG_PASSWORD", "message": "房间密码不正确"}
                )
                return

            ws.room_id = room_id
            ws.role = "viewer"
            ws.nickname = nickname
            room.viewers[ws.client_id] = ws

            await ws.send_json(
                {
                    "type": "room-joined",
                    "roomId": room_id,
                    "clientId": ws.client_id,
                    "role": "viewer",
                    "nickname": nickname,
                    "hostId": room.host.client_id,
                    "hostName": room.host.nickname,
                    "sourceMode": room.source_mode,
                    "syncState": room.sync_state,
                    "peersCount": room.peers_count,
                    "serverTime": int(time.time() * 1000),
                }
            )

            await room.host.send_json(
                {
                    "type": "viewer-joined",
                    "viewerId": ws.client_id,
                    "nickname": nickname,
                    "peersCount": room.peers_count,
                }
            )
            await self._broadcast_room(
                room,
                {"type": "room-stats", "peersCount": room.peers_count},
                exclude_id=room.host.client_id,
            )
            return

        # Below require active room membership
        if not ws.room_id or ws.room_id not in self.rooms:
            await ws.send_json({"type": "error", "message": "当前未加入任何房间"})
            return

        room = self.rooms[ws.room_id]

        if msg_type == "signal":
            target_id = str(msg.get("targetId", ""))
            target = room.get_client(target_id)
            if target and target.client_id != ws.client_id:
                await target.send_json(
                    {
                        "type": "signal",
                        "fromId": ws.client_id,
                        "data": msg.get("data"),
                    }
                )
            return

        if msg_type == "source-mode":
            if ws.role != "host":
                return
            mode = str(msg.get("mode", "none"))
            if mode not in ("none", "file", "screen", "url"):
                mode = "none"
            room.source_mode = mode
            if mode != "url":
                room.sync_state = None
            await self._broadcast_room(
                room,
                {"type": "source-mode", "mode": mode},
                exclude_id=ws.client_id,
            )
            return

        if msg_type == "url-sync":
            if ws.role != "host":
                return
            now_ms = int(time.time() * 1000)
            state = {
                "url": str(msg.get("url", ""))[:2048],
                "currentTime": float(msg.get("currentTime", 0.0)),
                "paused": bool(msg.get("paused", True)),
                "playbackRate": float(msg.get("playbackRate", 1.0)),
                "serverTime": now_ms,
            }
            room.source_mode = "url"
            room.sync_state = state
            await self._broadcast_room(
                room,
                {"type": "url-sync", **state},
                exclude_id=ws.client_id,
            )
            return

        if msg_type == "chat":
            text = str(msg.get("text", "")).strip()[:300]
            if not text:
                return
            payload = {
                "type": "chat",
                "fromId": ws.client_id,
                "nickname": ws.nickname,
                "role": ws.role,
                "text": text,
                "ts": int(time.time() * 1000),
            }
            await self._broadcast_room(room, payload)
            return

    async def _broadcast_room(
        self,
        room: Room,
        payload: Dict[str, Any],
        exclude_id: Optional[str] = None,
    ) -> None:
        tasks = [
            client.send_json(payload)
            for client in room.all_clients()
            if client.client_id != exclude_id and not client.closed
        ]
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    async def _handle_disconnect(self, ws: WebSocketConnection) -> None:
        room_id = ws.room_id
        if not room_id:
            return
        ws.room_id = None
        room = self.rooms.get(room_id)
        if not room:
            return

        if ws.role == "host":
            self.rooms.pop(room_id, None)
            await self._broadcast_room(
                room,
                {"type": "host-left", "message": "房主已结束放映并离开房间"},
                exclude_id=ws.client_id,
            )
            for viewer in room.viewers.values():
                viewer.room_id = None
        else:
            if ws.client_id in room.viewers:
                del room.viewers[ws.client_id]
                await room.host.send_json(
                    {
                        "type": "viewer-left",
                        "viewerId": ws.client_id,
                        "nickname": ws.nickname,
                        "peersCount": room.peers_count,
                    }
                )
                await self._broadcast_room(
                    room,
                    {"type": "room-stats", "peersCount": room.peers_count},
                    exclude_id=room.host.client_id,
                )


def build_ssl_context() -> Optional[ssl.SSLContext]:
    cert_path = os.environ.get("SSL_CERT", "").strip()
    key_path = os.environ.get("SSL_KEY", "").strip()
    if cert_path and key_path:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(certfile=cert_path, keyfile=key_path)
        return ctx
    return None


async def main() -> None:
    load_dotenv(BASE_DIR / ".env")
    host = os.environ.get("HOST", "0.0.0.0")
    port = int(os.environ.get("PORT", "3000"))
    ssl_ctx = build_ssl_context()
    scheme = "https" if ssl_ctx else "http"

    app = ShareMovieServer(PUBLIC_DIR)
    server = await app.start(host=host, port=port, ssl_context=ssl_ctx)

    print(f"ShareMovie server running on {scheme}://{host}:{port}")
    print(f"Open locally: {scheme}://localhost:{port}")

    try:
        async with server:
            await server.serve_forever()
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass
    finally:
        await app.stop()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
