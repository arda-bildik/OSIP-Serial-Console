import asyncio
from abc import ABC, abstractmethod
from typing import Callable


class BaseUDPHandler(asyncio.DatagramProtocol, ABC):
    """
    Base class for asyncio UDP control protocols.

    Subclass and override _dispatch() to implement instrument-specific logic.
    Pass the subclass (not an instance) as a factory to create_instrument_app()
    or UDPControlServer:

        class MyUDPHandler(BaseUDPHandler):
            async def _dispatch(self, cmd, addr):
                if cmd == "READ":
                    return f"{meter.current_value}\\n"
                return None

        app = create_instrument_app(..., udp_handler=lambda: MyUDPHandler(), ...)
    """

    def __init__(self) -> None:
        self._transport: asyncio.DatagramTransport | None = None

    def connection_made(self, transport: asyncio.DatagramTransport) -> None:
        self._transport = transport

    def datagram_received(self, data: bytes, addr: tuple) -> None:
        cmd = data.decode(errors="replace").strip()
        if cmd:
            asyncio.ensure_future(self._handle(cmd, addr))

    def error_received(self, exc: Exception) -> None:
        print(f"[UDP] Socket error: {exc}")

    def connection_lost(self, exc: Exception | None) -> None:
        self._transport = None

    async def _handle(self, cmd: str, addr: tuple) -> None:
        try:
            reply = await self._dispatch(cmd, addr)
            if reply is not None:
                self.send_reply(reply, addr)
        except Exception as exc:
            self.send_reply(f"ERR: {exc}\n", addr)

    @abstractmethod
    async def _dispatch(self, cmd: str, addr: tuple) -> str | None:
        """
        Handle one UDP command.

        Return a reply string (should end with '\\n') to send back to the sender,
        or None for fire-and-forget commands that need no reply.
        """

    def send_reply(self, reply: str, addr: tuple) -> None:
        if self._transport is not None:
            payload = reply.encode() if isinstance(reply, str) else reply
            self._transport.sendto(payload, addr)


class UDPControlServer:
    """
    Lifecycle wrapper for a BaseUDPHandler subclass.

    Useful when you need programmatic start/stop outside of the FastAPI lifespan.
    For most cases, pass udp_handler to create_instrument_app() instead.
    """

    def __init__(
        self,
        handler_factory: Callable[[], BaseUDPHandler],
        host: str = "0.0.0.0",
        port: int = 9000,
    ) -> None:
        self._factory = handler_factory
        self._host = host
        self._port = port
        self._transport: asyncio.DatagramTransport | None = None

    async def start(self) -> None:
        loop = asyncio.get_running_loop()
        self._transport, _ = await loop.create_datagram_endpoint(
            self._factory,
            local_addr=(self._host, self._port),
        )
        print(f"[UDP] Listening on {self._host}:{self._port}")

    async def stop(self) -> None:
        if self._transport is not None:
            self._transport.close()
            self._transport = None
