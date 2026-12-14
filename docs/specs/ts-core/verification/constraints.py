from z3 import And, Bool, Bools, BoolVal, If, Int, Not, Or


def delay():
    n, transient = Int("n"), Bool("transient")
    valid = And(n >= 0, n <= 255)
    seconds = If(And(transient, n >= 1, n <= 2), n * 30, 0)
    return {
        "第一次": (And(valid, transient, n == 1), seconds == 30),
        "第二次": (And(valid, transient, n == 2), seconds == 60),
        "手動重試": (And(valid, Or(Not(transient), n == 0, n > 2)), seconds == 0),
        "所有輸出": (valid, Or(seconds == 0, seconds == 30, seconds == 60)),
    }


def dispatch():
    enabled, running, ready, candidate = Bools("enabled running ready candidate")
    stop = And(running, Or(Not(enabled), Not(ready)))
    start = And(Not(running), enabled, candidate)
    return {
        "互斥": (BoolVal(True), Not(And(stop, start))),
        "停止": (And(running, Not(And(enabled, ready))), And(stop, Not(start))),
        "持續執行": (And(enabled, running, ready), Not(Or(stop, start))),
        "派送": (And(enabled, Not(running), candidate), And(start, Not(stop))),
        "等待": (And(Not(running), Not(And(enabled, candidate))), Not(Or(stop, start))),
    }
