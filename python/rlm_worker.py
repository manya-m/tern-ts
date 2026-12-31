"""Worker process for rlm_query: a small Python REPL that holds `context`.

Protocol: one JSON object per line. Host → worker: init, exec, llm_result.
Worker → host: ready, llm (a request to call a model), result.

The model's code runs with a reduced set of builtins and a whitelist of
modules: no files, no network, no subprocesses. This is a guard rail against
mistakes, not a security sandbox; the host also scrubs the environment and
refuses code that uses well-known escape tricks.
"""

from __future__ import annotations

import builtins
import contextlib
import io
import json
import sys
import traceback

ALLOWED_MODULES = {"re", "json", "math", "collections", "itertools", "statistics", "string",
                   "textwrap", "heapq", "bisect", "functools", "datetime", "operator", "difflib"}
SAFE_BUILTINS = ("abs all any ascii bin bool bytes callable chr dict divmod enumerate filter float "
                 "format frozenset hash hex int isinstance issubclass iter len list map max min next "
                 "object oct ord pow print range repr reversed round set slice sorted str sum tuple zip "
                 "ArithmeticError AssertionError AttributeError Exception IndexError KeyError "
                 "LookupError NameError RuntimeError StopIteration TypeError ValueError "
                 "ZeroDivisionError True False None").split()
MAX_STDOUT = 20_000


def _send(obj: dict) -> None:
    sys.__stdout__.write(json.dumps(obj) + "\n")
    sys.__stdout__.flush()


def _recv() -> dict:
    line = sys.stdin.readline()
    if not line:
        raise SystemExit(0)
    return json.loads(line)


def _safe_import(name, globals=None, locals=None, fromlist=(), level=0):
    if name.split(".")[0] not in ALLOWED_MODULES:
        raise ImportError(f"module {name!r} is not available here; allowed: {', '.join(sorted(ALLOWED_MODULES))}")
    return __import__(name, globals, locals, fromlist, level)


def _ask(prompts: list[str]) -> list[str]:
    _send({"type": "llm", "prompts": [str(p) for p in prompts]})
    reply = _recv()
    if reply.get("error"):
        raise RuntimeError(reply["error"])
    return reply["texts"]


def main() -> None:
    safe = {name: getattr(builtins, name) for name in SAFE_BUILTINS if hasattr(builtins, name)}
    safe["__import__"] = _safe_import
    ns: dict = {"__builtins__": safe}

    def llm_query(prompt: str) -> str:
        """Ask a model about a piece of text; returns its answer."""
        return _ask([prompt])[0]

    def llm_query_batch(prompts: list[str]) -> list[str]:
        """Like llm_query, for many prompts at once (they run in parallel)."""
        return _ask(list(prompts))

    def FINAL(answer) -> None:  # noqa: N802 - the name the model is told to use
        ns["__final__"] = str(answer)

    ns.update(llm_query=llm_query, llm_query_batch=llm_query_batch, FINAL=FINAL)
    while True:
        msg = _recv()
        if msg["type"] == "init":
            ns["context"] = msg["context"]
            _send({"type": "ready"})
        elif msg["type"] == "exec":
            buf = io.StringIO()
            error = None
            with contextlib.redirect_stdout(buf):
                try:
                    exec(compile(msg["code"], "<rlm>", "exec"), ns)
                except Exception:
                    error = "".join(traceback.format_exc().splitlines(keepends=True)[-6:])
            out = buf.getvalue()
            if len(out) > MAX_STDOUT:
                out = out[:MAX_STDOUT] + f"\n[... {len(out) - MAX_STDOUT} more characters]"
            _send({"type": "result", "stdout": out, "error": error, "final": ns.pop("__final__", None)})


if __name__ == "__main__":
    main()
