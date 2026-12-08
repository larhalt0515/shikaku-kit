#!/usr/bin/env python3
"""Validate one study-kit question pack using only the Python standard library."""
import argparse
import json
import re
import sys
from datetime import datetime
from pathlib import Path


def root_member_positions(text, target):
    depth = 0
    index = 0
    found = None
    while index < len(text):
        char = text[index]
        if char == '"':
            string_start = index
            index += 1
            escaped = False
            while index < len(text):
                if escaped:
                    escaped = False
                elif text[index] == "\\":
                    escaped = True
                elif text[index] == '"':
                    break
                index += 1
            string_end = index + 1
            if depth == 1:
                key = json.loads(text[string_start:string_end])
                if key == target:
                    value_start = string_end
                    while value_start < len(text) and text[value_start].isspace():
                        value_start += 1
                    if value_start < len(text) and text[value_start] == ":":
                        value_start += 1
                        while value_start < len(text) and text[value_start].isspace():
                            value_start += 1
                        found = (string_start, value_start)
            index = string_end
            continue
        if char in "{[":
            depth += 1
        elif char in "}]":
            depth -= 1
        index += 1
    return found


def line_for_key(text, key, fallback=1):
    positions = root_member_positions(text, key)
    position = positions[0] if positions else None
    return text.count("\n", 0, position) + 1 if position is not None else fallback


def question_item_lines(text):
    positions = root_member_positions(text, "questions")
    if not positions or text[positions[1]:positions[1] + 1] != "[":
        return []
    start = positions[1] + 1
    depth = 0
    item_start = None
    in_string = False
    escaped = False
    lines = []
    for index in range(start, len(text)):
        char = text[index]
        if in_string:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
            continue
        if char == '"':
            in_string = True
            if item_start is None:
                item_start = index
            continue
        if depth == 0 and char in ",]":
            if item_start is not None:
                lines.append(text.count("\n", 0, item_start) + 1)
                item_start = None
            if char == "]":
                break
            continue
        if item_start is None and not char.isspace():
            item_start = index
        if char in "[{":
            depth += 1
        elif char in "}]":
            depth -= 1
    return lines


def fail(errors, line, identifier, message):
    location = f"line {line}"
    if identifier:
        location += f", id={identifier}"
    errors.append(f"{location}: {message}")


def validate(data, text):
    errors = []
    if not isinstance(data, dict):
        return ["line 1: pack root must be an object"]
    required = ("schemaVersion", "packId", "packVersion", "generatedAt", "questions")
    for key in required:
        if key not in data:
            fail(errors, line_for_key(text, "questions"), None, f"missing required field: {key}")
    if data.get("schemaVersion") != 1:
        fail(errors, line_for_key(text, "schemaVersion"), None, "schemaVersion must be 1")
    pack_id = data.get("packId")
    if not isinstance(pack_id, str) or not re.fullmatch(r"[a-z0-9][a-z0-9-]*", pack_id):
        fail(errors, line_for_key(text, "packId"), None, "packId must use lowercase letters, digits, and hyphens")
    version = data.get("packVersion")
    if isinstance(version, bool) or not isinstance(version, int) or version < 1:
        fail(errors, line_for_key(text, "packVersion"), None, "packVersion must be a positive integer")
    generated_at = data.get("generatedAt")
    if not isinstance(generated_at, str):
        fail(errors, line_for_key(text, "generatedAt"), None, "generatedAt must be an ISO 8601 string")
    else:
        try:
            datetime.fromisoformat(generated_at.replace("Z", "+00:00"))
        except ValueError:
            fail(errors, line_for_key(text, "generatedAt"), None, "generatedAt must be an ISO 8601 date/time")
    questions = data.get("questions")
    locations = question_item_lines(text)
    if not isinstance(questions, list) or not questions:
        fail(errors, line_for_key(text, "questions"), None, "questions must be a non-empty array")
        return errors

    seen_ids = set()
    for index, question in enumerate(questions):
        item_line = locations[index] if index < len(locations) else line_for_key(text, "questions")
        identifier = question.get("id") if isinstance(question, dict) else None
        label = identifier if isinstance(identifier, str) and identifier else None
        if not isinstance(question, dict):
            fail(errors, item_line, label, "question must be an object")
            continue
        for key in ("id", "subject", "question", "choices", "correctChoiceId", "explanation"):
            if key not in question:
                fail(errors, item_line, label, f"missing required field: {key}")
        if not isinstance(identifier, str) or not identifier.strip():
            fail(errors, item_line, label, "id must be a non-empty string")
        elif identifier in seen_ids:
            fail(errors, item_line, identifier, "duplicate question id")
        else:
            seen_ids.add(identifier)
        for key in ("subject", "question", "explanation"):
            if not isinstance(question.get(key), str) or not question[key].strip():
                fail(errors, item_line, label, f"{key} must be a non-empty string")
        choices = question.get("choices")
        if not isinstance(choices, list) or len(choices) < 2:
            fail(errors, item_line, label, "choices must contain at least two items")
            continue
        choice_ids = []
        for choice in choices:
            if not isinstance(choice, dict) or not isinstance(choice.get("id"), str) or not choice["id"].strip() or not isinstance(choice.get("text"), str) or not choice["text"].strip():
                fail(errors, item_line, label, "each choice needs a non-empty string id and text")
                continue
            choice_ids.append(choice["id"])
        if len(set(choice_ids)) != len(choice_ids):
            fail(errors, item_line, label, "choice ids must be unique within a question")
        if question.get("correctChoiceId") not in choice_ids:
            fail(errors, item_line, label, "correctChoiceId must match one of the choice ids")
    return errors


def main():
    parser = argparse.ArgumentParser(description="問題パックを検証します")
    parser.add_argument("pack", type=Path, help="検証する問題パックJSON")
    args = parser.parse_args()
    try:
        text = args.pack.read_text(encoding="utf-8")
    except OSError as error:
        print(f"{args.pack}: {error}", file=sys.stderr)
        return 2
    try:
        data = json.loads(text)
    except json.JSONDecodeError as error:
        print(f"{args.pack}: line {error.lineno}, column {error.colno}: {error.msg}", file=sys.stderr)
        return 1
    errors = validate(data, text)
    if errors:
        for error in errors:
            print(f"{args.pack}: {error}", file=sys.stderr)
        print(f"検証失敗: {len(errors)}件のエラー", file=sys.stderr)
        return 1
    print(f"検証成功: {args.pack} ({len(data['questions'])}問, packVersion={data['packVersion']})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
