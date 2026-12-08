from contextlib import asynccontextmanager
from uuid import uuid4

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker
from starlette.exceptions import HTTPException
from starlette.middleware.cors import CORSMiddleware

from .api import admin, audio, devices, drive, jobs, search, sessions
from .config import Settings
from .db import create_database, migrate
from .errors import APIError, error_response
from .mcp.server import router as mcp_router, rpc_error


class RequestLimits:
    def __init__(self, app, *, maximum: int):
        self.app = app
        self.maximum = maximum

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        request = Request(scope)
        request.state.request_id = str(uuid4())
        audio_upload = request.method == "PUT" and "/audio/" in request.url.path
        if not audio_upload and request.method in {"POST", "PUT", "DELETE", "PATCH"}:
            size = request.headers.get("content-length", "")
            if size and (not size.isdecimal() or len(size) > 19 or int(size) > self.maximum):
                response = error_response(request, APIError(413, "body_too_large", "The request exceeds the limit."))
                await response(scope, receive, send)
                return
            original_receive = receive
            received = 0

            async def bounded_receive():
                nonlocal received
                message = await original_receive()
                received += len(message.get("body", b""))
                if received > self.maximum:
                    raise APIError(413, "body_too_large", "The request exceeds the limit.")
                return message

            receive = bounded_receive

        async def headers_send(message):
            if message["type"] == "http.response.start":
                message = dict(message)
                headers = message.setdefault("headers", [])
                headers.append((b"x-request-id", request.state.request_id.encode()))
                if request.url.path not in {"/healthz", "/openapi.json", "/docs", "/redoc"} and not any(
                    name.lower() == b"cache-control" for name, _ in headers
                ):
                    headers.append((b"cache-control", b"private, no-store"))
            await send(message)

        await self.app(scope, receive, headers_send)


def create_app(settings: Settings | None = None, *, mcp_only: bool = False) -> FastAPI:
    settings = settings or Settings()

    @asynccontextmanager
    async def lifespan(application: FastAPI):
        engine = create_database(settings)
        try:
            migrate(engine)
            application.state.sessions = sessionmaker(engine, expire_on_commit=False)
            yield
        finally:
            engine.dispose()

    app = FastAPI(title="Lectra Server", version="1.0", lifespan=lifespan)
    app.state.settings = settings
    app.add_middleware(RequestLimits, maximum=settings.max_json_size)
    app.add_middleware(CORSMiddleware, allow_origins=settings.cors_origins,
                       allow_methods=["GET", "POST", "PUT", "DELETE", "PATCH"],
                       allow_headers=["Authorization", "Content-Type", "If-Match", "Range", "Idempotency-Key",
                                      "X-Lectra-Audio-Metadata", "X-Lectra-Lease", "MCP-Protocol-Version"],
                       expose_headers=["ETag", "Content-Range", "X-Request-ID"])

    @app.exception_handler(HTTPException)
    async def http_error(request: Request, exc: HTTPException):
        return error_response(request, exc)

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, exc: RequestValidationError):
        if request.url.path == "/mcp" and settings.mcp_enabled:
            parse_error = any(error["type"] == "json_invalid" for error in exc.errors())
            return JSONResponse(rpc_error(None, -32700 if parse_error else -32600,
                                          "Parse error" if parse_error else "Invalid Request"), status_code=400)
        return error_response(request, APIError(422, "validation_error", "The request does not match the schema."))

    @app.exception_handler(IntegrityError)
    async def integrity_error(request: Request, _exc: IntegrityError):
        return error_response(request, APIError(409, "write_conflict", "The request conflicts with stored data."))

    @app.exception_handler(Exception)
    async def internal_error(request: Request, _exc: Exception):
        return error_response(request, APIError(500, "internal_error", "The server could not complete the request."))

    @app.get("/healthz")
    def health():
        return {"status": "ok"}

    if not mcp_only:
        for router in (admin.router, devices.router, sessions.router, audio.router, jobs.router, search.router, drive.router):
            app.include_router(router)
    app.include_router(mcp_router)
    return app


def create_mcp_app() -> FastAPI:
    return create_app(mcp_only=True)


app = create_app()
