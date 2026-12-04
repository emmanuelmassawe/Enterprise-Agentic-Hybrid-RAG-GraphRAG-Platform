"""Build a canonical app URI from raw secret without logging or changing secrets.

Opt-in only: existing_url preserves current behavior. No owner credentials, SQL,
network requests, GITHUB_ENV writes, or provider mutation in this module.
"""
import re
from urllib.parse import quote


class DatabaseUrlInputError(ValueError):
    """Only fixed reviewed messages; never include input values."""


def application_database_url(env):
    source = env.get("STAGING_DATABASE_URL_SOURCE", "existing_url")
    if source == "existing_url":
        url = env.get("STAGING_DATABASE_URL", "")
        if not url:
            raise DatabaseUrlInputError("STAGING_DATABASE_URL is missing or empty")
        return url
    if source != "app_password":
        raise DatabaseUrlInputError("database URL source must be existing_url or app_password")
    host = env.get("STAGING_NEON_HOST", "")
    if not re.fullmatch(r"ep-[a-z0-9-]+\.[a-z0-9.-]+\.neon\.tech", host) or "-pooler." in host:
        raise DatabaseUrlInputError("STAGING_NEON_HOST must be a direct Neon hostname")
    database = env.get("STAGING_NEON_DATABASE", "")
    if not database or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in database):
        raise DatabaseUrlInputError("STAGING_NEON_DATABASE must be set without whitespace or controls")
    password = env.get("STAGING_APP_DB_PASSWORD", "")
    if not password:
        raise DatabaseUrlInputError("STAGING_APP_DB_PASSWORD is missing or empty in staging-evals Environment")
    if any(c in password for c in ("\x00", "\r", "\n")):
        raise DatabaseUrlInputError("STAGING_APP_DB_PASSWORD contains NUL, CR or LF")
    if password == "change-me-in-ci-only" or len(password) < 32:
        raise DatabaseUrlInputError("STAGING_APP_DB_PASSWORD must be the raw non-placeholder application password of at least 32 characters")
    try:
        encoded_password = quote(password, safe="", encoding="utf-8", errors="strict")
        encoded_database = quote(database, safe="", encoding="utf-8", errors="strict")
    except UnicodeError:
        raise DatabaseUrlInputError("database/password input must be valid UTF-8") from None
    return (f"postgresql://app_user:{encoded_password}@{host}:5432/{encoded_database}"
            "?sslmode=require&channel_binding=require")
