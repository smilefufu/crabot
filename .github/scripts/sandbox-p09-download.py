"""Download only the approved P09 input; credentials stay on the CI host."""
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import time
import urllib.error
import urllib.parse
import urllib.request

REPOSITORY = "smilefufu/crabot"
RELEASE_ID = 473825419
TAG = "sandbox-qualification-p09-20261208"
MANIFEST_ID = 852501866
MANIFEST_BYTES = 5067
MANIFEST_SHA256 = "6a6c17a64bcf2a94ea449dd590b66b99feb5018e60e9d7fa488a798996543814"
ARCHIVE_BYTES = 1789732387
ARCHIVE_SHA256 = "2241466572cfcb545a7a699b8e6d072c8726fbcbeb824fece907cdc5d1748c59"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, target):
        return None


def open_request(opener, request):
    for attempt in range(3):
        try:
            return opener.open(request, timeout=60)
        except urllib.error.HTTPError:
            raise
        except (urllib.error.URLError, OSError, http.client.HTTPException):
            if attempt == 2:
                raise RuntimeError("Read-only asset connection failed after three attempts") from None
            time.sleep(attempt + 1)


def open_asset(opener, token, asset_id):
    request = urllib.request.Request(
        f"https://api.github.com/repos/{REPOSITORY}/releases/assets/{asset_id}",
        headers={"Authorization": "Bearer " + token, "Accept": "application/octet-stream"})
    try:
        response = open_request(opener, request)
        if response.status != 200:
            response.close()
            raise RuntimeError("Unexpected authenticated asset status")
        return response
    except urllib.error.HTTPError as error:
        code, location = error.code, error.headers.get("Location", "")
        error.close()
        if code != 302:
            raise RuntimeError("Asset API HTTP " + str(code)) from None
    except urllib.error.URLError:
        raise RuntimeError("Asset API connection failed") from None
    try:
        target = urllib.parse.urlsplit(location)
        allowed = (not any(character.isspace() or ord(character) < 32 for character in location)
            and target.scheme == "https" and target.hostname in
            {"release-assets.githubusercontent.com", "objects.githubusercontent.com"}
            and not target.username and not target.password and target.port in {None, 443} and not target.fragment)
    except ValueError:
        allowed = False
    if not allowed:
        raise RuntimeError("Asset redirect destination rejected")
    # Build a new unauthenticated request; never forward the GitHub token to the CDN.
    request = urllib.request.Request(location, headers={"Accept": "application/octet-stream"})
    try:
        response = open_request(opener, request)
        if response.status != 200:
            response.close()
            raise RuntimeError("Unexpected asset content status")
        return response
    except urllib.error.HTTPError as error:
        code = error.code
        error.close()
        raise RuntimeError("Asset content HTTP " + str(code)) from None
    except urllib.error.URLError:
        raise RuntimeError("Asset content connection failed") from None


def copy_verified(response, output, size, expected, whole=None):
    checksum, count = hashlib.sha256(), 0
    deadline = time.monotonic() + 180
    while True:
        if time.monotonic() >= deadline:
            raise RuntimeError("Asset transfer deadline exceeded")
        chunk = response.read(min(1024**2, size - count + 1))
        if not chunk:
            break
        count += len(chunk)
        if count > size:
            raise RuntimeError("Asset exceeded pinned size")
        checksum.update(chunk)
        if whole is not None:
            whole.update(chunk)
        output.write(chunk)
    if count != size or checksum.hexdigest() != expected:
        raise RuntimeError("Asset size or digest differs from pinned input")


def main():
    os.umask(0o077)
    token = os.environ.get("GH_TOKEN")
    if not token:
        raise RuntimeError("Host download credential unavailable")
    temporary = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    if not temporary.is_dir() or temporary.stat().st_mode & 0o002:
        raise RuntimeError("Runner temporary directory is not private")
    stage = temporary / "crabot-p09-input"
    stage.mkdir(mode=0o700)
    opener = urllib.request.build_opener(NoRedirect())
    request = urllib.request.Request(f"https://api.github.com/repos/{REPOSITORY}/releases/{RELEASE_ID}",
        headers={"Authorization": "Bearer " + token, "Accept": "application/vnd.github+json"})
    try:
        with open_request(opener, request) as response:
            metadata = response.read(1024**2 + 1)
    except urllib.error.HTTPError as error:
        code = error.code
        error.close()
        raise RuntimeError("Draft metadata HTTP " + str(code)) from None
    except urllib.error.URLError:
        raise RuntimeError("Draft metadata connection failed") from None
    if len(metadata) > 1024**2:
        raise RuntimeError("Draft metadata exceeded limit")
    release = json.loads(metadata)
    if release.get("id") != RELEASE_ID or release.get("draft") is not True or release.get("tag_name") != TAG:
        raise RuntimeError("Expected draft release unavailable")
    assets = {row["name"]: row for row in release["assets"]}
    manifest_asset = assets.get("crabot-p09-linux-x64.parts.json", {})
    if (manifest_asset.get("id") != MANIFEST_ID or manifest_asset.get("size") != MANIFEST_BYTES
            or manifest_asset.get("digest") != "sha256:" + MANIFEST_SHA256):
        raise RuntimeError("Pinned manifest asset unavailable")
    manifest_bytes = io.BytesIO()
    with open_asset(opener, token, MANIFEST_ID) as response:
        copy_verified(response, manifest_bytes, MANIFEST_BYTES, MANIFEST_SHA256)
    manifest = json.loads(manifest_bytes.getvalue())
    if (manifest["repository"] != REPOSITORY or manifest["draft_release_id"] != RELEASE_ID
            or manifest["draft_tag"] != TAG or manifest["archive_bytes"] != ARCHIVE_BYTES
            or manifest["archive_sha256"] != ARCHIVE_SHA256 or manifest["part_bytes"] != 64 * 1024**2
            or len(manifest["parts"]) != 27):
        raise RuntimeError("Manifest differs from approved input")
    archive, whole = stage / "crabot-p09.tar.gz", hashlib.sha256()
    output = archive.open("xb")
    try:
        with output:
            for index, part in enumerate(manifest["parts"]):
                if part["name"] != "crabot-p09-linux-x64.tar.gz.part-" + str(index).zfill(3):
                    raise RuntimeError("Part order differs from pinned input")
                asset = assets.get(part["name"], {})
                if (asset.get("state") != "uploaded" or asset.get("size") != part["size"]
                        or asset.get("digest") != "sha256:" + part["sha256"]):
                    raise RuntimeError("Part metadata differs from pinned input")
                with open_asset(opener, token, asset["id"]) as response:
                    copy_verified(response, output, part["size"], part["sha256"], whole)
            output.flush()
            os.fsync(output.fileno())
        if archive.stat().st_size != ARCHIVE_BYTES or whole.hexdigest() != ARCHIVE_SHA256:
            raise RuntimeError("Assembled archive differs from approved input")
    except BaseException:
        archive.unlink(missing_ok=True)
        raise
    receipt = {"draft_release_id": RELEASE_ID, "draft": True, "manifest_sha256": MANIFEST_SHA256,
        "archive_sha256": ARCHIVE_SHA256, "archive_bytes": ARCHIVE_BYTES, "verified_parts": 27,
        "github_credential_in_guest": False}
    (stage / "download-receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")
    print("CRABOT_P09_INPUT_VERIFIED " + json.dumps(receipt), flush=True)


if __name__ == "__main__":
    main()
