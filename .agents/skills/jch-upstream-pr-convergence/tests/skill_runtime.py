"""Shared helpers for locating the convergence skill under test."""

import os
from pathlib import Path

WORKFLOW_LAUNCHER = Path("scripts") / "workflow.py"
# A leaked placement/config variable (e.g. pytest launched from a git hook)
# would redirect every repository probe of child processes; drop them all.
_GIT_ENVIRONMENT = {
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_CONFIG",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_SYSTEM",
    "GIT_DIR",
    "GIT_INDEX_FILE",
    "GIT_NAMESPACE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_WORK_TREE",
    "XDG_CONFIG_HOME",
}
_GIT_CONFIG_PREFIXES = ("GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_")


def get_deployed_skill(name):
    """Resolve the skill root whose launcher the tests exercise.

    Prefer the checkout this tests package belongs to so the tests always
    run against the code in the tree being tested; fall back to the
    installed copy under ``~/.claude/skills``.
    """
    checkout = Path(__file__).resolve().parent.parent
    if checkout.name == name and (checkout / WORKFLOW_LAUNCHER).is_file():
        return checkout
    deployed = Path.home() / ".claude" / "skills" / name
    if (deployed / WORKFLOW_LAUNCHER).is_file():
        return deployed
    raise FileNotFoundError(
        f"deployed skill not found: {name} (tried {checkout}, {deployed})"
    )


def skill_environment():
    """Environment for skill subprocesses: inherit it, minus any leaked path.

    PYTHONUTF8 pins every child interpreter to UTF-8 stdio so the Chinese
    launcher diagnostics and the tests' UTF-8 wire decoding agree on
    Windows regardless of the console code page.
    """
    environment = dict(os.environ)
    environment.pop("PYTHONPATH", None)
    environment.pop("PYTHONHOME", None)
    for variable in list(environment):
        if variable in _GIT_ENVIRONMENT or variable.startswith(_GIT_CONFIG_PREFIXES):
            environment.pop(variable, None)
    environment["PYTHONUTF8"] = "1"
    return environment
