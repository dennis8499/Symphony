"""Check phase evidence and exact repository-relative path allowances."""

import argparse
import re
import sys
from datetime import datetime
from pathlib import Path, PureWindowsPath


def relative_path(value):
    parts = value.split("/")
    return (
        not PureWindowsPath(value).anchor
        and "\\" not in value
        and ":" not in value
        and not any(part in {"", ".", ".."} for part in parts)
        and not any(ord(character) < 32 for character in value)
    )


def check_paths(approved, proposed):
    errors = [
        f"expected a repository-relative path: {path!r}"
        for path in approved + proposed
        if not relative_path(path)
    ]
    allowed = set(approved)
    errors += [
        f"unapproved path: {path!r}"
        for path in proposed
        if relative_path(path) and path not in allowed
    ]
    return errors


def event_fields(lines):
    return dict(
        (field, value.strip())
        for line in lines
        if line.startswith("- ")
        for field, separator, value in [line[2:].partition(":")]
        if separator
    )


def completion_errors(repo, heading, lines):
    parts = heading.split(" | ")
    if len(parts) != 3 or not re.fullmatch(r"TASK-\d{2}", parts[1]):
        return ["invalid completion heading"]
    try:
        if datetime.fromisoformat(parts[0]).utcoffset() is None:
            return ["missing completion timezone"]
    except ValueError:
        return ["invalid completion timestamp"]

    fields = event_fields(lines)
    errors = [
        field + " is required"
        for field in ("Candidate", "Command", "Result", "Evidence")
        if not fields.get(field)
    ]
    if fields.get("Candidate") and not re.fullmatch(
        r"(?:[0-9a-f]{7,40}|sha256:[0-9a-f]{64})", fields["Candidate"]
    ):
        errors.append("Candidate must be a Git revision or sha256 fingerprint")
    evidence = fields.get("Evidence")
    if evidence and relative_path(evidence):
        target = (repo / evidence).resolve()
        if not target.is_relative_to(repo) or not target.is_file():
            errors.append("Evidence must resolve to an existing repository file")
    elif evidence:
        errors.append("Evidence must be a relative path")
    return [f"{parts[1]} {error}" for error in errors]


def check_log(repo):
    log = repo / "harness" / "build-log.md"
    try:
        sections = re.split(r"(?m)^## ", log.read_text(encoding="utf-8"))
    except (OSError, UnicodeError):
        return ["could not read harness/build-log.md"]
    errors = []
    for section in sections[1:]:
        heading, _, body = section.partition("\n")
        if heading.endswith(" | Complete"):
            errors.extend(completion_errors(repo, heading, body.splitlines()))
    return errors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, required=True)
    parser.add_argument("--approved-path", action="append", default=[])
    parser.add_argument("--proposed-path", action="append", default=[])
    args = parser.parse_args()
    if bool(args.approved_path) != bool(args.proposed_path):
        parser.error("--approved-path and --proposed-path must be provided together")

    errors = check_paths(args.approved_path, args.proposed_path)
    errors.extend(check_log(args.repo.resolve()))
    for error in errors:
        print(error, file=sys.stderr)
    return int(bool(errors))


if __name__ == "__main__":
    sys.exit(main())
