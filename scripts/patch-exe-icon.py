#!/usr/bin/env python3
"""
Post-build: replace Electron default icon in EXE with Yume Haze icon.
Replaces only RT_ICON PNG data in-place. GRPICONDIR already has valid
planes=1/bitcount=32 from electron-builder, so we keep it as-is and
just swap the PNG data, padding with zeros. INTEGRITY resource is preserved.
"""
import struct, sys, os, io
try:
    import pefile
except ImportError:
    print("ERROR: pefile not installed. Run: pip install pefile")
    sys.exit(1)
from PIL import Image


def make_png(icon_png, size):
    """Generate optimized PNG. For 256x256 use palette quantization to keep it small."""
    resized = icon_png.resize((size, size), Image.LANCZOS)
    buf = io.BytesIO()
    if size >= 256:
        quantized = resized.quantize(colors=256, method=Image.Quantize.FASTOCTREE)
        quantized.save(buf, format='PNG', optimize=True)
    else:
        resized.save(buf, format='PNG', optimize=True)
    return buf.getvalue()


def patch_exe(exe_path, png_path):
    icon_png = Image.open(png_path).convert('RGBA')

    pe = pefile.PE(exe_path, fast_load=True)
    pe.parse_data_directories(directories=[pefile.DIRECTORY_ENTRY['IMAGE_DIRECTORY_ENTRY_RESOURCE']])

    # Collect RT_ICON entries: (file_off, old_size, icon_id)
    icon_entries = []

    for type_entry in pe.DIRECTORY_ENTRY_RESOURCE.entries:
        if type_entry.id == 3:  # RT_ICON
            for name_entry in type_entry.directory.entries:
                for lang_entry in name_entry.directory.entries:
                    rva = lang_entry.data.struct.OffsetToData
                    size = lang_entry.data.struct.Size
                    file_off = pe.get_offset_from_rva(rva)
                    icon_entries.append((file_off, size, name_entry.id))

    if not icon_entries:
        print(f"ERROR: No RT_ICON entries in {exe_path}")
        return False

    # Read GRPICONDIR to get expected sizes for each icon_id
    icon_sizes = {}  # icon_id -> pixel_size
    for type_entry in pe.DIRECTORY_ENTRY_RESOURCE.entries:
        if type_entry.id == 14:
            for name_entry in type_entry.directory.entries:
                for lang_entry in name_entry.directory.entries:
                    rva = lang_entry.data.struct.OffsetToData
                    size = lang_entry.data.struct.Size
                    grp = pe.get_data(rva, size)
                    reserved, ico_type, count = struct.unpack('<HHH', grp[:6])
                    off = 6
                    for i in range(count):
                        w, h, c, r, planes, bc, bs, icon_id = struct.unpack('<BBBBHHIH', grp[off:off+14])
                        sz = w if w > 0 else 256
                        icon_sizes[icon_id] = sz
                        off += 14

    n = len(icon_entries)
    print(f"Found {n} RT_ICON entries, GRPICONDIR has {len(icon_sizes)} sizes")

    # Generate PNG data for each icon entry
    icon_pngs = []
    for file_off, old_size, icon_id in icon_entries:
        sz = icon_sizes.get(icon_id, 32)
        png = make_png(icon_png, sz)
        icon_pngs.append(png)
        print(f"  RT_ICON/{icon_id}: {sz}x{sz} PNG = {len(png)}B (original {old_size}B)")
        if len(png) > old_size:
            print(f"  ERROR: new PNG ({len(png)}B) exceeds original ({old_size}B) — cannot patch in-place")
            return False

    # Read EXE and patch — write PNG data, pad with zeros.
    # CRITICAL: do NOT write size into the data area (corrupts PNG signature).
    with open(exe_path, 'rb') as f:
        exe = bytearray(f.read())

    for i, (file_off, old_size, icon_id) in enumerate(icon_entries):
        new_data = icon_pngs[i]
        new_size = len(new_data)
        exe[file_off:file_off+new_size] = new_data
        if new_size < old_size:
            exe[file_off+new_size:file_off+old_size] = b'\x00' * (old_size - new_size)
        print(f"  patched RT_ICON/{icon_id}: wrote {new_size}B, padded to {old_size}B")

    with open(exe_path, 'wb') as f:
        f.write(exe)

    # Verify INTEGRITY preserved
    integrity_marker = b'{"file":"resources/app.asar"'
    idx = exe.find(integrity_marker)
    if idx != -1:
        print(f"  INTEGRITY preserved: OK")
    else:
        idx2 = exe.find(b'resources/app.asar')
        if idx2 != -1:
            print(f"  INTEGRITY marker found (alt): OK")
        else:
            print(f"  WARNING: INTEGRITY not found!")

    print(f"  Patched {exe_path} ({len(exe)} bytes, {n} icon entries)")
    return True


if __name__ == '__main__':
    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    exe_path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(repo_root, 'release', 'win-unpacked', 'Yume Haze Zapret.exe')
    png_path = sys.argv[2] if len(sys.argv) > 2 else os.path.join(repo_root, 'res', 'icon.png')
    success = patch_exe(exe_path, png_path)
    sys.exit(0 if success else 1)
