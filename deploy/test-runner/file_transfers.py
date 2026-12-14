"""Bounded file transfers for the project's private emulator."""

import base64
import binascii
from email.message import Message
import json
import mimetypes
import re
from urllib.parse import quote, unquote, urlsplit
from uuid import uuid4


FILE_LIMIT = 8_000_000
PREVIEW_LIMIT = 1_000_000
FILE_WIRE_LIMIT = ((FILE_LIMIT + 2) // 3) * 4 + 65_536


def filename(value, fallback="response"):
    value = str(value or "").replace("\\", "/").rsplit("/", 1)[-1]
    return re.sub(r'[\x00-\x1f\x7f<>:"|?*]', "_", value).strip(" .")[:180] or fallback


def file_type(value):
    value = value if isinstance(value, str) else ""
    if re.fullmatch(r"[a-zA-Z0-9!#$&^_.+-]+/[a-zA-Z0-9!#$&^_.+-]+", value):
        return value
    return "application/octet-stream"


def decode_bytes(encoded):
    if not isinstance(encoded, str) or len(encoded) > ((FILE_LIMIT + 2) // 3) * 4:
        raise ValueError("File data must be base64 and at most 8 MB.")
    try:
        content = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error) as failure:
        raise ValueError("File data is not valid base64.") from failure
    if len(content) > FILE_LIMIT:
        raise ValueError("Files are limited to 8 MB.")
    return content


def multipart(fields, upload, field="file"):
    if not isinstance(fields, dict) or len(fields) > 100:
        raise ValueError("Multipart form fields must be a JSON object with at most 100 keys.")
    boundary = uuid4().hex
    parts = []
    for key, value in fields.items():
        if (key == field or not isinstance(value, str) or
                not re.fullmatch(r"[A-Za-z0-9_.\-\[\]]{1,100}", key)):
            raise ValueError("Use distinct multipart field names and text values.")
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode())
    if not isinstance(field, str) or not re.fullmatch(r"[A-Za-z0-9_.\-\[\]]{1,100}", field):
        raise ValueError("Enter a valid file field name.")
    name = filename(upload.get("name"), "upload")
    media_type = file_type(upload.get("mediaType"))
    parts.append(
        (f'--{boundary}\r\nContent-Disposition: form-data; name="{field}"; filename="{name}"\r\n'
         f'Content-Type: {media_type}\r\n\r\n').encode()
    )
    parts.extend((decode_bytes(upload.get("base64")), f"\r\n--{boundary}--\r\n".encode()))
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


def signed_destination(url, endpoint, resources):
    parsed = urlsplit(url)
    bucket = unquote(parsed.path).strip("/")
    if (parsed.scheme != "http" or parsed.hostname not in ("aws-emulator", "floci", "localhost", "127.0.0.1")
            or parsed.port != 4566 or parsed.username is not None or parsed.password is not None
            or parsed.query or parsed.fragment or "/" in bucket or not bucket
            or not any(r.get("ResourceType") == "AWS::S3::Bucket" and r.get("PhysicalResourceId") == bucket
                       for r in resources)):
        raise ValueError("The signed form must target a bucket in this project's Floci deployment.")
    return f"{endpoint}/{quote(bucket, safe='')}"


def download_data(content, media_type, name):
    return {"name": name, "mediaType": file_type(media_type), "size": len(content),
            "base64": base64.b64encode(content).decode("ascii")}


def is_textual(media_type):
    return (media_type.startswith("text/") or media_type.endswith(("/json", "+json", "/xml", "+xml"))
            or media_type in ("", "application/javascript", "application/x-www-form-urlencoded"))


def describe_response(response, path, force_file=False):
    media_type = response.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
    disposition = response.headers.get("Content-Disposition", "")
    result = {"statusCode": response.code, "headers": dict(response.headers)}
    if force_file or disposition or not is_textual(media_type):
        content = response.read(FILE_LIMIT + 1)
        if len(content) > FILE_LIMIT:
            return {**result, "truncated": True, "fileTooLarge": True}
        header = Message()
        header["Content-Disposition"] = disposition
        fallback = filename(unquote(path), "response")
        if "." not in fallback:
            fallback += mimetypes.guess_extension(media_type) or ".bin"
        return {**result, "download": download_data(content, media_type, filename(header.get_filename(), fallback)),
                "truncated": False}
    content = response.read(PREVIEW_LIMIT + 1)
    return {**result, "body": content[:PREVIEW_LIMIT].decode(errors="replace"),
            "truncated": len(content) > PREVIEW_LIMIT}


def collect_json_file(open_page, path):
    chunks = bytearray()
    media_type = total = None
    for _ in range(64):
        with open_page(len(chunks)) as response:
            status, headers = response.code, dict(response.headers)
            if status >= 400:
                return describe_response(response, path)
            content = response.read(FILE_WIRE_LIMIT + 1)
        if len(content) > FILE_WIRE_LIMIT:
            raise ValueError("A JSON file response exceeded the 8 MB file limit.")
        try:
            page = json.loads(content)
        except ValueError as failure:
            raise ValueError("Expected a JSON response with a base64 image field.") from failure
        if not isinstance(page, dict) or not isinstance(page.get("image"), str):
            raise ValueError("Expected a JSON response with a base64 image field.")
        part = decode_bytes(page["image"])
        if total is None:
            total = page.get("totalBytes", len(part))
            media_type = file_type(page.get("mediaType"))
            if type(total) is not int or not 0 <= total <= FILE_LIMIT:
                raise ValueError("The reported file size exceeds the 8 MB limit or is invalid.")
        if (page.get("offset", 0) != len(chunks) or page.get("totalBytes", total) != total
                or file_type(page.get("mediaType")) != media_type):
            raise ValueError("Download chunks reported inconsistent metadata.")
        chunks.extend(part)
        next_offset = page.get("nextOffset")
        if len(chunks) > total or (next_offset is not None and
                                  (type(next_offset) is not int or not part or next_offset != len(chunks) or next_offset >= total)):
            raise ValueError("The response returned an invalid file chunk.")
        if next_offset is None:
            if len(chunks) != total:
                raise ValueError("The response ended before the complete file was received.")
            name = filename(page.get("fileName"), filename(unquote(path)) + (mimetypes.guess_extension(media_type) or ".bin"))
            summary = {k: v for k, v in page.items() if k != "image"}
            encoded_summary = json.dumps(summary)
            return {"statusCode": status, "headers": headers, "body": encoded_summary[:PREVIEW_LIMIT],
                    "download": download_data(chunks, media_type, name),
                    "truncated": len(encoded_summary) > PREVIEW_LIMIT}
    raise ValueError("The download exceeded 64 file chunks.")
