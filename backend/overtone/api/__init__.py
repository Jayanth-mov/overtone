"""HTTP API (spec §5).  ``create_app`` builds the FastAPI app; ``python -m overtone`` serves it."""

from .app import create_app

__all__ = ["create_app"]
