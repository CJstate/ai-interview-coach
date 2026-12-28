"""Structured logging setup (SRS NFR-21: Observability).

Provides a single ``configure_logging`` entry point used at application startup.
The log level is controlled by ``settings.log_level`` (env: ``LOG_LEVEL``).

Security note (NFR-11, CI-3): the Anthropic API key and answer transcripts must
never be logged. Service code is responsible for not passing such values to the
logger; this module only configures formatting and level.
"""

from __future__ import annotations

import logging

from app.config import settings

_LOG_FORMAT = "%(asctime)s | %(levelname)-8s | %(name)s | %(message)s"


def configure_logging() -> None:
    """Configure root logging once, idempotently."""
    level = getattr(logging, settings.log_level.upper(), logging.INFO)
    logging.basicConfig(level=level, format=_LOG_FORMAT, force=True)
    # Quiet down noisy third-party loggers; raise to INFO via LOG_LEVEL if needed.
    logging.getLogger("uvicorn.access").setLevel(max(level, logging.INFO))


def get_logger(name: str) -> logging.Logger:
    """Return a module-scoped logger."""
    return logging.getLogger(name)
