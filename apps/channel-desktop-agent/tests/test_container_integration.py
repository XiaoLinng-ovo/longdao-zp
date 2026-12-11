"""Opt-in real offline containers; never use platform accounts or host profiles."""
import base64
import io
import json
import os
from pathlib import Path
import queue
import shutil
import subprocess
import threading
import time
import unittest
from uuid import uuid4

from desktop_agent.protocol import AgentError
from desktop_agent.smoke import color_target


class ContainerPeer:
    def __init__(self, docker):
        self.docker = docker
        self.name = "smartrecruit-test-" + uuid4().hex
        self.scope = {key: str(uuid4()) for key in
                      ("organizationId", "ownerUserId", "connectionId", "sessionId")}
        self.scope.update(provider="boss", generation=1)
        self.counter = 0
        self.pending = queue.Queue(maxsize=16)
        policy = Path(__file__).resolve().parents[1] / "seccomp-browser.json"
        self.process = subprocess.Popen([
            docker, "run", "--rm", "--name", self.name, "--init", "-i",
            "--network", "none", "--read-only", "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges", "--security-opt", "seccomp=" + str(policy),
            "--pids-limit", "256", "--memory", "512m", "--cpus", "0.5",
            "--shm-size", "128m", "--tmpfs", "/tmp:rw,nosuid,nodev,size=128m",
            "--tmpfs", "/home/desktop:rw,nosuid,nodev,uid=10001,gid=10001,size=128m",
            os.environ.get("CHANNEL_DESKTOP_TEST_IMAGE", "smartrecruit-desktop-p0")], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=True, encoding="utf-8")
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()

    def _read(self):
        try:
            for line in self.process.stdout:
                self.pending.put(json.loads(line), timeout=5)
        except (ValueError, queue.Full):
            pass
        finally:
            try:
                self.pending.put(None, timeout=5)
            except queue.Full:
                pass

    def request(self, method, scope=None, **extra):
        self.counter += 1
        request = dict(id=self.counter, method=method, binding=scope or self.scope, **extra)
        self.process.stdin.write(json.dumps(request) + "\n")
        self.process.stdin.flush()
        result = self.pending.get(timeout=30)
        if not result or result.get("id") != self.counter:
            raise AssertionError("Container protocol exited or returned an unexpected event")
        return result

    def value(self, method, **extra):
        result = self.request(method, **extra)
        if result.get("ok") is not True:
            raise AssertionError("Container request failed: " + str(result.get("code")))
        return result["value"]

    def frame(self):
        from PIL import Image
        # A newly launched offline desktop may report an unusable initial frame.
        # Allow a bounded startup wait; never ignore another protocol error.
        deadline = time.monotonic() + 15
        while True:
            result = self.request("view")
            if result.get("ok") is True:
                frame = result["value"]
                break
            if result.get("code") != "DESKTOP_FRAME_NOT_READY" or time.monotonic() >= deadline:
                raise AssertionError("Container view failed: " + str(result.get("code")))
            time.sleep(0.25)
        image = Image.open(io.BytesIO(base64.b64decode(frame["frame"]["image"].split(",", 1)[1])))
        return frame, image.convert("RGB")

    def act(self, frame, action):
        return self.value("act", sequence=frame["sequence"], frameId=frame["frameId"], action=action)

    def close(self):
        try:
            if self.process.poll() is None:
                self.value("stop")
                self.process.wait(timeout=15)
        finally:
            if self.process.poll() is None:
                # Only the UUID-named ephemeral container created by this test.
                subprocess.run([self.docker, "rm", "--force", self.name],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
                self.process.wait(timeout=10)
            self.process.stdin.close()
            self.reader.join(timeout=5)
            self.process.stdout.close()
            self.process.stderr.close()


@unittest.skipUnless(os.environ.get("CHANNEL_DESKTOP_CONTAINER_TEST") == "1",
                     "Real Docker desktop test is opt-in")
class ContainerIsolationTests(unittest.TestCase):
    def test_live_pointer_has_visible_feedback_before_mouse_up(self):
        docker = os.environ.get("CHANNEL_DESKTOP_TEST_DOCKER") or shutil.which("docker")
        peer = ContainerPeer(docker)
        try:
            peer.value("init")
            for attempt in range(15):
                frame, image = peer.frame()
                try:
                    target = color_target(image, (204, 109, 31), 5000)
                    break
                except AgentError:
                    if attempt == 14:
                        raise
                    time.sleep(1)
            peer.act(frame, dict(kind="pointer", phase="down", **target))
            frame, _ = peer.frame()
            peer.act(frame, dict(kind="pointer", phase="move", x=target["x"] + 50, y=target["y"]))
            for attempt in range(10):
                frame, image = peer.frame()
                try:
                    color_target(image, (17, 169, 190), 5000)
                    break
                except AgentError:
                    if attempt == 9:
                        raise
                    time.sleep(0.05)
            peer.act(frame, dict(kind="pointer", phase="up", **target))
            for attempt in range(10):
                _, image = peer.frame()
                try:
                    color_target(image, (130, 72, 165), 5000)
                    break
                except AgentError:
                    if attempt == 9:
                        raise
                    time.sleep(0.05)
            self.assertTrue(peer.value("stop")["terminationConfirmed"])
            self.assertEqual(peer.process.wait(timeout=15), 0)
        finally:
            peer.close()

    def test_two_live_desktops_reject_cross_session_frames_and_isolate_input(self):
        docker = os.environ.get("CHANNEL_DESKTOP_TEST_DOCKER") or shutil.which("docker")
        self.assertTrue(docker, "Docker CLI is required")
        peers = []
        try:
            for _ in range(2):
                peer = ContainerPeer(docker)
                peers.append(peer)
                self.assertFalse(peer.value("init")["authenticated"])
            first, second = peers
            for peer in peers:
                for attempt in range(15):
                    frame, image = peer.frame()
                    try:
                        color_target(image, (57, 123, 99), 10000)
                        break
                    except AgentError:
                        if attempt == 14:
                            raise
                        time.sleep(1)
            first_frame, image = first.frame()
            second_frame, _ = second.frame()
            result = second.request("status", scope=first.scope)
            self.assertEqual(result.get("code"), "DESKTOP_SESSION_NOT_FOUND")
            result = second.request("act", sequence=second_frame["sequence"],
                                    frameId=first_frame["frameId"],
                                    action={"kind": "click", "x": 10, "y": 10})
            self.assertEqual(result.get("code"), "DESKTOP_FRAME_STALE")
            first_frame, image = first.frame()
            target = color_target(image, (224, 201, 59), 2000)
            first.act(first_frame, dict(kind="click", **target))
            first_frame, _ = first.frame()
            first.act(first_frame, dict(kind="text", text="probe-123"))
            first_frame, image = first.frame()
            target = color_target(image, (34, 108, 158), 1000)
            first.act(first_frame, dict(kind="click", **target))
            for attempt in range(10):
                _, image = first.frame()
                try:
                    color_target(image, (216, 65, 83), 5000)
                    break
                except AgentError:
                    if attempt == 9:
                        raise
                    time.sleep(0.2)
            _, other_image = second.frame()
            with self.assertRaises(AgentError):
                color_target(other_image, (216, 65, 83), 5000)
            for peer in peers:
                result = peer.value("stop")
                self.assertTrue(result["terminationConfirmed"])
                self.assertEqual(result["state"], "closed")
                # Stop must finish with the client still connected, without EOF.
                code = peer.process.wait(timeout=15)
                self.assertEqual(code, 0, peer.process.stderr.read()[-4000:] if code else "")
        finally:
            for peer in reversed(peers):
                peer.close()
