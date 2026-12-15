"""Serve the built frontend alongside the existing API in the container."""
import os
from fastapi.staticfiles import StaticFiles

from .main import app

app.mount("/", StaticFiles(directory=os.getenv("STATIC_DIR", "/app/static"), html=True), name="frontend")
