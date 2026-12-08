from sqlalchemy.orm import Session

from ..auth import Principal
from ..models import AuditLog


def log_action(db: Session, principal: Principal, tool: str, *, target_id: str | None = None,
               result_count: int = 1, denied: bool = False) -> None:
    db.add(AuditLog(owner_id=principal.owner_id, client_id=principal.client_id, tool=tool,
                    target_id=None if denied else target_id, result_count=0 if denied else result_count,
                    outcome="denied" if denied else "allowed"))
