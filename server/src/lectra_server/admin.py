import argparse
from uuid import UUID

from sqlalchemy.orm import sessionmaker

from .auth import BOOTSTRAP_OWNER_ID, ensure_bootstrap_owner, issue_token, lock_owner
from .config import Settings
from .db import create_database, migrate, session_scope
from .models import AccessToken, User, now_ms


def main() -> None:
    parser = argparse.ArgumentParser(description="Manage Lectra credentials from the server host.")
    commands = parser.add_subparsers(dest="command", required=True)
    create = commands.add_parser("create-owner")
    create.add_argument("name")
    issue = commands.add_parser("issue-token")
    issue.add_argument("audience", choices=("mcp", "worker", "admin"))
    issue.add_argument("--owner", type=UUID, default=UUID(BOOTSTRAP_OWNER_ID))
    revoke = commands.add_parser("revoke-token")
    revoke.add_argument("id", type=UUID)
    pair = commands.add_parser("pairing-code")
    pair.add_argument("--owner", type=UUID, default=UUID(BOOTSTRAP_OWNER_ID))
    args = parser.parse_args()
    settings = Settings()
    engine = create_database(settings)
    try:
        migrate(engine)
        with session_scope(sessionmaker(engine), write=True) as db:
            if args.command == "create-owner":
                user = User(name=args.name)
                db.add(user)
                db.flush()
                output = user.id
            elif args.command == "revoke-token":
                token = db.get(AccessToken, str(args.id))
                if not token:
                    parser.error("Unknown token ID")
                lock_owner(db, token.owner_id)
                token.revoked_at = now_ms()
                output = token.id
            else:
                owner_id = str(args.owner)
                if owner_id == BOOTSTRAP_OWNER_ID:
                    ensure_bootstrap_owner(db)
                elif db.get(User, owner_id) is None:
                    parser.error("Unknown owner ID")
                if args.command == "issue-token":
                    token, secret = issue_token(db, owner_id, args.audience)
                    output = f"{token.id}\n{secret}"
                else:
                    from .api.devices import mint_code
                    output = mint_code(db, owner_id, settings)["code"]
    finally:
        engine.dispose()
    print(output)
