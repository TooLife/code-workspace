from __future__ import annotations


class AppError(Exception):
    """Business failure. The HTTP adapter turns this into {code, message}."""

    def __init__(self, message: str, code: str = "BAD_REQUEST", status_code: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.status_code = status_code


class NotFoundError(AppError):
    def __init__(self, message: str, code: str = "NOT_FOUND") -> None:
        super().__init__(message, code=code, status_code=404)


class ConflictError(AppError):
    def __init__(self, message: str, code: str = "CONFLICT") -> None:
        super().__init__(message, code=code, status_code=409)


class UnauthorizedError(AppError):
    def __init__(self, message: str, code: str = "UNAUTHORIZED") -> None:
        super().__init__(message, code=code, status_code=401)


class ForbiddenError(AppError):
    def __init__(self, message: str, code: str = "FORBIDDEN") -> None:
        super().__init__(message, code=code, status_code=403)


class LocalExecutionRequired(AppError):
    """Filesystem and Git work belongs to the client process, never this API."""

    def __init__(self, message: str = "请在当前电脑的客户端执行") -> None:
        super().__init__(message, code="LOCAL_EXECUTION_REQUIRED", status_code=409)
