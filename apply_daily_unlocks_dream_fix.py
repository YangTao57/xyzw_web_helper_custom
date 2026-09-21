#!/usr/bin/env python3
"""Safely apply the daily-task unlock and Dream-team fix.

This installer is intentionally self-contained. It does not invoke Git, pnpm,
npm, or any other project command. It only validates and updates the eight
files listed in FILE_SPECS, while creating an external backup and rollback
script before the first write.
"""

from __future__ import annotations

import argparse
import base64
import gzip
import hashlib
import json
import os
import re
import shutil
import stat
import sys
import tempfile
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path


INSTALLER_VERSION = "1.0.0"
BASELINE_COMMIT = "3050d134b7039bace83688e5177e98834984c7c7"
CHANGE_NAME = "daily_unlocks_dream_fix"

# Hashes are calculated after normalizing CRLF/CR line endings to LF. This
# accepts an otherwise identical Windows checkout without weakening content
# validation.
FILE_SPECS = {
    "src/utils/batch/tasksDungeon.js": {
        "before": "49ecb876ac8f3a165b4398fefa9a8eee82aedf02bcee7d4561cf8fc5542741ba",
        "after": "eec6b1b1dbf681215ec2698caf2f79a1774aec108d72d58e38d5da45920e1add",
    },
    "src/utils/batch/tasksItem.js": {
        "before": "adebe6de887cdcbeee189ea849e40c141c5bd6cdffccb553695ac7a185587505",
        "after": "1be11fed049ea3c2cdb1ce2f3bb3ddeb5ba61562d5e4126de8bd587745e9f79a",
    },
    "src/utils/dailyTaskRunner.js": {
        "before": "634ba2cbae9253916e8d52e356a8ff3fdc96b88b78ca29f367a54a35dc1e92b6",
        "after": "a49b93bd4dea7eee9305f594dba661c1ba85e3a7cca7ed0e28be586b432606c5",
    },
    "src/views/BatchDailyTasks.vue": {
        "before": "5b0372f0f83b931731d3788c9d475b76de9812410e309369edaa227b4b0a92ca",
        "after": "7b85cb4e3e6ec3fe6f2c49fa358616c1a7dac5a696462a5c6117c5fcd3210e36",
    },
    "src/utils/dreamTeam.js": {
        "before": None,
        "after": "19ed7592e30cf27f0b023b29f0f8c78b463b60e967180129913fe427536702aa",
    },
    "src/utils/gameFeatureUnlocks.js": {
        "before": None,
        "after": "82ff24fa28135aecc819a6a3cf86e9c836fe1c293e561ae6c5a9241fb5cf35cd",
    },
    "test/dreamTeam.test.js": {
        "before": None,
        "after": "cf1e7d5d85545222aadc9a979d18991eab24d690295184f95c70aeba029599c0",
    },
    "test/gameFeatureUnlocks.test.js": {
        "before": None,
        "after": "961a8fc1b444e2bd0b7d01b750979862219ca9dd4a57f88feaa91e8db2402a45",
    },
}


# gzip-compressed copy of xyzw_daily_unlocks_dream_fix.patch.
PATCH_GZIP_BASE64 = """
H4sICLXssGoCA3h5endfZGFpbHlfdW5sb2Nrc19kcmVhbV9maXgucGF0Y2gA3TxpkxzFld/nV6Q6CEU33V3T52gORiMhDUaL
QIQk1h+0s1J1V/ZMMd1VTVX1iPHQERzGgJHMuYYNYTtgjY13A4TW2BIIxI9Z9Ryf9i/se3lUZdbR0yMJhWPng7oq8+XLzHe/
l1my7E6HlMurdkDMad9rTw8Cu+tPt8ygvTYdmP66f3LgrFLXMZ73SWs/iCnbseiLZKZdm2l2WoZhVlqduVaTVCuVmUZjqlwu
7z/LVLFYnGCmY8dIuVpqkGK1VDtCjh2bInav73oB2SK2hDvTp06J9KjXXjOd4ITrdOzVEll1u9apgPZ83kCGpOO5PZI7Juaz
PGr2oM8PYJCfW5gqhpjpi4FntoOTCPG4GQRdeh6e0jFgjzp4qkjIybPLx5+++Nwzp8+ceOri6eV/Xj5dwuZVGjxt2s65wFyl
p+kG7bLWHqWBH7afpS8MbI/2qBNAb3zGVbNHn6BmMPDoc07Xba+zdU8V27gN0nG9nhmcBwoue57rkUWSp/hQIItH+cLsjmha
MnrU92G+AvEooHMIa5atCxI42OxTt8M7yeLiIsn5gWc7qzl9HFsEIXwZFg1MWCxMf2FlITZr27UoOQR4BiBBHduhVkHCG/2B
v5a/hBCLj2zx5eDL8FIhjmXNdoL4OGwLx+GLOk6CdqmzGqyRo6QSrl92Pe/aTj5XIrmC2EzgbXKiyX351LPNrv0LasHW/unc
mWcMTgu7synovMDBBWYF/vBh9Q33n9sa5siS2jpPctuf/OfOHz7f+/Dfd69fzzFkQ9JGtZALEZjPsXn5pOSll2ID+TKGID0L
U2SKTD/66BQhj5LRV78bfffB/7z8yvZnfxp99trOjdt3b98e/fpTrmJzjdIMKdaqR0qoZaABTJo7A6cd2K5D2iDqAT2vKCfQ
tO8XYGGE/yGZ/TV30LXOBW7f2DC7g1C4FiRQ4K5TlPNg4HOIC6zllLUCJM15A8dB2QrBOd0ZCPSzXzHOANmx8vmAiXZg2BYT
ToFM8oGQLg1IT1M5wOMMut1oRYzLRP6ZlnXaXc0rLQBi9+g8cehlchJokC8YgXvabZtgFKBDsKJQYmSsVWpAv2KtNlOqNe6N
jsC5woKyoMsm2GzYN6g8GCuHMjz5aKch5HgGlIlG097zrciuLYLJq8yD9T5ChkL4VVjP7dJTTscFOL4awUXXo4ZPHetpbjN+
bgdrz4K1sn2aj1AQyZSS2pZDnBfBHuKvDbhzWvfWUHttVioVpSFiL0kyN2Fj83L56jCk1aFMwxsOKaVY8kJBKuMkIu2v2/0+
tXIL6pBQyJS2icVMGyPM9Ty59MgWm9ZwwEMMyd1bt3e++5E8sqXTZ0hGr//1f7+/Mnr/1s5v3uZ2YO+Tl3fv3Bm9+TVAJ3cb
jrj537s3/7r74xuXYitABwGW67LpMdXVeocFbdtSFMMmMFGR+ArfYW6e6fyc0nXU04gUwNWT5mY+Lu6qliojwRJUwCxyjaxW
StUqqGQTAojavapkHH0d0Wf2NqKumLDwTfY96tMAVe8+1CpdsUC1OPYAsKOCJZUroV6EzOoKpqtYyJpYNLSYESbl9e3pqJji
xTDFaAQbW/Pcy4z9LI7Jo3vbfe2H3eu3R+/8dvTDB6O3ru599svdr+7sffy30VffcvEcvfLJ9pefjd55b096uN3rN7dvvJrT
F6DJHJmc8iSV8lprzuLic9GnXTDTa9RDypc1ypPI7M7rRngYA23GeRIfHedHOlOJxtTEzpHIco95Higi78DiuAOwgyVcRkEf
ON7gtd1eH7wuM3lM/2qNUnUW9O8IuMTKvetfaGn8QbsN/MlpW9Nc5pDQrk/vzUoTMjYUmNhKk3QrjdZBt9RcnEHAR598Mfr+
5e0P72x/9Pe9j75BQ3IpJhKCAizsy+1nhzOpMxWSiYeWMkfY0m0xuECD9YSx7YTE7EA4rXs8bj8YGqFaABdLVpKz3EcoVt7f
Q6oucPTHG7vffD5PZPYgxiQj66Hu/SbHTS6AGx1d/XQx7pHJ0pKcIzcskXbPWkxakZVwaYJ8uI5suUjjOySStmN2uxjsWvvW
AjBtHlMIEN2iCtCutypmc8YwOtScrXdqE1QBJIIxJQAJwvP/Jub/1Yqe/z+5fPbMxZOnTpxPJOZPAtFO236ACh2CP7t8/MST
F88fP/fUucSAZ6nZXkNZPGX58WT+Z8vPnFp+aMm8mrB9//LOVzcgYdt7/4O9G99j5vb2tdHbf9Azt5kay9xmanOl6n6pGxI1
aVyjp+lpsvvn/9j+/bs7r1zf+fz3uz9eG333p9H7V7bf+q/dq5+O3rwVD9cwUAZdlvHyWeovGawNVEdrtMzAjLq2hgnrMGEg
f8AgvpTCvf8PATznz/aV97bf/FgN4JO7fdgB/Cp1bAr7N4VYGKxBMl2VtFCoyKmTYDNq1Tgq/zKl/fN2e50GJ9yBE0iMNhb1
lowLOGZlyXhhYDqBHWziHJWFLOtmgVfaRCU4O4Ak2otbt2S3sG6NypHWbK1qGGZ1xuxAhpxh3VIQxK1bCohS3YQkRbNuA5+e
D8NSxWD5+O5PRyHrw6hcPnwbCJbozuujX/9l9MYP2//29ZTMnEAajnvUMc+bHkx+Citx+YA9+6LKycswVVbNqsxq1ax21/R9
UE6NDWgJp0Lrx1OMb/9+98ffjb78WOQaLMu4++On269cnwrLSq5nr6JLfYLFMWhoZWWpKEGSGZNSetIKT8Ga7RtdMCk5LclR
JjYMI1eIF8YSGSSioS/S9iCgPwPKnnB7PdOx8mEmzEp8ExIlTGt2f3MzdUlRqBEtLI0qcplLhp4ZLhko4/hihTZl4iQziNLL
OA0vqUvF0CmxKFYaHh8ER9iSHMmIFyEqi+xoQaQ/1TlG9NpsqdqclOqcu7aPPSdkPsUlHSMUJuhhnsUc+wXes8LKD+XqgorH
B9cGsZDd9oUBRetsKK0Qgoa2OT4EXVf6MNYjhhYP7McRWUEbyDjPbQDbbLZjl7Ii8YQuK8N4ReUMxUXd30wZ9pBrgkpJ5AtG
ouIwhDChaB6plep1UmzOVUqNyuS6KFI3+OEZDp9iHcTNcnvsvCW39+U7o2s/4DHG7icvi6fRu9+Ip507f9y79svciigHQwpG
8mioVrF+TqoL7OGxRdJgT8Ui6kM5CrZAIl3L3Dy+AQs0W12a16XhwiVG2Xnm5+Y7HqXzj2wBnuGllSjmQjwaA5Ro7D72IzBM
tCMtgHwQexIWQ7Can0fFYkOM6liQJ3d3ARdWJtWVIY/lRq9f3f3mWx4TxUM0YdHnSR5VX+8j2UY/BpdVMGQ2nu3yIou4cin9
W1xpTlnzjKDDFJB73BuoTHbIOZSPw+hUImSxDQyuLMDPY6QOP5y3mdwoPxBeiKF7n/0KXYICNrp6E9yBTYqkOpyu6+l5jH2T
MS+LdeWxjCvvx7byA2KamLc12MyQma2kjOxDtkuxqlkho5LB9wA/MSOWKg/lfaRhcoaWM9hZnoCZ5f1ZmSRoOU7O8sGIWdZI
WY6pV7xIGsY7Edcu/XRJKB+6c+0WtG9/9Pno1i1VxJLJaBiuKbH6jEH2br83uvUqL4NUj+AFkeJMo1Zq1A4U9KvlOtV3Qwiw
ugn82+9IqhweRwki55Mj8UiqQF4aD1HdF6K+L0SjwPsV4d//xFcNOlmgjTdqYHfogislUi2Reok0VgzbaXcHFvUTU0up4h5V
Q3H4sB7aqTF2TCtjZjanMiZ3fxpYTIw1/U2nzTHofnyiI6rxB3kTeuQsfzzBEV6qgc3tvXF1+7df84RFnO6yhCU+Wi/rkAdz
tDf8hzvnS5SuJnS3P9Hx3sHO8vS5s1QhHj5p0VOIJG7109X0UEJP7903PKAbBpN5gu2bN7b/dpP7lKnocoAYoad7hw9PhaXX
NBOsABw8NWhCVjAVnvsnKpEbNr3sTz+OBYfQH/nGxoCKMmFmv6hFNq26VZuZM4x2rdluVqxkLTIbQ1SMzIZhuenc3BGsWLDf
OfSjMmkOeI38/GafslqEuIHE7adWOhj48rZWalmdcZDdVhKwi9q5cXgzLzzqTR0gjhkjaH78FV75U2H7phfYZjeHJWK13Q9c
VtyPkEh5S0UjzwIicIt2zEE3SAcfOKYUnZRlpmxJ3n+LgJnpZ7DJGdFzs8inUmmyE6BKZZafkSVYBtb8IbEMDfRXV7bffHdC
pvFS2niuRdB7r30xevNXo+9fhYBxUhaFdiVjQEIEQh9zEK7evXV19M71nQ+/mJSz22/9effTK3dvfamzd+fLt0Z3XhfNw+zT
DFm/T5xjKB1T6Fk7QHDSw1u3wlhwU1Lhf4ZhWfV6szHLbMi0RTemsUSdPLpQ0aLQVUoVPLSYxUhbXj8GecODV16UR/cYxVbi
tNC8zDqxb8lY47BLS+LdDp8XoiFrEuEzg16LenmGgnszQTLeYdj+E7ZjQ2TORxTQoYnBR0mFLJGnzWDNCIAR7RBkHs+LikP1
BjVQ5zlZlMZtMDUoEYv2gzXCYnj1KvUh1o1WRdyT5u/sfq/beh6iBGZy+OijEJvLRYuDAuXOtO0BtLpTfs01rJBHd5njG5ZD
2ZZDPOoVZ2XrIbCYnWXPfAkO9bHMDLs4w5bOTYDPFxIVu+RV84GDi9UIlucoJLkgD1XzAj4EaYO7DxfHmuWNZYWvgkQqd9ZM
HzZPPbv9FN30Q/bIohgnPvjvItH5sajyg/eLLa4DHoHE8N0ezeehhfF4+l//xSo+Mm0EsCXWyCmGZ/NF8ig54Tob1MNQnxKI
k+0NKpIBca8FTz5sJ3AZQAe6y37XhYTB3Oy6poW5KUwP1G5tMnTJ0NIgy71+sElwmE9MjxKfOgEO7NptO+huQgJDfoGAiIAh
OQYGE2LHLb7Tl5CAL4XX7IdAV78PZJQLVbOLsI/j4RzwydZZ2nY96zF+zb0ELEHJO8owY7T/6PRUMX7bICNxkBMUNHsgGs+6
LjvcFa/8tgAaA9miGARPh8Wh8XMldST2h5pziA2OtJW9qsqarZ8DxSjoMo9ICjhlVVllG+JKG3ZBWRUbQWJrLLHJDWSCz595
ERsLWdj4DFrsRXUdiqaG2FFZo6m0GvuhCCjacNSm7xrQghwM6IL+uUOXy+hiNO5CSIcV3HLULq43ROZqRdF8iUlNKaI9yt4w
c2mB7KzLhEUxDGxb4UAwdvmQhozt7M6JaAhfUJeANOHUysSelI00/DF7F/BvhQJIdqinUsTnXyLopkk/b+rYns8YD10wVDU9
Olp2SaIgPm0QhkgSJWGPYkdbyr60+Zb0pV9QO1fAA4ZH1kNV3MHN8kKAjnwpIvbSUqxVb+FkV9sULRTIFUUULZPpou8OvDZu
9LjnmZvgCNlvXiAp8CUvSTrjfYNlB8QTXJkAMXpmP8+igBJh4RCz+FKGeUuJRQ8rBYFuXq5RUXLXoY+bPlOQQ/lcJQe4xNqY
K841lRZlmF6GG4Zqj/PJey4VVemxs+/6tjhOryxEb4+RZvSmnG6phHo2GhqueClCAV4adidfNcENg68wsstzlBd0zMwWiB5B
RB2gsCLFNNq8hOyHMCIyDG8DoLBEIVxBIVBxUVhbPWSIAHjIp1A6FPRhVkidvIkSj61TISYKsilk7ZU5a58gOx2/Em3zDyCl
y+U8ShZU8NwTZl2IASar8gBY54BRXHOWQnSCMQuWdco+1nVAOPEkn93boTYGJ8TkF/+4phJXNpS1WIIFJuSkSxzwsh2z2wV+
tNchyeS3uDjWFm2b4DRgShOLz2zqftfchEkYQImNhlaGTFlU33NXYSYfPTOGUaTDKUcGjHTEG3TBNk8aG3FxjUU/PNwZG+0k
LzdIA6CGOfySJO+JLkHKd/1qZMJcgN2RVykQZokTTigJqkgEIEJr5vvUxnCjiZ5crhD7tDDdH3TFCqIsjOEYm4ixMcwS8tFH
F+N5mIBQdJNLInnOWXfcy07E5HVK+0I4PLphu5BXt+iaCU8ge5BVgHS5lzmAR1+ArCUwUvmVfdWD073EhkObxfensrGbeaFF
8FwlRjfBkZAI2gxJi4QOXsm38ZUbovSOiezPTKPVnK0dSbU/GWjVJH+OmR1xTdD0fUx8+DU+B+ac5y3TmCW0A+02IiIL7x4y
WGzhnyxPemXRMDLqEBwNi4dyGTjg1fLH5Wi5knoCpGcl6J25auih+3wUxYbh7jyphRXqTGhCqvOMKGEPnsFtCaeHp3FV2PVQ
OyqozccumaShxb8YpiOJA4eqDtBIANQ1gFolBqC+Rc/yif/Kr0e5RBgWaO3yCwOzm98vKyzJ7fBDSYG0yhYqXoAS8nuoOluf
eGnIdnbIMSzsLxX+oI+i5xOWZl72zH6fej6zI7w8wqhAbMufTDwQjcKPMfxX5CVXVQ/lxoxJlxqQlRJ25KqVGqwSxQQWjO31
hAz9xNyqqtyqRdyCpUT8unduOair+IW8j+FrucXiV1ZMgSh+Qg4pdJerZZm3QuiqRvSAncoluaCpqqYeNb27FutWSMD/GuPV
sal3N/8RGKqqX6iWDba8g7HUoxiE+aRn+z6kABhAUlbsCu1yjK9iQ3TcZlhRscRriwuJQXyxGUMPqLrVcYqbqq0VpquVmGaG
zJO5PK6dPUpCJgODlBwhFiFkQ0wUKsy2Wq3ZWZodKozBr8QMzfpPGTM8zC8VtPgjNUVTA5HEPCIGSaZHxF8z+3ScoCcDzS2G
B4VKJAHzZG5uDoUKJB+eMgU/DZVwW0mUOcwKc1xYpWjW5dfIKVOkIQ+RVWv1hjHHFoiPCRORJJgD/3poGwJznSYzQlYTwUQw
zA4OSEKGZZ7MVCpsVRkGY1/iCwwHxRFROacN1YjCwlyRyUJgwo5oV5nGVsZsNkUj2JBMqcjOhuIClvofYQjRgNTep1mycYCJ
cKnjZ4KskWr2UZEi/MgsQbD6eIKl2Ao25P72URMUS/ny8AFTrC4olj1TNsUGIsWW1RRwY94GjeXYIpcOc+0xtByz4AyessWl
ECAbE/OPqbsNceEep/4PjkKxsO1MAAA=
"""


class InstallerError(RuntimeError):
    pass


@dataclass
class Hunk:
    old_start: int
    old_count: int
    new_start: int
    new_count: int
    body: list[str] = field(default_factory=list)


@dataclass
class FilePatch:
    path: str
    hunks: list[Hunk] = field(default_factory=list)


HUNK_RE = re.compile(
    r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@"
)


def canonicalize(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


def canonical_hash(text: str) -> str:
    return hashlib.sha256(canonicalize(text).encode("utf-8")).hexdigest()


def read_text_file(path: Path) -> tuple[str, str, bool]:
    data = path.read_bytes()
    has_bom = data.startswith(b"\xef\xbb\xbf")
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise InstallerError(f"文件不是 UTF-8 编码：{path}") from exc
    crlf_count = data.count(b"\r\n")
    lf_count = data.count(b"\n")
    newline = "\r\n" if crlf_count > 0 and crlf_count >= lf_count / 2 else "\n"
    return canonicalize(text), newline, has_bom


def encode_text(text: str, newline: str, has_bom: bool) -> bytes:
    normalized = canonicalize(text)
    rendered = normalized if newline == "\n" else normalized.replace("\n", "\r\n")
    prefix = b"\xef\xbb\xbf" if has_bom else b""
    return prefix + rendered.encode("utf-8")


def load_patch_text() -> str:
    try:
        compressed = base64.b64decode("".join(PATCH_GZIP_BASE64.split()), validate=True)
        return gzip.decompress(compressed).decode("utf-8")
    except Exception as exc:
        raise InstallerError("安装器内置补丁损坏，停止执行") from exc


def parse_patch(patch_text: str) -> dict[str, FilePatch]:
    parsed: dict[str, FilePatch] = {}
    current: FilePatch | None = None
    current_hunk: Hunk | None = None

    for line in canonicalize(patch_text).splitlines():
        if line.startswith("diff --git "):
            current = None
            current_hunk = None
            continue
        if line.startswith("+++ "):
            raw_path = line[4:].split("\t", 1)[0]
            if raw_path == "/dev/null":
                continue
            path = raw_path[2:] if raw_path.startswith("b/") else raw_path
            current = FilePatch(path=path)
            parsed[path] = current
            current_hunk = None
            continue
        match = HUNK_RE.match(line)
        if match and current is not None:
            current_hunk = Hunk(
                old_start=int(match.group(1)),
                old_count=int(match.group(2) or "1"),
                new_start=int(match.group(3)),
                new_count=int(match.group(4) or "1"),
            )
            current.hunks.append(current_hunk)
            continue
        if current_hunk is not None:
            if line.startswith("\\ No newline at end of file"):
                continue
            if line and line[0] in " +-":
                current_hunk.body.append(line)

    if set(parsed) != set(FILE_SPECS):
        missing = sorted(set(FILE_SPECS) - set(parsed))
        extra = sorted(set(parsed) - set(FILE_SPECS))
        raise InstallerError(
            f"内置补丁文件清单异常；缺少={missing or '-'}，多出={extra or '-'}"
        )
    return parsed


def apply_file_patch(source: str, file_patch: FilePatch) -> str:
    source = canonicalize(source)
    source_had_final_newline = source.endswith("\n")
    lines = source.splitlines()
    offset = 0

    for hunk in file_patch.hunks:
        old_lines = [line[1:] for line in hunk.body if line[0] in " -"]
        new_lines = [line[1:] for line in hunk.body if line[0] in " +"]
        if len(old_lines) != hunk.old_count or len(new_lines) != hunk.new_count:
            raise InstallerError(f"补丁行数异常：{file_patch.path}")

        index = max(hunk.old_start - 1, 0) + offset
        actual = lines[index : index + len(old_lines)]
        if actual != old_lines:
            raise InstallerError(
                f"补丁上下文不匹配：{file_patch.path}，起始行 {hunk.old_start}"
            )
        lines[index : index + len(old_lines)] = new_lines
        offset += len(new_lines) - len(old_lines)

    result = "\n".join(lines)
    if source_had_final_newline or not source:
        result += "\n"
    return result


def resolve_project_root(value: str | None) -> Path:
    candidates = []
    if value:
        candidates.append(Path(value).expanduser())
    else:
        candidates.extend([Path.cwd(), Path(__file__).resolve().parent])

    for candidate in candidates:
        candidate = candidate.resolve()
        if (candidate / "package.json").is_file() and (candidate / "src").is_dir():
            return candidate

    shown = Path(value).expanduser().resolve() if value else Path.cwd().resolve()
    raise InstallerError(
        f"未找到项目根目录：{shown}\n"
        "请在 xyzw_web_helper_custom 根目录运行，或使用 --project-root 指定目录。"
    )


def inspect_files(project_root: Path) -> dict[str, dict[str, object]]:
    states: dict[str, dict[str, object]] = {}
    mismatches = []

    for relative, spec in FILE_SPECS.items():
        path = project_root / relative
        if not path.exists():
            if spec["before"] is None:
                states[relative] = {
                    "state": "before",
                    "text": "",
                    "newline": None,
                    "bom": False,
                    "hash": None,
                }
            else:
                mismatches.append(f"{relative}：文件缺失")
            continue
        if not path.is_file():
            mismatches.append(f"{relative}：不是普通文件")
            continue

        text, newline, bom = read_text_file(path)
        digest = canonical_hash(text)
        if digest == spec["after"]:
            state = "after"
        elif spec["before"] is not None and digest == spec["before"]:
            state = "before"
        else:
            mismatches.append(
                f"{relative}：源码版本不匹配（SHA-256={digest}）"
            )
            continue
        states[relative] = {
            "state": state,
            "text": text,
            "newline": newline,
            "bom": bom,
            "hash": digest,
        }

    if mismatches:
        detail = "\n  - ".join(mismatches)
        raise InstallerError(
            "安全校验未通过，未修改任何文件。\n"
            f"  - {detail}\n"
            f"此脚本仅适用于基线提交 {BASELINE_COMMIT}，或已经完整应用本修复的文件。"
        )
    return states


def choose_newline(states: dict[str, dict[str, object]]) -> str:
    styles = [
        value["newline"]
        for value in states.values()
        if value["newline"] in {"\n", "\r\n"}
    ]
    return "\r\n" if styles.count("\r\n") > styles.count("\n") else "\n"


def prepare_outputs(
    states: dict[str, dict[str, object]],
    patches: dict[str, FilePatch],
) -> dict[str, dict[str, object]]:
    project_newline = choose_newline(states)
    outputs: dict[str, dict[str, object]] = {}

    for relative, state in states.items():
        if state["state"] == "after":
            continue
        target_text = apply_file_patch(str(state["text"]), patches[relative])
        actual_hash = canonical_hash(target_text)
        expected_hash = FILE_SPECS[relative]["after"]
        if actual_hash != expected_hash:
            raise InstallerError(
                f"生成结果校验失败：{relative}\n"
                f"期望 {expected_hash}，实际 {actual_hash}"
            )
        outputs[relative] = {
            "text": target_text,
            "newline": state["newline"] or project_newline,
            "bom": bool(state["bom"]),
            "existed": FILE_SPECS[relative]["before"] is not None,
            "before_hash": state["hash"],
            "after_hash": actual_hash,
        }
    return outputs


def create_backup_dir(project_root: Path) -> Path:
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    base = project_root.parent / f"{project_root.name}_backup_{CHANGE_NAME}_{timestamp}"
    candidate = base
    suffix = 1
    while candidate.exists():
        candidate = Path(f"{base}_{suffix}")
        suffix += 1
    candidate.mkdir(parents=True)
    return candidate


ROLLBACK_SCRIPT = r'''#!/usr/bin/env python3
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path


def normalized_hash(path: Path) -> str:
    data = path.read_bytes()
    text = data.decode("utf-8-sig").replace("\r\n", "\n").replace("\r", "\n")
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def atomic_copy(source: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    handle, temporary_name = tempfile.mkstemp(prefix=f".{target.name}.", dir=target.parent)
    os.close(handle)
    temporary = Path(temporary_name)
    try:
        shutil.copy2(source, temporary)
        os.replace(temporary, target)
    finally:
        if temporary.exists():
            temporary.unlink()


def main() -> int:
    parser = argparse.ArgumentParser(description="回滚日常解锁与梦境修复")
    parser.add_argument("--project-root", help="项目根目录；默认使用备份时记录的目录")
    parser.add_argument("--force", action="store_true", help="即使源码在修复后又被修改，也强制覆盖")
    args = parser.parse_args()

    backup_root = Path(__file__).resolve().parent
    manifest = json.loads((backup_root / "manifest.json").read_text(encoding="utf-8"))
    project_root = Path(args.project_root or manifest["project_root"]).expanduser().resolve()

    problems = []
    for item in manifest["files"]:
        target = project_root / item["path"]
        if not target.exists():
            if item["existed"]:
                problems.append(f"{item['path']}：当前文件缺失")
            continue
        actual = normalized_hash(target)
        if actual != item["after_hash"]:
            problems.append(f"{item['path']}：修复后又发生了修改")

    if problems and not args.force:
        print("回滚已停止，避免覆盖后续修改：", file=sys.stderr)
        for problem in problems:
            print(f"  - {problem}", file=sys.stderr)
        print("确认要覆盖时可增加 --force。", file=sys.stderr)
        return 2

    for item in reversed(manifest["files"]):
        target = project_root / item["path"]
        if item["existed"]:
            atomic_copy(backup_root / item["backup"], target)
        elif target.exists():
            target.unlink()
        print(f"已恢复：{item['path']}")

    print("回滚完成。未执行 Git、pnpm 或 npm 命令。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
'''


def write_backup_metadata(
    backup_root: Path,
    project_root: Path,
    outputs: dict[str, dict[str, object]],
) -> dict[str, object]:
    files_dir = backup_root / "files"
    manifest_files = []

    for relative, output in outputs.items():
        source = project_root / relative
        backup_relative = None
        if bool(output["existed"]):
            backup_relative = str(Path("files") / relative)
            destination = backup_root / backup_relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, destination)

        manifest_files.append(
            {
                "path": relative,
                "existed": bool(output["existed"]),
                "backup": backup_relative,
                "before_hash": output["before_hash"],
                "after_hash": output["after_hash"],
            }
        )

    manifest = {
        "installer_version": INSTALLER_VERSION,
        "baseline_commit": BASELINE_COMMIT,
        "project_root": str(project_root),
        "created_at_utc": datetime.now(timezone.utc).isoformat(),
        "files": manifest_files,
    }
    (backup_root / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    (backup_root / "rollback.py").write_text(ROLLBACK_SCRIPT, encoding="utf-8")
    try:
        os.chmod(backup_root / "rollback.py", 0o755)
    except OSError:
        pass

    change_lines = [
        "# 日常解锁与梦境修复",
        "",
        f"- 安装器版本：{INSTALLER_VERSION}",
        f"- 基线提交：`{BASELINE_COMMIT}`",
        "- 未运行 Git、pnpm、npm 或项目测试命令。",
        "",
        "## 本次由脚本修改的文件",
        "",
    ]
    change_lines.extend(f"- `{relative}`" for relative in outputs)
    change_lines.extend(
        [
            "",
            "## 回滚",
            "",
            "在本备份目录中运行：",
            "",
            "```bash",
            'python rollback.py --project-root "你的项目目录"',
            "```",
            "",
        ]
    )
    (backup_root / "CHANGES.md").write_text(
        "\n".join(change_lines), encoding="utf-8"
    )
    return manifest


def atomic_write(path: Path, data: bytes, mode: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    handle, temporary_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    temporary = Path(temporary_name)
    try:
        with os.fdopen(handle, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        try:
            os.chmod(temporary, stat.S_IMODE(mode))
        except OSError:
            pass
        os.replace(temporary, path)
    finally:
        if temporary.exists():
            temporary.unlink()


def restore_after_failure(
    backup_root: Path,
    project_root: Path,
    manifest: dict[str, object],
) -> list[str]:
    errors = []
    for item in reversed(manifest["files"]):
        target = project_root / item["path"]
        try:
            if item["existed"]:
                backup = backup_root / item["backup"]
                atomic_write(target, backup.read_bytes(), backup.stat().st_mode)
            elif target.exists():
                target.unlink()
        except Exception as exc:
            errors.append(f"{item['path']}: {exc}")
    return errors


def print_status(states: dict[str, dict[str, object]]) -> None:
    print(f"适用基线：{BASELINE_COMMIT}")
    for relative, state in states.items():
        label = "已应用" if state["state"] == "after" else "待修改"
        print(f"  [{label}] {relative}")


def run_check(project_root: Path) -> int:
    states = inspect_files(project_root)
    patches = parse_patch(load_patch_text())
    outputs = prepare_outputs(states, patches)
    print_status(states)
    if outputs:
        print(f"\n预检通过：将修改 {len(outputs)} 个文件；未写入任何内容。")
    else:
        print("\n预检通过：本修复已经完整应用，无需再次修改。")
    return 0


def run_apply(project_root: Path) -> int:
    states = inspect_files(project_root)
    patches = parse_patch(load_patch_text())
    outputs = prepare_outputs(states, patches)
    print_status(states)

    if not outputs:
        print("\n本修复已经完整应用；未创建重复备份，也未修改文件。")
        return 0

    backup_root = create_backup_dir(project_root)
    try:
        manifest = write_backup_metadata(backup_root, project_root, outputs)
    except Exception:
        shutil.rmtree(backup_root, ignore_errors=True)
        raise

    written = []
    try:
        for relative, output in outputs.items():
            target = project_root / relative
            mode = target.stat().st_mode if target.exists() else 0o644
            data = encode_text(
                str(output["text"]),
                str(output["newline"]),
                bool(output["bom"]),
            )
            atomic_write(target, data, mode)
            written.append(relative)

        verified = inspect_files(project_root)
        not_applied = [
            relative
            for relative, value in verified.items()
            if value["state"] != "after"
        ]
        if not_applied:
            raise InstallerError(f"写入后校验失败：{', '.join(not_applied)}")
    except Exception as exc:
        rollback_errors = restore_after_failure(backup_root, project_root, manifest)
        detail = ""
        if rollback_errors:
            detail = "\n自动恢复存在错误：\n  - " + "\n  - ".join(rollback_errors)
        raise InstallerError(f"写入失败，已尝试自动恢复：{exc}{detail}") from exc

    print("\n修改完成：")
    for relative in written:
        print(f"  - {relative}")
    print(f"\n备份与回滚脚本：{backup_root}")
    print("未运行 Git、pnpm、npm、构建、测试或开发服务器。")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="一键应用日常任务解锁门槛与咸王梦境阵容修复"
    )
    parser.add_argument(
        "--project-root",
        help="xyzw_web_helper_custom 项目根目录；默认检查当前目录和脚本所在目录",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="只做版本与补丁预检，不修改任何文件",
    )
    return parser


def main() -> int:
    args = build_parser().parse_args()
    try:
        project_root = resolve_project_root(args.project_root)
        print(f"项目目录：{project_root}")
        return run_check(project_root) if args.check else run_apply(project_root)
    except InstallerError as exc:
        print(f"\n错误：{exc}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("\n用户已取消；未继续执行。", file=sys.stderr)
        return 130
    except Exception as exc:
        print(f"\n未预期错误：{exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
