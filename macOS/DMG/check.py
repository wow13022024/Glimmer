"""Wait for Finder to persist both the window options and the two icon positions."""
import plistlib
import struct
import sys
import time
from pathlib import Path


def saved(path):
    data = path.read_bytes()
    for name, x in (("Glimmer.app", 123), ("应用程序", 357)):
        position = name.encode("utf-16-be") + b"Ilocblob" + struct.pack(">III", 16, x, 155)
        if position not in data:
            return False
    marker = data.find(b"icvpblob")
    if marker < 0:
        return False
    length = struct.unpack_from(">I", data, marker + 8)[0]
    options = plistlib.loads(data[marker + 12:marker + 12 + length])
    return (options.get("backgroundType") == 2 and options.get("backgroundImageAlias")
            and options.get("arrangeBy") == "none" and options.get("iconSize") == 80)


if __name__ == "__main__":
    for _ in range(20):
        try:
            if saved(Path(sys.argv[1]) / ".DS_Store"):
                sys.exit(0)
        except (OSError, struct.error, plistlib.InvalidFileException):
            pass
        time.sleep(0.3)
    sys.exit("访达尚未保存背景或图标位置")
