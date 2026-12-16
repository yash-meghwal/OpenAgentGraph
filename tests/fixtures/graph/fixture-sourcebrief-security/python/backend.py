"""Synthetic Python IPC backend for cross-language security review fixtures."""

from __future__ import annotations


def handle_capability_request(action: str, target: str) -> bool:
    """Return True when the synthetic policy allows the action."""
    if action == "read" and target.endswith(".json"):
        return True
    return False


def main() -> None:
    allowed = handle_capability_request("read", "user-config.json")
    print("allowed" if allowed else "denied")


if __name__ == "__main__":
    main()
