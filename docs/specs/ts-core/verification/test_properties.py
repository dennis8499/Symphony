from hypothesis import strategies as st


def inputs_delay():
    return st.tuples(st.integers(0, 255), st.booleans())


def expected_delay(attempt, transient):
    return {(1, True): 30, (2, True): 60}.get((attempt, transient), 0)


def inputs_dispatch():
    return st.tuples(*(st.booleans() for _ in range(4)))


def expected_dispatch(enabled, running, ready, candidate):
    if not enabled:
        return [running, False]
    if running and not ready:
        return [True, False]
    if running or not candidate:
        return [False, False]
    return [False, True]
