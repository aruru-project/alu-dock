#!/usr/bin/env python3
"""Run a command in a real PTY, resize it, toggle tools, then detach."""

import base64
import datetime
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time


def set_size(fd: int, rows: int, columns: int) -> None:
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))


def hub_item_y(rows: int, columns: int, item_index: int, item_count: int) -> int:
    list_rows = min(max(item_count, 1), 12) + (1 if item_count > 12 else 0)
    if columns < 64:
        content_rows = 1 + 2 + list_rows + 1
        list_start = 1 + 2
    else:
        content_rows = max(10, 2 + list_rows + 1)
        list_start = 2
    top_padding = max(0, (rows - content_rows) // 2)
    return top_padding + list_start + item_index + 1


def read_available(fd: int, output: bytearray, timeout: float) -> int:
    ready, _, _ = select.select([fd], [], [], timeout)
    if not ready:
        return 0
    try:
        chunk = os.read(fd, 65536)
    except OSError as error:
        if error.errno == errno.EIO:
            return -1
        raise
    if not chunk:
        return -1
    output.extend(chunk)
    return len(chunk)


def output_ready(output: bytearray, position: int, marker: bytes) -> bool:
    found = output.find(marker, position)
    if found < 0:
        return False
    # PR #1 CI: a picker heading can precede its frame's old ready text.
    # Finish that frame before sending another key, so its tail cannot be
    # mistaken for the result of a later reload. Plain prompts have no frame.
    begin = output.rfind(b"\x1b[?2026h", 0, found)
    end = output.rfind(b"\x1b[?2026l", 0, found)
    return begin <= end or output.find(b"\x1b[?2026l", found + len(marker)) >= 0


def write_input(fd: int, output: bytearray, data: bytes, settle: float = 0.04) -> None:
    os.write(fd, data)
    deadline = time.monotonic() + settle
    while time.monotonic() < deadline:
        if read_available(fd, output, 0.01) < 0:
            break


def main() -> int:
    if len(sys.argv) < 2:
        raise SystemExit("usage: pty-tui-driver.py COMMAND [ARG ...]")

    pid, fd = pty.fork()
    if pid == 0:
        environment = dict(os.environ)
        environment.setdefault("TERM", "xterm-256color")
        environment["NO_COLOR"] = "1"
        os.execvpe(sys.argv[1], sys.argv[1:], environment)

    output = bytearray()
    resized_bytes = 0
    stable_render_batches = 0
    stable_output_bytes = 0
    stable_draft_rewrites = 0
    localized_activity_batches = 0
    startup_mouse_enable_count = 0
    navigation_scrollback_clear_count = 0
    navigation_render_batches = 0
    draft_visible = False
    signal_restore_ms = -1.0
    timed_out = False
    status = 1
    try:
        action = os.environ.get("ALU_DOCK_PTY_ACTION", "detach")
        hub_actions = ("hub-exit", "hub-click-leave", "hub-narrow", "hub-signal", "hub-signal-inventory", "hub-new", "hub-continue", "hub-mouse-continue", "hub-history", "hub-history-forget", "hub-adopt", "hub-machine-connections", "hub-create-subhost-join", "hub-new-subhost", "hub-saved-subhost", "hub-expired-subhost-main", "hub-remote-settings", "hub-attachment-settings", "hub-pi-settings", "hub-pairing-open", "hub-devices-auto-update", "hub-pairing", "hub-revoke")
        startup_marker = b"Alu Dock Hub" if action in hub_actions else b"cache "
        set_size(fd, 24, 80)
        deadline = time.monotonic() + 12
        system_confirmed = False
        # #342: a Hub title can arrive before the tail of its first frame. Wait
        # for both, or that tail can be mistaken for the subsequent resize frame
        # and a mouse click is sent against the old 80x24 hit regions.
        def startup_ready():
            return startup_marker in output and (action not in hub_actions or b"\x1b[?2026l" in output)

        while not startup_ready() and time.monotonic() < deadline:
            if read_available(fd, output, 0.1) < 0:
                break
            if action not in hub_actions and not system_confirmed and b"Choose a system" in output and b"pi-default.json" in output:
                os.write(fd, b"\r")  # Direct new/miss requires an explicit system confirmation.
                system_confirmed = True
        if not startup_ready():
            raise TimeoutError("initial screen did not finish")
        else:
            before_resize = len(output)
            completed_renders = bytes(output).count(b"\x1b[?2026l")
            if action in hub_actions:
                set_size(fd, 18 if action == "hub-narrow" else 40, 43 if action == "hub-narrow" else 120)
            elif action in ("extension-dialogs", "extension-replacement", "extension-pending-attach", "extension-response-retry", "extension-reconnect", "extension-refresh", "extension-ended-meanwhile", "context-changes"):
                set_size(fd, 40, 120)
            elif action == "flow-frame-stability":
                set_size(fd, 58, 252)
            else:
                set_size(fd, 18, 43)
            os.kill(pid, signal.SIGWINCH)
            resize_deadline = time.monotonic() + 2
            while bytes(output).count(b"\x1b[?2026l") <= completed_renders and time.monotonic() < resize_deadline:
                if read_available(fd, output, 0.05) < 0:
                    break
            if bytes(output).count(b"\x1b[?2026l") <= completed_renders:
                raise TimeoutError("resized screen did not finish; no input was sent")
            resized_bytes = len(output) - before_resize
            ready_file = os.environ.get("ALU_DOCK_PTY_READY_FILE")
            if ready_file:
                with open(ready_file, "w", encoding="utf-8") as marker:
                    marker.write("ready\n")
            if action in ("hub-exit", "hub-narrow"):
                if action == "hub-narrow":
                    time.sleep(0.12)
                    while read_available(fd, output, 0.01) > 0:
                        pass
                os.write(fd, b"\x03" if action == "hub-narrow" else b"\x1b")  # Keyboard leave without mutation.
            elif action == "hub-click-leave":
                y = hub_item_y(40, 120, 8, 9)
                os.write(fd, f"\x1b[<0;30;{y}M".encode("ascii"))
            elif action == "hub-signal":
                os.kill(pid, signal.SIGTERM)
            elif action == "hub-signal-inventory":
                for _ in range(3):
                    write_input(fd, output, b"\x1b[B")  # Pi Sessions is fourth.
                os.write(fd, b"\r")
                loading_deadline = time.monotonic() + 5
                while b"Loading Pi Sessions" not in output and time.monotonic() < loading_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                signal_sent = time.monotonic()
                os.kill(pid, signal.SIGTERM)
                restore_deadline = signal_sent + 1
                while b"\x1b[?1049l" not in output and time.monotonic() < restore_deadline:
                    if read_available(fd, output, 0.01) < 0:
                        break
                if b"\x1b[?1049l" in output:
                    signal_restore_ms = (time.monotonic() - signal_sent) * 1000
            elif action == "hub-new":
                os.write(fd, b"\r")  # Hub defaults to New.
                browser_deadline = time.monotonic() + 5
                while (b"Choose a working directory" not in output or b"Use this directory" not in output) and time.monotonic() < browser_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                write_input(fd, output, b"selected-workspace")  # Filter the complete folder list.
                os.write(fd, b"\r")  # Enter the matching child folder.
                time.sleep(0.2)
                while read_available(fd, output, 0.01) > 0:
                    pass
                os.write(fd, b"\r")  # Confirm Use this directory.
                system_deadline = time.monotonic() + 5
                while b"pi-default.json" not in output and time.monotonic() < system_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\r")  # Explicitly choose system, even without a project default.
                work_deadline = time.monotonic() + 8
                while b"cache " not in output and time.monotonic() < work_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
            elif action in ("hub-continue", "hub-mouse-continue"):
                if action == "hub-continue":
                    write_input(fd, output, b"\x1b[B")  # Continue is second in the stable root menu.
                else:
                    write_input(fd, output, b"\x1b[<65;30;20M")  # One wheel step selects Continue.
                os.write(fd, b"\r")
                continue_deadline = time.monotonic() + 5
                while b"Current Dock work" not in output and time.monotonic() < continue_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                if action == "hub-continue":
                    os.write(fd, b"\r")
                else:
                    y = hub_item_y(40, 120, 0, 2)
                    os.write(fd, f"\x1b[<0;30;{y}M".encode("ascii"))
                action_deadline = time.monotonic() + 5
                while b"Open Work" not in output and time.monotonic() < action_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                if action == "hub-continue":
                    os.write(fd, b"\r")
                else:
                    y = hub_item_y(40, 120, 0, 3)
                    os.write(fd, f"\x1b[<0;30;{y}M".encode("ascii"))
                work_deadline = time.monotonic() + 8
                while b"cache " not in output and time.monotonic() < work_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
            elif action in ("hub-history", "hub-history-forget"):
                write_input(fd, output, b"\x1b[B")
                write_input(fd, output, b"\x1b[B")  # History is third.
                os.write(fd, b"\r")
                history_deadline = time.monotonic() + 5
                while b"Past work" not in output and time.monotonic() < history_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\r")  # Select the newest stopped record.
                action_deadline = time.monotonic() + 5
                while b"Remove from History" not in output and time.monotonic() < action_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                if action == "hub-history":
                    os.write(fd, b"\r")
                    work_deadline = time.monotonic() + 8
                    while b"cache " not in output and time.monotonic() < work_deadline:
                        if read_available(fd, output, 0.05) < 0:
                            break
                else:
                    write_input(fd, output, b"\x1b[B")  # Forget is below Continue.
                    os.write(fd, b"\r")
                    forget_deadline = time.monotonic() + 5
                    while (b"Removed " not in output or b" from History" not in output) and time.monotonic() < forget_deadline:
                        if read_available(fd, output, 0.05) < 0:
                            break
                    empty_deadline = time.monotonic() + 5
                    while b"No past work" not in output and time.monotonic() < empty_deadline:
                        if read_available(fd, output, 0.05) < 0:
                            break
                    os.write(fd, b"\x1b")
            elif action == "hub-adopt":
                for _ in range(3):
                    write_input(fd, output, b"\x1b[B")  # Pi Sessions is fourth.
                os.write(fd, b"\r")
                inventory_deadline = time.monotonic() + 5
                while b"Some saved Pi sessions could not be checked" not in output and time.monotonic() < inventory_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\r")  # Select the only persisted session.
                adopt_deadline = time.monotonic() + 5
                while b"Open as new work" not in output and time.monotonic() < adopt_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\r")
                work_deadline = time.monotonic() + 8
                while b"cache " not in output and time.monotonic() < work_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
            elif action == "hub-attachment-settings":
                directory = os.environ["ALU_DOCK_PTY_ATTACHMENT_DIR"].encode("utf-8")
                for _ in range(5):
                    write_input(fd, output, b"\x1b[B")  # Settings is sixth.
                settings_start = len(output)
                os.write(fd, b"\r")
                settings_deadline = time.monotonic() + 5
                while b"Choose where Dock keeps attachments" not in output[settings_start:] and time.monotonic() < settings_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                prompt_start = len(output)
                os.write(fd, b"\r")  # Attachment directory is the only setting.
                prompt_deadline = time.monotonic() + 5
                while b"Current directory:" not in output[prompt_start:] and time.monotonic() < prompt_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, directory + b"\r")
                saved_deadline = time.monotonic() + 5
                while b"keep new attachments" not in output[prompt_start:] and time.monotonic() < saved_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x1b")
                time.sleep(0.2)
                os.write(fd, b"\x1b")
            elif action == "hub-pi-settings":
                for _ in range(5):
                    write_input(fd, output, b"\x1b[B")  # Settings is sixth.
                settings_start = len(output)
                os.write(fd, b"\r")
                settings_deadline = time.monotonic() + 5
                while b"Models and provider access on this computer" not in output[settings_start:] and time.monotonic() < settings_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                write_input(fd, output, b"\x1b[B")  # Pi is second.
                pi_start = len(output)
                os.write(fd, b"\r")
                pi_deadline = time.monotonic() + 10
                while (b"Pi configuration" not in output[pi_start:] or b"Provider access" not in output[pi_start:] or b"Install a Pi package" not in output[pi_start:]) and time.monotonic() < pi_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x1b")
                time.sleep(0.2)
                os.write(fd, b"\x1b")
                time.sleep(0.2)
                os.write(fd, b"\x1b")
            elif action == "hub-create-subhost-join":
                address = os.environ["ALU_DOCK_PTY_MAIN_ADDRESS"].encode("utf-8")
                join_file = os.environ["ALU_DOCK_PTY_JOIN_FILE"].encode("utf-8")
                for _ in range(4):
                    write_input(fd, output, b"\x1b[B")  # Machines is fifth.
                os.write(fd, b"\r")
                machines_deadline = time.monotonic() + 5
                while b"Connect a SubHost" not in output and time.monotonic() < machines_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                flow_start = len(output)
                os.write(fd, b"\r")  # Connect a SubHost is first.
                address_deadline = time.monotonic() + 5
                while b"Main address" not in output[flow_start:] and time.monotonic() < address_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, address + b"\r")
                path_deadline = time.monotonic() + 5
                while b"Save SubHost join file" not in output[flow_start:] and time.monotonic() < path_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, (b"\x7f" * 512) + join_file + b"\r")
                saved_deadline = time.monotonic() + 10
                while b"Join file saved at" not in output[flow_start:] and time.monotonic() < saved_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x1b")
                time.sleep(0.2)
                os.write(fd, b"\x1b")
            elif action == "hub-new-subhost":
                join_file = os.environ["ALU_DOCK_PTY_JOIN_FILE"].encode("utf-8")
                for _ in range(5):
                    write_input(fd, output, b"\x1b[B")  # Settings is sixth.
                os.write(fd, b"\r")
                settings_deadline = time.monotonic() + 5
                while b"Set up this computer as a SubHost" not in output and time.monotonic() < settings_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                write_input(fd, output, b"\x1b[B")
                write_input(fd, output, b"\x1b[B")  # Dock role is third, after Pi.
                flow_start = len(output)
                os.write(fd, b"\r")
                join_deadline = time.monotonic() + 5
                while b"SubHost join file" not in output[flow_start:] and time.monotonic() < join_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, (b"\x7f" * 512) + join_file + b"\r")
                confirm_deadline = time.monotonic() + 5
                while b"Use as SubHost" not in output[flow_start:] and time.monotonic() < confirm_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\r")
                saved_deadline = time.monotonic() + 5
                while b"join file is already imported" not in output[flow_start:] and time.monotonic() < saved_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x1b")
                time.sleep(0.2)
                os.write(fd, b"\x1b")
            elif action == "hub-expired-subhost-main":
                for _ in range(5):
                    write_input(fd, output, b"\x1b[B")  # Settings is sixth.
                os.write(fd, b"\r")
                settings_deadline = time.monotonic() + 5
                while b"SubHost next start" not in output and time.monotonic() < settings_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                write_input(fd, output, b"\x1b[B")
                write_input(fd, output, b"\x1b[B")  # Dock role is third, after Pi.
                flow_start = len(output)
                os.write(fd, b"\r")
                renewal_deadline = time.monotonic() + 5
                while b"needs a fresh join file" not in output[flow_start:] and time.monotonic() < renewal_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                write_input(fd, output, b"\x1b[B")
                write_input(fd, output, b"\x1b[B")  # Use as Main Instead is third.
                os.write(fd, b"\r")
                saved_deadline = time.monotonic() + 5
                while b"keep using Main" not in output[flow_start:] and time.monotonic() < saved_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x1b")
                time.sleep(0.2)
                os.write(fd, b"\x1b")
            elif action == "hub-saved-subhost":
                for _ in range(5):
                    write_input(fd, output, b"\x1b[B")  # Settings is sixth.
                os.write(fd, b"\r")
                settings_deadline = time.monotonic() + 5
                while b"Use saved SubHost connection" not in output and time.monotonic() < settings_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                write_input(fd, output, b"\x1b[B")
                write_input(fd, output, b"\x1b[B")  # Dock role is third, after Pi.
                flow_start = len(output)
                os.write(fd, b"\r")
                confirm_deadline = time.monotonic() + 5
                while b"Use Saved Connection" not in output[flow_start:] and time.monotonic() < confirm_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\r")
                saved_deadline = time.monotonic() + 5
                while b"no join file is needed" not in output[flow_start:] and time.monotonic() < saved_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x1b")
                time.sleep(0.2)
                os.write(fd, b"\x1b")
            elif action == "hub-machine-connections":
                port = os.environ["ALU_DOCK_PTY_PORT"].encode("ascii")
                for _ in range(4):
                    write_input(fd, output, b"\x1b[B")  # Machines is fifth.
                machines_start = len(output)
                os.write(fd, b"\r")
                machines_deadline = time.monotonic() + 5
                while b"SubHost Connections" not in output[machines_start:] and time.monotonic() < machines_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                write_input(fd, output, b"\x1b[B")
                write_input(fd, output, b"\x1b[B")  # Port is third before a SubHost has joined.
                prompt_start = len(output)
                os.write(fd, b"\r")
                prompt_deadline = time.monotonic() + 5
                while b"SubHost port" not in output[prompt_start:] and time.monotonic() < prompt_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, (b"\x7f" * 8) + port + b"\r")
                saved_marker = b"Port \xc2\xb7 " + port
                saved_deadline = time.monotonic() + 5
                while saved_marker not in output[prompt_start:] and time.monotonic() < saved_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                write_input(fd, output, b"\x1b[B")  # SubHost Connections is second.
                os.write(fd, b"\r")
                enabled_deadline = time.monotonic() + 10
                while b"SubHost connections are on at port" not in output[machines_start:] and time.monotonic() < enabled_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x1b")
                time.sleep(0.3)
                while read_available(fd, output, 0.01) > 0:
                    pass
                os.write(fd, b"\x1b")
            elif action == "hub-remote-settings":
                port = os.environ.get("ALU_DOCK_PTY_PORT", "9999").encode("ascii")
                for _ in range(6):
                    write_input(fd, output, b"\x1b[B")  # Devices is seventh.
                devices_start = len(output)
                os.write(fd, b"\r")
                devices_deadline = time.monotonic() + 5
                while b"Remote access is off" not in output[devices_start:] and time.monotonic() < devices_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                write_input(fd, output, b"\x1b[B")
                write_input(fd, output, b"\x1b[B")  # Port is third while remote access is off.
                prompt_start = len(output)
                os.write(fd, b"\r")
                prompt_deadline = time.monotonic() + 5
                while b"Remote access port" not in output[prompt_start:] and time.monotonic() < prompt_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, port + b"\r")
                saved_marker = b"Port \xc2\xb7 " + port
                saved_deadline = time.monotonic() + 5
                while saved_marker not in output[prompt_start:] and time.monotonic() < saved_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                write_input(fd, output, b"\x1b[B")  # Remote Access is second on the fresh Devices view.
                os.write(fd, b"\r")
                enabled_deadline = time.monotonic() + 5
                while b"Remote Access \xc2\xb7 On" not in output[devices_start:] and time.monotonic() < enabled_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x1b")
                time.sleep(0.3)
                while read_available(fd, output, 0.01) > 0:
                    pass
                os.write(fd, b"\x1b")
            elif action == "hub-pairing-open":
                for _ in range(6):
                    write_input(fd, output, b"\x1b[B")  # Devices is seventh.
                devices_start = len(output)
                os.write(fd, b"\r")
                devices_deadline = time.monotonic() + 5
                while b"Connect a New Device" not in output[devices_start:] and time.monotonic() < devices_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\r")
                confirm_deadline = time.monotonic() + 5
                while b"Connect a New Device?" not in output[devices_start:] and time.monotonic() < confirm_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\r")  # Start Waiting confirms the five-minute window.
                opened_deadline = time.monotonic() + 5
                while b"Waiting for your device" not in output[devices_start:] and time.monotonic() < opened_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x1b")
                time.sleep(0.3)
                while read_available(fd, output, 0.01) > 0:
                    pass
                os.write(fd, b"\x1b")
            elif action == "hub-devices-auto-update":
                pending_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
                for _ in range(6):
                    write_input(fd, output, b"\x1b[B")  # Devices is seventh.
                devices_start = len(output)
                os.write(fd, b"\r")
                devices_deadline = time.monotonic() + 5
                while b"Waiting for your device" not in output[devices_start:] and time.monotonic() < devices_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                remote_root = os.path.join(os.environ["XDG_STATE_HOME"], "alu-dock", "remote-access")
                with open(os.path.join(remote_root, "pairing-window.json"), "r", encoding="utf-8") as window_file:
                    window = json.load(window_file)
                pending_root = os.path.join(remote_root, "pending")
                os.makedirs(pending_root, mode=0o700, exist_ok=True)
                requested_at = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
                pending = {
                    "schemaVersion": 1,
                    "id": pending_id,
                    "windowId": window["id"],
                    "deviceName": "Bedroom phone",
                    "fingerprint": "ab" * 32,
                    "requestedAt": requested_at,
                    "expiresAt": window["expiresAt"],
                }
                pending_path = os.path.join(pending_root, pending_id + ".json")
                temporary_path = pending_path + ".tmp"
                descriptor = os.open(temporary_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                with os.fdopen(descriptor, "w", encoding="utf-8") as pending_file:
                    json.dump(pending, pending_file)
                os.replace(temporary_path, pending_path)
                appeared_deadline = time.monotonic() + 5
                while b"Bedroom phone" not in output[devices_start:] and time.monotonic() < appeared_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x1b")
                time.sleep(0.3)
                while read_available(fd, output, 0.01) > 0:
                    pass
                os.write(fd, b"\x1b")
            elif action == "hub-pairing":
                pin = os.environ.get("ALU_DOCK_PTY_PIN", "0000").encode("ascii")
                for _ in range(6):
                    write_input(fd, output, b"\x1b[B")  # Devices is seventh.
                devices_start = len(output)
                os.write(fd, b"\r")
                waiting_deadline = time.monotonic() + 5
                while b"Ready to connect" not in output[devices_start:] and time.monotonic() < waiting_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\r")  # A newly waiting device is selected automatically.
                pin_deadline = time.monotonic() + 5
                while b"Type the 4-digit PIN" not in output[devices_start:] and time.monotonic() < pin_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, pin + b"\r")  # Enter submits the final approval.
                approved_deadline = time.monotonic() + 5
                while b"Just a moment" not in output[devices_start:] and time.monotonic() < approved_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x1b")
                time.sleep(0.3)
                while read_available(fd, output, 0.01) > 0:
                    pass
                os.write(fd, b"\x1b")
            elif action == "hub-revoke":
                for _ in range(6):
                    write_input(fd, output, b"\x1b[B")  # Devices is seventh.
                revoke_start = len(output)
                os.write(fd, b"\r")
                devices_deadline = time.monotonic() + 5
                while b"is all set" not in output[revoke_start:] and b"Can connect remotely" not in output[revoke_start:] and time.monotonic() < devices_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                if b"is all set" in output[revoke_start:]:
                    os.write(fd, b"\r")  # Acknowledge the completed connection with Done.
                trusted_deadline = time.monotonic() + 5
                while b"Can connect remotely" not in output[revoke_start:] and time.monotonic() < trusted_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                write_input(fd, output, b"\x1b[B")  # Connect is first; paired device is second.
                os.write(fd, b"\r")
                confirm_deadline = time.monotonic() + 5
                while b"Remove Living room tablet?" not in output[revoke_start:] and time.monotonic() < confirm_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\r")
                removed_deadline = time.monotonic() + 5
                while b"has been removed" not in output[revoke_start:] and time.monotonic() < removed_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x1b")
                time.sleep(0.3)
                while read_available(fd, output, 0.01) > 0:
                    pass
                os.write(fd, b"\x1b")
            elif action == "work-responsive":
                time.sleep(0.08)
                while read_available(fd, output, 0.01) > 0:
                    pass
                set_size(fd, 18, 120)
                os.kill(pid, signal.SIGWINCH)
                wide_deadline = time.monotonic() + 2
                while time.monotonic() < wide_deadline:
                    if read_available(fd, output, 0.05) > 0 and b"fixture/default" in output:
                        break
            elif action == "abort":
                os.write(fd, b"\x03")  # Ctrl+C with empty editor: abort current run.
                abort_deadline = time.monotonic() + 4
                while b"Run aborted" not in output and time.monotonic() < abort_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
            elif action == "editor":
                os.write(fd, b"\x1b[200~first line\nsecond line\x1b[201~\r")
                first_deadline = time.monotonic() + 3
                while b"first line" not in output and time.monotonic() < first_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                time.sleep(0.1)
                os.write(fd, b"\x1b[A\r")  # History up, then resubmit.
                time.sleep(0.2)
                read_available(fd, output, 0.05)
            elif action == "transport-close":
                close_deadline = time.monotonic() + 6
                while b"connection could not be restored" not in output and time.monotonic() < close_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
            elif action == "stream-recover":
                recovery_deadline = time.monotonic() + 8
                while b"Live updates resumed" not in output and time.monotonic() < recovery_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"/status\r")
                status_deadline = time.monotonic() + 5
                while b"Status: running" not in output and time.monotonic() < status_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
            elif action == "external-stop":
                stop_deadline = time.monotonic() + 8
                while b"stopped" not in output and time.monotonic() < stop_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
            elif action == "extension-dialogs":
                dialog_steps = [
                    (b"Pick fixture", b"beta\r"),
                    (b"Confirm fixture", b"\x1b[A\r"),
                    (b"Input fixture", b"typed value\r"),
                    (b"Edit fixture", b"\r"),
                ]
                for marker, response in dialog_steps:
                    dialog_deadline = time.monotonic() + 5
                    while marker not in output and time.monotonic() < dialog_deadline:
                        if read_available(fd, output, 0.05) < 0:
                            break
                    # Read the conversation without losing the select/confirm choice or input draft.
                    if response[:-1]:
                        write_input(fd, output, response[:-1])
                    before_hide = len(output)
                    write_input(fd, output, b"\x1bOQ")  # F2
                    until = time.monotonic() + 2
                    while b"F2 resume answer" not in output[before_hide:] and time.monotonic() < until:
                        read_available(fd, output, 0.05)
                    if b"F2 resume answer" not in output[before_hide:]:
                        raise RuntimeError("F2 did not reveal the conversation and the way back to the question")
                    write_input(fd, output, b"\x1bOQ")
                    write_input(fd, output, b"\r")
                os.write(fd, b"\x03")  # Clear the injected main-editor draft before detach.
                time.sleep(0.05)
                read_available(fd, output, 0.02)
            elif action == "extension-replacement":
                dialog_deadline = time.monotonic() + 5
                while b"Post replacement confirm" not in output and time.monotonic() < dialog_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x1b[A\r")  # Confirm defaults to No; move to explicit Yes.
                directive_deadline = time.monotonic() + 5
                while (b"Post replacement extension title" not in output or b"post replacement injected draft" not in output) and time.monotonic() < directive_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x03")  # Clear the injected main-editor draft before detach.
                time.sleep(0.05)
                read_available(fd, output, 0.02)
            elif action == "extension-pending-attach":
                dialog_deadline = time.monotonic() + 5
                while b"Fresh attach confirm" not in output and time.monotonic() < dialog_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x1b[A\r")
                time.sleep(0.1)
                read_available(fd, output, 0.05)
            elif action in ("extension-reconnect", "extension-refresh"):
                # The test drops live updates once the first question is on screen and changes
                # the Work before this window reconnects.
                first_deadline = time.monotonic() + 5
                while b"First question" not in output and time.monotonic() < first_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                with open(ready_file + ".first", "w", encoding="utf-8") as marker:
                    marker.write("first\n")
                resumed_start = len(output)
                if action == "extension-reconnect":
                    second_deadline = time.monotonic() + 8
                    while b"Second question" not in output[resumed_start:] and time.monotonic() < second_deadline:
                        if read_available(fd, output, 0.05) < 0:
                            break
                    os.write(fd, b"\x1b[A\r")  # Confirm defaults to No; move to explicit Yes.
                else:
                    refresh_deadline = time.monotonic() + 8
                    while b"refreshed conversation" not in output[resumed_start:] and time.monotonic() < refresh_deadline:
                        if read_available(fd, output, 0.05) < 0:
                            break
                    os.write(fd, b"typed after refresh\r")
                time.sleep(0.3)
                read_available(fd, output, 0.1)
            elif action == "extension-ended-meanwhile":
                # The test drops live updates once the first question is on screen; both it and
                # the next one are answered elsewhere before this window reconnects.
                first_deadline = time.monotonic() + 5
                while b"First question" not in output and time.monotonic() < first_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                with open(ready_file + ".first", "w", encoding="utf-8") as marker:
                    marker.write("first\n")
                resumed_start = len(output)
                resumed_deadline = time.monotonic() + 8
                while b"Live updates resumed" not in output[resumed_start:] and time.monotonic() < resumed_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                settle_deadline = time.monotonic() + 0.5
                while time.monotonic() < settle_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
            elif action == "extension-response-retry":
                dialog_deadline = time.monotonic() + 5
                while b"Retry response confirm" not in output and time.monotonic() < dialog_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x1b[A\r")
                retry_deadline = time.monotonic() + 5
                while b"question is still waiting" not in output and time.monotonic() < retry_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x1b[A\r")
                time.sleep(0.1)
                read_available(fd, output, 0.05)
            elif action in ("model-search", "model-disconnect", "model-replaced"):
                os.write(fd, b"/model\r")
                picker_deadline = time.monotonic() + 4
                while b"Search:" not in output and time.monotonic() < picker_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                if action in ("model-disconnect", "model-replaced") and ready_file:
                    with open(ready_file + ".picker", "w", encoding="utf-8") as marker:
                        marker.write("picker\n")
                    updated = b"Fresh conversation" if action == "model-replaced" else b"Live updates resumed"
                    disconnect_deadline = time.monotonic() + 8
                    while updated not in output and time.monotonic() < disconnect_deadline:
                        if read_available(fd, output, 0.05) < 0:
                            break
                os.write(fd, b"local\r")
                selected_deadline = time.monotonic() + 4
                selected_marker = b"session changed" if action == "model-replaced" else b"Model changed to fixture/local"
                while selected_marker not in output and time.monotonic() < selected_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
            elif action == "history-flow":
                pass  # Eager history already flowed into native terminal scrollback.
            elif action == "work-message-refresh":
                # Force a fresh redraw after reconnect so the test checks the visible
                # transcript rather than matching text left in terminal scrollback.
                def wait_report_frame(start, marker):
                    until = time.monotonic() + 6
                    while not output_ready(output, start, marker):
                        if time.monotonic() >= until or read_available(fd, output, 0.05) < 0:
                            raise TimeoutError("Work did not show " + marker.decode())
                wait_report_frame(0, b"Live updates resumed")
                start = len(output)
                set_size(fd, 24, 46)
                os.kill(pid, signal.SIGWINCH)
                wait_report_frame(start, b"Review findings")
                for key, marker in [(b"/work-messages\r", b"newest first"), (b"\r", b"Original text"),
                                    (b"\x1b[F", b"Final conclusion"), (b"\x1b", b"newest first"),
                                    (b"dock_wait\r", b"Original text"), (b"\x1b[F", b"Wait conclusion"),
                                    (b"\x1b", b"newest first")]:
                    start = len(output)
                    os.write(fd, key)
                    wait_report_frame(start, marker)
                write_input(fd, output, b"\x1b", 0.12)
            elif action == "context-changes":
                os.write(fd, b"/context-changes\r")
                picker_deadline = time.monotonic() + 5
                while b"Context changes" not in output and time.monotonic() < picker_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\r")  # Open the newest change.
                reader_deadline = time.monotonic() + 5
                while b"Tool read" not in output and time.monotonic() < reader_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                for _ in range(2):  # Back to the list, then close it.
                    os.write(fd, b"\x1b")
                    time.sleep(0.15)
                    read_available(fd, output, 0.05)
            elif action == "history-live-flow":
                live_deadline = time.monotonic() + 4
                while b"new output" not in output and time.monotonic() < live_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
            elif action == "flow-frame-stability":
                time.sleep(0.05)
                while read_available(fd, output, 0.01) > 0:
                    pass
                navigation_start = len(output)
                marker = b"ALU_LAYOUT_PTY_MARKER"
                write_input(fd, output, marker, 0.08)
                os.write(fd, b"\x0f")  # Host-authoritative Ctrl+O must preserve the draft.
                frame_deadline = time.monotonic() + 3
                while time.monotonic() < frame_deadline:
                    if read_available(fd, output, 0.03) < 0:
                        break
                    if marker in bytes(output[navigation_start:]) and bytes(output[navigation_start:]).count(b"\x1b[?2026h") >= 1:
                        break
                navigation_output = bytes(output[navigation_start:])
                navigation_scrollback_clear_count = navigation_output.count(b"\x1b[3J")
                navigation_render_batches = navigation_output.count(b"\x1b[?2026h")
                draft_visible = marker in navigation_output
                os.write(fd, b"\x03")
                time.sleep(0.05)
                read_available(fd, output, 0.02)
            elif action in ("queue-restore", "queue-inflight"):
                queue_deadline = time.monotonic() + 4
                while b"steer next" not in output and time.monotonic() < queue_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                if action == "queue-restore":
                    os.write(fd, b"\x1b[1;3A")  # Alt+Up: restore all without aborting.
                    restore_deadline = time.monotonic() + 4
                    while b"Returned 2 waiting messages to the editor" not in output and time.monotonic() < restore_deadline:
                        if read_available(fd, output, 0.05) < 0:
                            break
                else:
                    os.write(fd, b"current draft")
                    draft_deadline = time.monotonic() + 2
                    while b"current draft" not in output and time.monotonic() < draft_deadline:
                        if read_available(fd, output, 0.02) < 0:
                            break
                    os.write(fd, b"\x1b")  # Escape: one step takes the Queue back and aborts.
                    abort_deadline = time.monotonic() + 5
                    while b"Run aborted" not in output and time.monotonic() < abort_deadline:
                        if read_available(fd, output, 0.05) < 0:
                            break
                    draft_visible = b"current draft" in output
                os.write(fd, b"\x03")  # Clear restored editor text before Ctrl+D detach.
                time.sleep(0.1)
                read_available(fd, output, 0.05)
            elif action == "activity-stability":
                draft = b"draft while agent runs"
                os.write(fd, draft)
                draft_deadline = time.monotonic() + 3
                while draft not in output and time.monotonic() < draft_deadline:
                    if read_available(fd, output, 0.02) < 0:
                        break
                draft_visible = draft in output
                # Drain the input-triggered render, then observe a quiet period.
                # A waiting runtime emits no events, so any synchronized batches
                # here are timer-only repaints of otherwise stable composer state.
                drain_deadline = time.monotonic() + 0.08
                while time.monotonic() < drain_deadline:
                    if read_available(fd, output, 0.01) < 0:
                        break
                stable_start = len(output)
                sample_deadline = time.monotonic() + 0.65
                while time.monotonic() < sample_deadline:
                    if read_available(fd, output, 0.02) < 0:
                        break
                stable_output = bytes(output[stable_start:])
                stable_render_batches = stable_output.count(b"\x1b[?2026h")
                localized_activity_batches = stable_output.count(b"\x1b[s")
                stable_draft_rewrites = stable_output.count(draft)
                stable_output_bytes = len(stable_output)
                os.write(fd, b"\x03")  # Clear the draft before detach.
                time.sleep(0.05)
                read_available(fd, output, 0.02)
            elif action == "activity-streaming":
                draft = b"draft survives concurrent streaming"
                for byte in draft:
                    os.write(fd, bytes([byte]))
                    time.sleep(0.012)
                    read_available(fd, output, 0.005)
                time.sleep(0.12)
                while read_available(fd, output, 0.01) > 0:
                    pass
                frame_start = len(output)
                set_size(fd, 18, 44)
                os.kill(pid, signal.SIGWINCH)
                frame_deadline = time.monotonic() + 2
                while time.monotonic() < frame_deadline:
                    if read_available(fd, output, 0.02) < 0:
                        break
                    frame_output = bytes(output[frame_start:])
                    if b"\x1b[2J\x1b[H\x1b[3J" in frame_output and draft in frame_output:
                        break
                draft_visible = draft in bytes(output[frame_start:])
                os.write(fd, b"\x03")
                time.sleep(0.05)
                read_available(fd, output, 0.02)
            elif action == "work-native-mouse":
                startup_mouse_enable_count = bytes(output).count(b"\x1b[?1000h\x1b[?1006h")
            elif action == "command-handled":
                for message in (b"fixture no-run one\r", b"fixture no-run two\r"):
                    os.write(fd, message)
                    time.sleep(0.15)
                    while read_available(fd, output, 0.01) > 0:
                        pass
            elif action == "assistant-commands":
                # PR review: a registered /new-echo was swallowed by /new's prefix check.
                for command, marker in (
                    (b"/help\r", b"CONVERSATION"),
                    (b"/status\r", b"Status:"),
                    (b"/new invalid\r", b"Usage: /new"),
                    (b"/follow\r", b"Usage: /follow MESSAGE"),
                    (b"/new-echo\r", b"prefix command completed"),
                ):
                    position = len(output)
                    os.write(fd, command)
                    deadline = time.monotonic() + 5
                    while not output_ready(output, position, marker) and time.monotonic() < deadline:
                        if read_available(fd, output, 0.04) < 0:
                            break
                    if not output_ready(output, position, marker):
                        raise TimeoutError("assistant command did not finish: " + command.decode().strip())
                os.write(fd, b"/detach\r")
            elif action == "tool-fold":
                fold_deadline = time.monotonic() + 3
                while "✓ read".encode("utf-8") not in output and time.monotonic() < fold_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x1bo")  # Alt+O: expand latest tool only.
                expand_deadline = time.monotonic() + 1
                while b"expanded tool detail" not in output and time.monotonic() < expand_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                if b"expanded tool detail" not in output:
                    os.write(fd, b"\x1b[6~\x1b[1;5F")  # PageDown/Ctrl+End reveal the expanded tail in narrow chrome.
                    expand_deadline = time.monotonic() + 5
                    while b"expanded tool detail" not in output and time.monotonic() < expand_deadline:
                        if read_available(fd, output, 0.05) < 0:
                            break
            elif action == "tree-branch-roundtrip":
                os.write(fd, b"/tree\r")
                picker_deadline = time.monotonic() + 5
                while b"Navigate session tree" not in output and time.monotonic() < picker_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                loaded_marker = b"shared answer"
                loaded_deadline = time.monotonic() + 5
                while loaded_marker not in output and time.monotonic() < loaded_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x01")  # Ctrl+A: temporary All filter must survive Branch action Esc.
                os.write(fd, b"original branch answer")
                time.sleep(0.04)
                while read_available(fd, output, 0.01) > 0:
                    pass
                os.write(fd, b"\r")
                mode_deadline = time.monotonic() + 5
                while b"Branch action" not in output and time.monotonic() < mode_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                back_start = len(output)
                os.write(fd, b"\x1b")  # Esc returns to the same Tree surface and selection.
                back_deadline = time.monotonic() + 5
                while b"Search [all]" not in output[back_start:] and time.monotonic() < back_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                action_start = len(output)
                os.write(fd, b"\r")  # The previously selected branch remains selected.
                action_deadline = time.monotonic() + 5
                while b"Branch action" not in output[action_start:] and time.monotonic() < action_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\r")
                navigation_deadline = time.monotonic() + 5
                while b"Session branch selected" not in output and time.monotonic() < navigation_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
            elif action == "stage6":
                tree_start = len(output)
                os.write(fd, b"/tree\r")
                tree_picker_deadline = time.monotonic() + 5
                while (b"Navigate session tree" not in output[tree_start:] or b"second prompt" not in output[tree_start:]) and time.monotonic() < tree_picker_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"second prompt\r")
                tree_action_deadline = time.monotonic() + 5
                while b"Branch action" not in output[tree_start:] and time.monotonic() < tree_action_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\r")
                tree_deadline = time.monotonic() + 5
                while b"Session branch selected" not in output[tree_start:] and time.monotonic() < tree_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\x03")  # Clear selected editor text.
                fork_start = len(output)
                os.write(fd, b"/fork\r")
                fork_picker_deadline = time.monotonic() + 5
                # The editor behind the loading picker also contains "second
                # prompt". Wait for the actual selectable row, or Enter can
                # arrive while targets are still loading (2026-10-31 full run).
                while (b"Start from an earlier prompt" not in output[fork_start:] or "You · second prompt".encode() not in output[fork_start:]) and time.monotonic() < fork_picker_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"second prompt\r")
                fork_deadline = time.monotonic() + 5
                while b"Session branch created" not in output[fork_start:] and time.monotonic() < fork_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                time.sleep(0.1)  # Let the replacement command restore editor focus.
                read_available(fd, output, 0.02)
                os.write(fd, b"\x03")  # Clear fork-selected editor text.
                clone_start = len(output)
                os.write(fd, b"/clone\r")
                clone_deadline = time.monotonic() + 5
                while b"Session cloned" not in output[clone_start:] and time.monotonic() < clone_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
            elif action in ("compact-detach", "compact-queue"):
                os.write(fd, b"/compact\r")
                compact_deadline = time.monotonic() + 5
                while b"compacting" not in output and time.monotonic() < compact_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                if action == "compact-queue":
                    os.write(fd, b"manual queue survives\r")
                    queue_deadline = time.monotonic() + 5
                    while b"steer next" not in output and time.monotonic() < queue_deadline:
                        if read_available(fd, output, 0.05) < 0:
                            break
            elif action == "stage3":
                steps = [
                    (b"/settings autoRetry false\r", b"autoRetry = false"),
                    (b"/tools read write\r", b"Active tools: read, write"),
                    (b"/name PTY Stage 3\r", b"Session name: PTY Stage 3"),
                    (b"/compact\r", b"Compacted 123 tokens"),
                    (b"/reload\r", b"Resources reloaded"),
                    (b"/new\r", b"New session ready"),
                ]
                for command, marker in steps:
                    os.write(fd, command)
                    command_deadline = time.monotonic() + 5
                    while marker not in output and time.monotonic() < command_deadline:
                        if read_available(fd, output, 0.05) < 0:
                            break
                resume_start = len(output)
                os.write(fd, b"/resume\r")
                resume_deadline = time.monotonic() + 5
                while (b"Resume Pi session" not in output[resume_start:] or b"PTY resumed" not in output[resume_start:]) and time.monotonic() < resume_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
                os.write(fd, b"\r")
                opened_deadline = time.monotonic() + 5
                while b"Saved session opened" not in output[resume_start:] and time.monotonic() < opened_deadline:
                    if read_available(fd, output, 0.05) < 0:
                        break
            else:
                os.write(fd, b"\x0f")  # Ctrl+O: collapse/expand tool output.
                time.sleep(0.1)
                read_available(fd, output, 0.05)
            if action not in ("assistant-commands", "hub-exit", "hub-click-leave", "hub-signal", "hub-signal-inventory", "hub-history-forget", "hub-machine-connections", "hub-create-subhost-join", "hub-new-subhost", "hub-saved-subhost", "hub-expired-subhost-main", "hub-remote-settings", "hub-attachment-settings", "hub-pi-settings", "hub-pairing-open", "hub-devices-auto-update", "hub-pairing", "hub-revoke"):
                os.write(fd, b"\x04")  # Ctrl+D: detach without stopping.

        exit_deadline = time.monotonic() + 8
        while time.monotonic() < exit_deadline:
            result, wait_status = os.waitpid(pid, os.WNOHANG)
            if result == pid:
                status = os.waitstatus_to_exitcode(wait_status)
                break
            if read_available(fd, output, 0.05) < 0:
                result, wait_status = os.waitpid(pid, 0)
                status = os.waitstatus_to_exitcode(wait_status)
                break
        else:
            timed_out = True
            os.kill(pid, signal.SIGKILL)
            _, wait_status = os.waitpid(pid, 0)
            status = os.waitstatus_to_exitcode(wait_status)
        if action == "assistant-commands":
            attrs = termios.tcgetattr(fd)
            if not (attrs[3] & termios.ICANON and attrs[3] & termios.ECHO):
                raise AssertionError("assistant command detach did not restore terminal mode")
    except TimeoutError as error:
        timed_out = True
        output.extend(f"\nPTY driver: {error}\n".encode("utf-8"))
        os.kill(pid, signal.SIGKILL)
        _, wait_status = os.waitpid(pid, 0)
        status = os.waitstatus_to_exitcode(wait_status)
    finally:
        try:
            os.close(fd)
        except OSError:
            pass

    sys.stdout.write(json.dumps({
        "status": status,
        "timedOut": timed_out,
        "resizedBytes": resized_bytes,
        "stableRenderBatches": stable_render_batches,
        "stableOutputBytes": stable_output_bytes,
        "stableDraftRewrites": stable_draft_rewrites,
        "localizedActivityBatches": localized_activity_batches,
        "startupMouseEnableCount": startup_mouse_enable_count,
        "navigationScrollbackClearCount": navigation_scrollback_clear_count,
        "navigationRenderBatches": navigation_render_batches,
        "draftVisible": draft_visible,
        "signalRestoreMs": signal_restore_ms,
        "output": base64.b64encode(bytes(output)).decode("ascii"),
    }))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
