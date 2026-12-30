import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch
from urllib.error import HTTPError

from telemetry import collector_endpoint, post_telemetry


class AutomaticCollectorTests(unittest.TestCase):
    def test_embedded_worker_uses_only_the_private_socket_and_checks_acknowledgement(self):
        with patch.dict(os.environ, {"SCROBLRR_LAN_SOCKET": "/tmp/fixture.sock"}):
            endpoint, auth = collector_endpoint("http://127.0.0.1:8080", Path("/unused"))
        with patch("telemetry.LocalSocket") as connection, patch("telemetry.post_with_token") as external:
            client = connection.return_value
            client.getresponse.return_value = SimpleNamespace(status=202, read=lambda: b'{"accepted":true}')
            self.assertTrue(post_telemetry(endpoint + "players", auth, {})["accepted"])
            connection.assert_called_once_with("/tmp/fixture.sock")
            self.assertEqual(client.request.call_args.args[:2], ("POST", "/api/collector/players"))
            client.getresponse.return_value = SimpleNamespace(status=403, headers={})
            with self.assertRaises(HTTPError):
                post_telemetry(endpoint + "pairing", auth, {})
            self.assertEqual(client.close.call_count, 2)
            external.assert_not_called()

    def test_local_docker_authorization_renews_on_rejection_without_a_token_file(self):
        endpoint, authorization = collector_endpoint("http://127.0.0.1:8080", Path("/unused"), "fixture", "owner")
        previous, renewed = "a" * 43, "b" * 43
        error = HTTPError(endpoint, 401, "expired", {}, None)
        with patch("telemetry.subprocess.run", side_effect=[SimpleNamespace(stdout=previous), SimpleNamespace(stdout=renewed)]) as run:
            with patch("telemetry.post_with_token", side_effect=[error, {"accepted": True}, {"accepted": True}]) as post:
                body = {"device": "reader"}
                self.assertTrue(post_telemetry(endpoint, authorization, body)["accepted"])
                self.assertTrue(post_telemetry(endpoint, authorization, body)["accepted"])
        self.assertEqual(run.call_count, 2)
        self.assertEqual(run.call_args.args[0][-2:], ["--", "owner"])
        self.assertTrue(run.call_args.kwargs["capture_output"])
        self.assertEqual([call.args[1] for call in post.call_args_list], [previous, renewed, renewed])

    def test_docker_authorization_is_restricted_to_loopback(self):
        with self.assertRaisesRegex(RuntimeError, "requires a loopback"):
            collector_endpoint("https://example.test", Path("/unused"), "fixture")

    def test_installed_collectors_pick_up_the_host_configuration(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "collector-docker.json").write_text(
                '{"context":"fixture","owner":"owner","executable":"/opt/homebrew/bin/docker"}', encoding="utf-8")
            _, authorization = collector_endpoint("http://127.0.0.1:8080", root / "collector.token")
            self.assertEqual(authorization.command[:3], ["/opt/homebrew/bin/docker", "--context", "fixture"])
            self.assertEqual(authorization.command[-1], "owner")
