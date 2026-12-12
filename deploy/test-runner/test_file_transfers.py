import base64
import io
import json
import unittest
from unittest.mock import patch

from file_transfers import collect_json_file, describe_response, signed_destination
from runner import Worker


class Response(io.BytesIO):
    def __init__(self, value=b"", media_type="application/json", headers=None, status=200):
        super().__init__(value)
        self.headers = {"Content-Type": media_type, **(headers or {})}
        self.code = status


class FileTransferTest(unittest.TestCase):
    def setUp(self):
        self.worker = Worker({"accountId": "123456789012", "projectId": "project", "jobId": "test-run"})
        self.resource = {"PhysicalResourceId": "test-api", "ResourceType": "AWS::ApiGateway::RestApi", "stages": ["test"]}
        self.file = {"name": "sample.png", "mediaType": "image/png", "base64": "AP9maWxl"}

    @patch("runner.open_http")
    def test_api_receives_exact_binary_and_multipart_body(self, send):
        send.side_effect = lambda *args: Response(b"{}")
        for mode in ("binary", "multipart"):
            self.worker.http(self.resource, {"method": "POST", "path": "/upload",
                              "file": {**self.file, "mode": mode}, "form": {"title": "sample"}})
        _, _, binary, headers, _ = send.call_args_list[0].args
        self.assertEqual(binary, b"\0\xfffile")
        self.assertEqual(headers["Content-Type"], "image/png")
        _, _, form, headers, _ = send.call_args_list[1].args
        boundary = headers["Content-Type"].split("boundary=", 1)[1]
        self.assertIn(b'name="title"\r\n\r\nsample', form)
        self.assertIn(b'name="file"; filename="sample.png"', form)
        self.assertTrue(form.endswith(b"\0\xfffile\r\n--" + boundary.encode() + b"--\r\n"))

    @patch("runner.open_http")
    def test_signed_form_uses_only_the_project_emulator_and_drops_api_headers(self, send):
        self.worker.resources = [{"ResourceType": "AWS::S3::Bucket", "PhysicalResourceId": "case-assets"}]
        send.return_value = Response(status=204)
        data = {"signedUpload": {"url": "http://localhost:4566/case-assets", "fields": {"key": "uploads/sample.png", "policy": "opaque"}},
                "headers": {"Authorization": "Bearer api-token"}, "file": self.file}
        self.worker.http(self.resource, data)
        _, url, form, headers, method = send.call_args.args
        self.assertEqual(url, f"{self.worker.endpoint}/case-assets")
        self.assertIn(b'name="policy"', form)
        self.assertNotIn("Authorization", headers)
        self.assertEqual(method, "POST")
        for unsafe in ("http://example.test:4566/case-assets", "http://localhost:4566/another",
                       "http://localhost:4566/case-assets/%2e%2e", "http://localhost:4566/case-assets?x=1"):
            with self.assertRaises(ValueError):
                signed_destination(unsafe, self.worker.endpoint, self.worker.resources)

    def test_binary_download_retains_bytes_and_sanitizes_filename(self):
        original = b"\0\xff\xfe"
        result = describe_response(
            Response(original, "image/png", {"Content-Disposition": 'attachment; filename="../../case.png"'}),
            "/image",
        )
        self.assertEqual(result["download"]["name"], "case.png")
        self.assertEqual(base64.b64decode(result["download"]["base64"]), original)

    def test_json_download_uses_offsets_and_assembles_complete_file(self):
        offsets = []

        def page(offset):
            offsets.append(offset)
            part = {"image": "AAEC" if offset == 0 else "/w==", "offset": offset,
                    "totalBytes": 4, "mediaType": "image/png"}
            if offset == 0:
                part["nextOffset"] = 3
            return Response(json.dumps(part).encode())

        response = collect_json_file(page, "/requests/id/result")
        self.assertEqual(offsets, [0, 3])
        self.assertEqual(base64.b64decode(response["download"]["base64"]), b"\0\1\2\xff")
        with self.assertRaisesRegex(ValueError, "before the complete file"):
            collect_json_file(lambda _: Response(b'{"image":"AA==","totalBytes":2}'), "/result")


if __name__ == "__main__":
    unittest.main()
