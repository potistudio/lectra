from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from fastapi import Request
from sqlalchemy import Column, Integer, MetaData, Table, create_engine, event, inspect, select, text
from sqlalchemy.engine import Engine, make_url
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from .config import Settings
from .models import Base


def create_database(settings: Settings) -> Engine:
    url = make_url(settings.database_url)
    if url.drivername in {"postgres", "postgresql"}:
        url = url.set(drivername="postgresql+psycopg")
    if url.get_backend_name() != "sqlite":
        return create_engine(url, pool_pre_ping=True, hide_parameters=True)

    options = {"check_same_thread": False}
    if url.database in {None, "", ":memory:"}:
        engine = create_engine(url, connect_args=options, poolclass=StaticPool, hide_parameters=True)
    else:
        Path(url.database).parent.mkdir(parents=True, exist_ok=True)
        engine = create_engine(url, connect_args=options, hide_parameters=True)

    @event.listens_for(engine, "connect")
    def configure_sqlite(connection, _):
        cursor = connection.cursor()
        try:
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.execute("PRAGMA busy_timeout=10000")
            cursor.execute("PRAGMA journal_mode=WAL")
        finally:
            cursor.close()

    return engine


_schema = MetaData()
_versions = Table("schema_migrations", _schema, Column("version", Integer, primary_key=True))


def initial_schema(connection) -> None:
    Base.metadata.create_all(connection)
    if connection.dialect.name == "postgresql":
        available = set(connection.scalars(text(
            "SELECT name FROM pg_available_extensions WHERE name IN ('vector', 'pg_bigm')"
        )))
        if "vector" in available:
            connection.execute(text("CREATE EXTENSION IF NOT EXISTS vector"))
        if "pg_bigm" in available:
            connection.execute(text("CREATE EXTENSION IF NOT EXISTS pg_bigm"))
            connection.execute(text(
                "CREATE INDEX IF NOT EXISTS segment_bigm ON segments USING gin (search_text gin_bigm_ops)"
            ))


def add_audit_outcome(connection) -> None:
    # Fresh databases already have the column because the initial migration uses the current models.
    if "outcome" not in {column["name"] for column in inspect(connection).get_columns("audit_logs")}:
        connection.execute(text("ALTER TABLE audit_logs ADD COLUMN outcome VARCHAR(7)"))


def migrate(engine: Engine) -> None:
    migrations = (initial_schema, add_audit_outcome)
    with engine.begin() as connection:
        if connection.dialect.name == "postgresql":
            connection.execute(text("SELECT pg_advisory_xact_lock(546329781)"))
        else:
            connection.exec_driver_sql("BEGIN IMMEDIATE")
        _schema.create_all(connection)
        version = max(connection.scalars(select(_versions.c.version)), default=0)
        if version > len(migrations):
            raise RuntimeError("Database schema is newer than this release")
        for number, migration in enumerate(migrations[version:], start=version + 1):
            migration(connection)
            connection.execute(_versions.insert().values(version=number))


@contextmanager
def session_scope(factory: sessionmaker, *, write: bool = False) -> Iterator[Session]:
    with factory() as db, db.begin():
        if write and db.bind.dialect.name == "sqlite":
            db.connection().exec_driver_sql("BEGIN IMMEDIATE")
        yield db


def database(request: Request) -> Iterator[Session]:
    write = request.method in {"POST", "PUT", "DELETE", "PATCH"} and request.url.path not in {"/v1/search", "/v1/ask"}
    with session_scope(request.app.state.sessions, write=write) as db:
        yield db


def main() -> None:
    engine = create_database(Settings())
    try:
        migrate(engine)
    finally:
        engine.dispose()
