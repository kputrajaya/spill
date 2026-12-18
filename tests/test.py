"""Tests for the receipt-scanning Vercel function (api/upload.py).

Covers request guards, upload parsing, image normalisation and receipt
validation without calling OpenAI (the client is stubbed).

Run: python -m unittest discover -s tests -p "test*.py"
"""

import importlib.util
import io
import json
import pathlib
import unittest
from types import SimpleNamespace
from unittest import mock

from PIL import Image

ROOT = pathlib.Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location('upload', ROOT / 'api' / 'upload.py')
upload = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(upload)


def image_bytes(fmt='PNG', size=(40, 20), color='white'):
    buf = io.BytesIO()
    Image.new('RGB', size, color).save(buf, format=fmt)
    return buf.getvalue()


def multipart(payload, boundary='X', field='file', filename='receipt.png'):
    return (
        f'--{boundary}\r\n'
        f'Content-Disposition: form-data; name="{field}"; filename="{filename}"\r\n'
        'Content-Type: application/octet-stream\r\n\r\n'
    ).encode() + payload + f'\r\n--{boundary}--\r\n'.encode()


class FakeHandler:
    """Minimal stand-in for BaseHTTPRequestHandler."""

    def __init__(self, headers=None, body=b''):
        self.headers = headers or {}
        self.rfile = io.BytesIO(body)
        self.wfile = io.BytesIO()
        self.errors = []
        self.status = None
        self.sent_headers = []

    def send_error(self, code, message=None, explain=None):
        self.errors.append((code, message))

    def send_response(self, code):
        self.status = code

    def send_header(self, key, value):
        self.sent_headers.append((key, value))

    def end_headers(self):
        pass


class OriginTests(unittest.TestCase):
    def test_origin_validation(self):
        with mock.patch.dict('os.environ', {'HOST': ''}):
            self.assertFalse(upload._origin_allowed({'Origin': 'https://a.test'}))
        with mock.patch.dict('os.environ', {'HOST': 'https://spill.test'}):
            self.assertTrue(upload._origin_allowed({'Origin': 'https://spill.test'}))
            self.assertFalse(upload._origin_allowed({'Origin': 'https://evil.spill.test'}))
            self.assertFalse(upload._origin_allowed({}))
            self.assertTrue(upload._origin_allowed({'Referer': 'https://spill.test/app'}))
            self.assertFalse(upload._origin_allowed({'Origin': 'http://[::1'}))
        with mock.patch.dict('os.environ', {'HOST': 'spill.test'}):
            self.assertTrue(upload._origin_allowed({'Origin': 'https://spill.test'}))


class ReceiptValidationTests(unittest.TestCase):
    def test_malformed_or_zero_value_receipts_rejected(self):
        with self.assertRaises(ValueError):
            upload._validated_receipt([])
        with self.assertRaises(ValueError):
            upload._validated_receipt({'total': 1000, 'items': []})
        with self.assertRaises(ValueError):
            upload._validated_receipt({'total': None, 'items': {}})
        items = [{'name': 'x', 'amount': '1'}] * (upload.MAX_RECEIPT_ITEMS + 1)
        with self.assertRaises(ValueError):
            upload._validated_receipt({'total': None, 'items': items})
        with self.assertRaises(ValueError):
            upload._validated_receipt({'total': None, 'items': ['x']})
        with self.assertRaises(ValueError):
            upload._validated_receipt({'total': None, 'items': [{'name': 1, 'amount': '2'}]})
        with self.assertRaises(ValueError):
            upload._validated_receipt({'total': None, 'items': [{'name': 'a', 'amount': 2}]})
        with self.assertRaises(ValueError):
            upload._validated_receipt({'total': None, 'items': []})
        for total, amount in (
            ('10', '0'),
            ('10', '0.00'),
            ('10', 'Rp 0'),
            ('0', '10'),
            ('0.00', '10'),
        ):
            with self.subTest(total=total, amount=amount):
                with self.assertRaises(ValueError):
                    upload._validated_receipt({
                        'total': total,
                        'items': [{'name': 'Coffee', 'amount': amount}],
                    })

    def test_values_truncated_and_none_preserved(self):
        long_text = 'x' * (upload.MAX_RECEIPT_TEXT + 50)
        cleaned = upload._validated_receipt({
            'total': long_text,
            'items': [{'name': long_text, 'amount': None}],
        })
        self.assertEqual(len(cleaned['total']), upload.MAX_RECEIPT_TEXT)
        self.assertEqual(len(cleaned['items'][0]['name']), upload.MAX_RECEIPT_TEXT)
        self.assertIsNone(cleaned['items'][0]['amount'])


class ImageTests(unittest.TestCase):
    def test_image_formats_and_limits(self):
        for fmt in ('PNG', 'JPEG', 'WEBP'):
            with self.subTest(fmt=fmt):
                self.assertEqual(upload._load_image(image_bytes(fmt)).format, fmt)
        buf = io.BytesIO()
        Image.new('RGB', (10, 10)).save(buf, format='GIF')
        with self.assertRaises(ValueError):
            upload._load_image(buf.getvalue())
        with self.assertRaises(ValueError):
            upload._load_image(b'not an image at all')
        with self.assertRaises(ValueError):
            upload._load_image(image_bytes('PNG', size=(4500, 4500)))

    def test_prepare_downscales_and_preserves_small_images(self):
        data_url = upload._prepare_data_url(image_bytes('PNG', size=(2000, 1000)))
        self.assertTrue(data_url.startswith('data:image/jpeg;base64,'))
        raw = upload.base64.b64decode(data_url.split(',', 1)[1])
        with Image.open(io.BytesIO(raw)) as out:
            self.assertEqual(out.format, 'JPEG')
            self.assertEqual(out.mode, 'L')
            self.assertLessEqual(max(out.size), upload.MAX_IMAGE_EDGE)

        data_url = upload._prepare_data_url(image_bytes('PNG', size=(100, 50)))
        raw = upload.base64.b64decode(data_url.split(',', 1)[1])
        with Image.open(io.BytesIO(raw)) as out:
            self.assertEqual(out.size, (100, 50))


class RequestGuardTests(unittest.TestCase):
    def post(self, **kwargs):
        handler = FakeHandler(**kwargs)
        upload.handler.do_POST(handler)
        return handler

    def test_header_and_auth_guards(self):
        with mock.patch.dict('os.environ', {'HOST': 'https://spill.test', 'OPENAI_API_KEY': ''}):
            handler = self.post(headers={'Origin': 'https://spill.test'})
        self.assertEqual(handler.errors[-1][0], 500)

        env = {'HOST': 'https://spill.test', 'OPENAI_API_KEY': 'sk-test'}
        with mock.patch.dict('os.environ', env):
            handler = self.post(headers={'Origin': 'https://evil.test'})
        self.assertEqual(handler.errors[-1][0], 403)

        with mock.patch.dict('os.environ', env):
            handler = self.post(headers={'Origin': 'https://spill.test', 'Content-Type': 'image/png'})
        self.assertEqual(handler.errors[-1][0], 400)

        headers = {
            'Origin': 'https://spill.test',
            'Content-Type': 'multipart/form-data; boundary=X',
            'Content-Length': 'abc',
        }
        with mock.patch.dict('os.environ', env):
            handler = self.post(headers=headers)
        self.assertEqual(handler.errors[-1][0], 400)

    def test_body_limits_and_file_guards(self):
        env = {'HOST': 'https://spill.test', 'OPENAI_API_KEY': 'sk-test'}
        headers = {
            'Origin': 'https://spill.test',
            'Content-Type': 'multipart/form-data; boundary=X',
            'Content-Length': '0',
        }
        with mock.patch.dict('os.environ', env):
            handler = self.post(headers=headers)
        self.assertEqual(handler.errors[-1][0], 400)

        headers = {
            'Origin': 'https://spill.test',
            'Content-Type': 'multipart/form-data; boundary=X',
            'Content-Length': str(upload.MAX_REQUEST_BYTES + 1),
        }
        with mock.patch.dict('os.environ', env):
            handler = self.post(headers=headers)
        self.assertEqual(handler.errors[-1][0], 413)

        body = b'--X\r\nContent-Disposition: form-data; name="other"\r\n\r\nx\r\n--X--\r\n'
        headers = {
            'Origin': 'https://spill.test',
            'Content-Type': 'multipart/form-data; boundary=X',
            'Content-Length': str(len(body)),
        }
        with mock.patch.dict('os.environ', env):
            handler = self.post(headers=headers, body=body)
        self.assertEqual(handler.errors[-1][0], 400)

        body = multipart(b'not an image')
        headers = {
            'Origin': 'https://spill.test',
            'Content-Type': 'multipart/form-data; boundary=X',
            'Content-Length': str(len(body)),
        }
        with mock.patch.dict('os.environ', env):
            handler = self.post(headers=headers, body=body)
        self.assertEqual(handler.errors[-1][0], 400)


class SuccessPathTests(unittest.TestCase):
    def call(self, content):
        env = {'HOST': 'https://spill.test', 'OPENAI_API_KEY': 'sk-test'}
        response = SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=content))])
        client = SimpleNamespace(
            chat=SimpleNamespace(completions=SimpleNamespace(create=mock.Mock(return_value=response)))
        )
        body = multipart(image_bytes('PNG'))
        headers = {
            'Origin': 'https://spill.test',
            'Content-Type': 'multipart/form-data; boundary=X',
            'Content-Length': str(len(body)),
        }
        handler = FakeHandler(headers=headers, body=body)
        with mock.patch.dict('os.environ', env), mock.patch.object(upload.openai, 'OpenAI', return_value=client):
            upload.handler.do_POST(handler)
        return handler, client

    def test_valid_and_fenced_receipts_are_returned(self):
        payload = {'total': '25.000', 'items': [{'name': 'Coffee', 'amount': '25.000'}]}
        handler, client = self.call(json.dumps(payload))
        self.assertEqual(handler.status, 200)
        self.assertEqual(json.loads(handler.wfile.getvalue()), payload)
        self.assertEqual(('Content-type', 'application/json'), handler.sent_headers[-1])
        client.chat.completions.create.assert_called_once()

        fenced = {'total': '10', 'items': [{'name': 'Coffee', 'amount': '10'}]}
        handler, _ = self.call(f"```json\n{json.dumps(fenced)}\n```")
        self.assertEqual(handler.status, 200)
        self.assertEqual(json.loads(handler.wfile.getvalue()), fenced)

    def test_invalid_model_responses_are_500(self):
        for content in ('{not json', '{"total": 1, "items": []}', '   '):
            with self.subTest(content=content):
                handler, _ = self.call(content)
                self.assertEqual(handler.errors[-1][0], 500)


if __name__ == '__main__':
    unittest.main()
