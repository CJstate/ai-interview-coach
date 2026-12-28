"""AI Interview Coach — FastAPI backend application package.

This package is the clean, SRS-aligned rebuild of the backend. The architecture
follows the Software Requirements Specification (SRS v0.1):

  * All computer vision + speech transcription runs *locally* in this process
    (CON-1, CON-2); the browser only captures and records.
  * Analysis is *batch / post-answer*, never real-time (CON-3).
  * Business logic lives in the service layer (``app.services``); FastAPI route
    handlers stay thin (NFR-16).
"""

__version__ = "0.1.0"
