def delay(attempt: int, transient: bool) -> int:
    """
    pre: 0 <= attempt <= 255
    post: __return__ == (30 if transient and attempt == 1 else 60 if transient and attempt == 2 else 0)
    """
    return attempt * 30 if transient and 1 <= attempt <= 2 else 0


def old_delay(attempt: int, transient: bool) -> int:
    """
    pre: 0 <= attempt <= 255
    post: __return__ == (attempt * 30 if transient and 1 <= attempt <= 2 else 0)
    """
    if transient and attempt == 1:
        return 30
    if transient and attempt == 2:
        return 60
    return 0


def dispatch(enabled: bool, running: bool, ready: bool, candidate: bool) -> list[bool]:
    """
    post: __return__[0] == (running and not (enabled and ready))
    post: __return__[1] == (enabled and not running and candidate)
    """
    if running:
        return [not enabled or not ready, False]
    return [False, enabled and candidate]


def old_dispatch(enabled: bool, running: bool, ready: bool, candidate: bool) -> list[bool]:
    """
    post: __return__[0] == (running and (not enabled or not ready))
    post: __return__[1] == (not running and enabled and candidate)
    """
    eligible = running and ready
    return [running and not (enabled and eligible), not running and enabled and candidate]
