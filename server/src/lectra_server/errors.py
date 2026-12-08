from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse


class APIError(HTTPException):
    def __init__(self, status: int, code: str, message: str, *, headers=None, current=None):
        super().__init__(status, message, headers=headers)
        self.code = code
        self.current = current


def error_response(request: Request, exc: HTTPException) -> JSONResponse:
    code = getattr(exc, "code", {
        404: "not_found", 405: "method_not_allowed", 413: "body_too_large",
    }.get(exc.status_code, "request_failed"))
    data = {"error": {
        "code": code,
        "message": exc.detail,
        "retryable": exc.status_code in (429, 503),
        "request_id": request.state.request_id,
    }}
    current = getattr(exc, "current", None)
    if current is not None:
        data["current"] = current
    return JSONResponse(data, status_code=exc.status_code, headers=exc.headers)


def missing() -> APIError:
    return APIError(404, "not_found", "Resource not found.")
