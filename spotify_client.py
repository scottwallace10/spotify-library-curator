"""Spotify Web API client (2026-compliant) using OAuth 2.0 PKCE and Python stdlib only."""

from __future__ import annotations

import base64
import hashlib
import http.server
import json
import os
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

AUTH_URL = "https://accounts.spotify.com/authorize"
TOKEN_URL = "https://accounts.spotify.com/api/token"
API_BASE = "https://api.spotify.com/v1"

DEFAULT_REDIRECT_URI = "http://127.0.0.1:8888/callback"

DEFAULT_SCOPES = [
    "user-read-private",
    "user-library-read",
    "user-library-modify",
    "playlist-read-private",
    "playlist-read-collaborative",
    "playlist-modify-private",
    "playlist-modify-public",
    "user-top-read",
    "user-read-recently-played",
    "user-read-currently-playing",
]


class SpotifyAPIError(RuntimeError):
    """Raised when the Spotify Web API returns an error response."""

    def __init__(self, status: int, message: str, url: str = "", body: str = ""):
        self.status = status
        self.url = url
        self.body = body
        super().__init__(f"Spotify API HTTP {status} ({url}): {message}")


def load_dotenv(env_path: Path) -> None:
    """Minimal .env loader (does not overwrite existing environment variables)."""
    if not env_path.exists():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def generate_pkce_pair() -> tuple[str, str]:
    """Return (code_verifier, code_challenge) for S256 PKCE."""
    verifier = _b64url(secrets.token_bytes(64))
    challenge = _b64url(hashlib.sha256(verifier.encode("ascii")).digest())
    return verifier, challenge


def chunked(items: list[Any], size: int) -> list[list[Any]]:
    return [items[i : i + size] for i in range(0, len(items), size)]


def _parse_error_message(body_bytes: bytes) -> str:
    text = body_bytes.decode("utf-8", errors="replace").strip()
    if not text:
        return "Empty error body"
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        return text[:400]
    if isinstance(parsed, dict):
        if "error_description" in parsed:
            return f"{parsed.get('error')}: {parsed['error_description']}"
        err = parsed.get("error")
        if isinstance(err, dict):
            return str(err.get("message", text[:400]))
        if err:
            return str(err)
    return text[:400]


@dataclass
class TokenState:
    access_token: str
    refresh_token: str
    expires_at: float
    scope: str
    token_type: str = "Bearer"

    def is_expired(self, leeway_seconds: int = 60) -> bool:
        return time.time() >= (self.expires_at - leeway_seconds)

    def to_dict(self) -> dict[str, Any]:
        return {
            "access_token": self.access_token,
            "refresh_token": self.refresh_token,
            "expires_at": self.expires_at,
            "scope": self.scope,
            "token_type": self.token_type,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "TokenState":
        return cls(
            access_token=data["access_token"],
            refresh_token=data.get("refresh_token", ""),
            expires_at=float(data.get("expires_at", 0)),
            scope=data.get("scope", ""),
            token_type=data.get("token_type", "Bearer"),
        )


class SpotifyClient:
    """Thin, resilient Spotify Web API client supporting PKCE auth and 2026 endpoints."""

    def __init__(
        self,
        client_id: str,
        token_path: Path,
        redirect_uri: str = DEFAULT_REDIRECT_URI,
        scopes: list[str] | None = None,
    ):
        self.client_id = client_id.strip()
        self.token_path = token_path
        self.redirect_uri = redirect_uri.strip()
        self.scopes = scopes or list(DEFAULT_SCOPES)
        self._tokens: TokenState | None = self._load_tokens()

    # ------------------------------------------------------------------
    # Token persistence & OAuth 2.0 PKCE
    # ------------------------------------------------------------------
    def _load_tokens(self) -> TokenState | None:
        if not self.token_path.exists():
            return None
        try:
            data = json.loads(self.token_path.read_text(encoding="utf-8"))
            return TokenState.from_dict(data)
        except Exception:
            return None

    def _save_tokens(self, tokens: TokenState) -> None:
        self.token_path.parent.mkdir(parents=True, exist_ok=True)
        self.token_path.write_text(
            json.dumps(tokens.to_dict(), indent=2) + "\n", encoding="utf-8"
        )
        try:
            os.chmod(self.token_path, 0o600)
        except OSError:
            pass
        self._tokens = tokens

    def authenticate_interactive(self, open_browser: bool = True, timeout: int = 180) -> TokenState:
        """Run OAuth 2.0 PKCE flow using a local loopback server."""
        if not self.client_id:
            raise ValueError(
                "SPOTIFY_CLIENT_ID is required. Set it in .env or pass --client-id."
            )

        parsed_redirect = urllib.parse.urlparse(self.redirect_uri)
        host = parsed_redirect.hostname or "127.0.0.1"
        port = parsed_redirect.port or 8888
        callback_path = parsed_redirect.path or "/callback"

        verifier, challenge = generate_pkce_pair()
        state = _b64url(secrets.token_bytes(24))

        params = {
            "response_type": "code",
            "client_id": self.client_id,
            "scope": " ".join(self.scopes),
            "redirect_uri": self.redirect_uri,
            "state": state,
            "code_challenge_method": "S256",
            "code_challenge": challenge,
        }
        auth_url = f"{AUTH_URL}?{urllib.parse.urlencode(params)}"

        callback_result: dict[str, str] = {}
        done_event = threading.Event()

        class CallbackHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def do_GET(self) -> None:  # noqa: N802
                req = urllib.parse.urlparse(self.path)
                if req.path != callback_path:
                    self.send_response(404)
                    self.end_headers()
                    return
                qs = urllib.parse.parse_qs(req.query)
                if "error" in qs:
                    callback_result["error"] = qs["error"][0]
                if "code" in qs:
                    callback_result["code"] = qs["code"][0]
                if "state" in qs:
                    callback_result["state"] = qs["state"][0]

                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.end_headers()
                if "code" in callback_result:
                    html = (
                        "<html><body style='font-family:system-ui;padding:2rem'>"
                        "<h2>Spotify authorization complete</h2>"
                        "<p>You can close this tab and return to your terminal.</p>"
                        "</body></html>"
                    )
                else:
                    err = callback_result.get("error", "unknown error")
                    html = (
                        "<html><body style='font-family:system-ui;padding:2rem'>"
                        f"<h2>Authorization failed: {err}</h2>"
                        "<p>Check your terminal for details.</p>"
                        "</body></html>"
                    )
                self.wfile.write(html.encode("utf-8"))
                done_event.set()

        server = http.server.HTTPServer((host, port), CallbackHandler)
        server_thread = threading.Thread(target=server.serve_forever, daemon=True)
        server_thread.start()

        print("\nOpen this URL to authorize Spotify access:\n")
        print(f"  {auth_url}\n")
        print(f"Listening for callback on {self.redirect_uri} (timeout {timeout}s)...")
        if open_browser:
            webbrowser.open(auth_url)

        try:
            if not done_event.wait(timeout=timeout):
                raise TimeoutError(
                    f"Timed out after {timeout}s waiting for Spotify callback on {self.redirect_uri}."
                )
        finally:
            server.shutdown()
            server.server_close()

        if "error" in callback_result:
            raise RuntimeError(f"Spotify authorization error: {callback_result['error']}")
        if callback_result.get("state") != state:
            raise RuntimeError("OAuth state mismatch — aborting for security.")
        code = callback_result.get("code")
        if not code:
            raise RuntimeError("No authorization code received from Spotify.")

        return self._exchange_code(code, verifier)

    def _post_token(self, form_data: dict[str, str]) -> dict[str, Any]:
        encoded = urllib.parse.urlencode(form_data).encode("utf-8")
        req = urllib.request.Request(
            TOKEN_URL,
            data=encoded,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            body = exc.read()
            raise SpotifyAPIError(
                exc.code, _parse_error_message(body), TOKEN_URL, body.decode("utf-8", "replace")
            ) from exc

    def _exchange_code(self, code: str, code_verifier: str) -> TokenState:
        payload = self._post_token(
            {
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": self.redirect_uri,
                "client_id": self.client_id,
                "code_verifier": code_verifier,
            }
        )
        tokens = TokenState(
            access_token=payload["access_token"],
            refresh_token=payload.get("refresh_token", ""),
            expires_at=time.time() + float(payload.get("expires_in", 3600)),
            scope=payload.get("scope", " ".join(self.scopes)),
            token_type=payload.get("token_type", "Bearer"),
        )
        self._save_tokens(tokens)
        return tokens

    def refresh_access_token(self) -> TokenState:
        if not self._tokens or not self._tokens.refresh_token:
            raise RuntimeError(
                "No refresh token found. Run `python3 spotify_tool.py auth` first."
            )
        if not self.client_id:
            raise ValueError("SPOTIFY_CLIENT_ID is required to refresh tokens.")
        payload = self._post_token(
            {
                "grant_type": "refresh_token",
                "refresh_token": self._tokens.refresh_token,
                "client_id": self.client_id,
            }
        )
        tokens = TokenState(
            access_token=payload["access_token"],
            refresh_token=payload.get("refresh_token") or self._tokens.refresh_token,
            expires_at=time.time() + float(payload.get("expires_in", 3600)),
            scope=payload.get("scope", self._tokens.scope),
            token_type=payload.get("token_type", "Bearer"),
        )
        self._save_tokens(tokens)
        return tokens

    def _ensure_token(self) -> str:
        if not self._tokens:
            raise RuntimeError(
                "Not authenticated yet. Run `python3 spotify_tool.py auth` first."
            )
        if self._tokens.is_expired():
            self.refresh_access_token()
        return self._tokens.access_token

    # ------------------------------------------------------------------
    # Low-level HTTP with 401 refresh + 429/5xx retry
    # ------------------------------------------------------------------
    def request(
        self,
        method: str,
        path_or_url: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: dict[str, Any] | list[Any] | None = None,
        max_retries: int = 5,
    ) -> Any:
        if path_or_url.startswith("http://") or path_or_url.startswith("https://"):
            url = path_or_url
        else:
            url = f"{API_BASE}/{path_or_url.lstrip('/')}"

        if params:
            clean_params = {k: v for k, v in params.items() if v is not None}
            if clean_params:
                sep = "&" if "?" in url else "?"
                url = f"{url}{sep}{urllib.parse.urlencode(clean_params)}"

        body_bytes: bytes | None = None
        if json_body is not None:
            body_bytes = json.dumps(json_body).encode("utf-8")

        # A write with an ambiguous result must be reconciled before retrying.
        retry_safe = method.upper() == "GET"
        refreshed_once = False
        for attempt in range(max_retries):
            token = self._ensure_token()
            headers = {
                "Authorization": f"Bearer {token}",
                "Accept": "application/json",
            }
            if body_bytes is not None:
                headers["Content-Type"] = "application/json"

            req = urllib.request.Request(
                url, data=body_bytes, headers=headers, method=method.upper()
            )
            try:
                with urllib.request.urlopen(req, timeout=30) as resp:
                    raw = resp.read()
                    if not raw:
                        return None
                    return json.loads(raw.decode("utf-8"))
            except urllib.error.HTTPError as exc:
                raw_err = exc.read()
                if exc.code == 401 and not refreshed_once:
                    refreshed_once = True
                    self.refresh_access_token()
                    continue
                if exc.code == 429:
                    retry_after = float(exc.headers.get("Retry-After", "2"))
                    wait_s = min(max(retry_after, 1.0) + 0.5, 60.0)
                    time.sleep(wait_s)
                    continue
                if retry_safe and exc.code in (500, 502, 503, 504) and attempt < max_retries - 1:
                    time.sleep(min(2**attempt, 16))
                    continue
                raise SpotifyAPIError(
                    exc.code,
                    _parse_error_message(raw_err),
                    url,
                    raw_err.decode("utf-8", "replace"),
                ) from exc
            except urllib.error.URLError as exc:
                if retry_safe and attempt < max_retries - 1:
                    time.sleep(min(2**attempt, 16))
                    continue
                raise RuntimeError(f"Network error calling {url}: {exc}") from exc

        raise RuntimeError(f"Exhausted retries calling {method} {url}")

    def paginate(
        self,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        on_page: Callable[[int, int | None], None] | None = None,
    ) -> list[dict[str, Any]]:
        """Follow Spotify `next` links and collect all items."""
        items: list[dict[str, Any]] = []
        next_url: str | None = path
        first_params = params
        while next_url:
            page = self.request("GET", next_url, params=first_params)
            first_params = None
            if not isinstance(page, dict) or not isinstance(page.get("items"), list) or "next" not in page:
                raise RuntimeError("Incomplete Spotify page")
            batch = page["items"]
            items.extend(batch)
            if on_page:
                on_page(len(items), page.get("total"))
            next_url = page.get("next")
            if (not next_url and page.get("total") is not None and len(items) != page["total"]) or (next_url and not batch):
                raise RuntimeError("Spotify collection changed during pagination. Retry after checking it.")
        return items

    # ------------------------------------------------------------------
    # Read endpoints
    # ------------------------------------------------------------------
    def get_me(self) -> dict[str, Any]:
        return self.request("GET", "/me")

    def get_liked_songs(
        self, on_page: Callable[[int, int | None], None] | None = None
    ) -> list[dict[str, Any]]:
        return self.paginate("/me/tracks", params={"limit": 50}, on_page=on_page)

    def get_saved_albums(
        self, on_page: Callable[[int, int | None], None] | None = None
    ) -> list[dict[str, Any]]:
        return self.paginate("/me/albums", params={"limit": 50}, on_page=on_page)

    def get_playlists(
        self, on_page: Callable[[int, int | None], None] | None = None
    ) -> list[dict[str, Any]]:
        return self.paginate("/me/playlists", params={"limit": 50}, on_page=on_page)

    def get_playlist_items(
        self,
        playlist_id: str,
        on_page: Callable[[int, int | None], None] | None = None,
    ) -> list[dict[str, Any]]:
        """Fetch playlist items using the 2026 `/playlists/{id}/items` endpoint."""
        return self.paginate(
            f"/playlists/{playlist_id}/items",
            params={"limit": 50, "additional_types": "track,episode"},
            on_page=on_page,
        )

    def get_top_tracks(
        self, time_range: str = "medium_term", limit: int = 50
    ) -> list[dict[str, Any]]:
        data = self.request(
            "GET", "/me/top/tracks", params={"time_range": time_range, "limit": limit}
        )
        return (data or {}).get("items", [])

    def get_top_artists(
        self, time_range: str = "medium_term", limit: int = 50
    ) -> list[dict[str, Any]]:
        data = self.request(
            "GET", "/me/top/artists", params={"time_range": time_range, "limit": limit}
        )
        return (data or {}).get("items", [])

    def has_scope(self, scope: str) -> bool:
        if not self._tokens or not self._tokens.scope:
            return False
        return scope in self._tokens.scope.split()

    def get_recently_played(self, limit: int = 50) -> list[dict[str, Any]]:
        data = self.request("GET", "/me/player/recently-played", params={"limit": limit})
        return (data or {}).get("items", [])

    def get_currently_playing(self) -> dict[str, Any] | None:
        """Return currently playing playback state, or None when idle (HTTP 204)."""
        return self.request(
            "GET",
            "/me/player/currently-playing",
            params={"additional_types": "track"},
        )

    def search_tracks(self, query: str, limit: int = 10) -> list[dict[str, Any]]:
        data = self.request(
            "GET", "/search", params={"q": query, "type": "track", "limit": limit}
        )
        return ((data or {}).get("tracks") or {}).get("items", [])

    # ------------------------------------------------------------------
    # Write endpoints (2026 `/me/library` & `/playlists/{id}/items`)
    # ------------------------------------------------------------------
    def save_to_library(self, uris: list[str]) -> int:
        """Save tracks/albums/etc. to the user's library via PUT /me/library (max 40/req)."""
        total = 0
        for batch in chunked(uris, 40):
            self.request("PUT", "/me/library", params={"uris": ",".join(batch)})
            total += len(batch)
        return total

    def remove_from_library(self, uris: list[str]) -> int:
        """Remove tracks/albums/etc. from the user's library via DELETE /me/library (max 40/req)."""
        total = 0
        for batch in chunked(uris, 40):
            self.request("DELETE", "/me/library", params={"uris": ",".join(batch)})
            total += len(batch)
        return total

    def check_library_contains(self, uris: list[str]) -> dict[str, bool]:
        """Check whether URIs are in the user's library via GET /me/library/contains."""
        result: dict[str, bool] = {}
        for batch in chunked(uris, 40):
            flags = self.request(
                "GET", "/me/library/contains", params={"uris": ",".join(batch)}
            )
            if not isinstance(flags, list) or len(flags) != len(batch) or not all(isinstance(v, bool) for v in flags):
                raise RuntimeError("Incomplete Spotify membership check. No changes attempted for this batch.")
            for uri, is_saved in zip(batch, flags):
                result[uri] = bool(is_saved)
        return result

    def create_playlist(
        self, name: str, description: str = "", public: bool = False
    ) -> dict[str, Any]:
        """Create a playlist for the current user via POST /me/playlists."""
        return self.request(
            "POST",
            "/me/playlists",
            json_body={"name": name, "description": description, "public": public},
        )

    def add_playlist_items(self, playlist_id: str, uris: list[str], *, position: int | None = None) -> int:
        """Add track/episode URIs to a playlist via POST /playlists/{id}/items (max 100/req)."""
        total = 0
        for batch in chunked(uris, 100):
            body: dict[str, Any] = {"uris": batch}
            if position is not None:
                body["position"] = position + total
            self.request("POST", f"/playlists/{playlist_id}/items", json_body=body)
            total += len(batch)
        return total

    def remove_playlist_items(self, playlist_id: str, uris: list[str]) -> int:
        """Remove items from a playlist via DELETE /playlists/{id}/items (max 100/req)."""
        total = 0
        for batch in chunked(uris, 100):
            self.request(
                "DELETE",
                f"/playlists/{playlist_id}/items",
                json_body={"items": [{"uri": uri} for uri in batch]},
            )
            total += len(batch)
        return total
