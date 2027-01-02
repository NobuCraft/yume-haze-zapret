#!/usr/bin/env python3
"""
Post-build script: replaces the Electron default icon in the built Windows EXE
with the Yume Haze icon from res/icon.ico.

Root cause: electron-builder's `signAndEditExecutable: false` (required on Linux
CI where wine/signtool are unavailable) skips PE resource editing, so the EXE
keeps the default Electron icon. This script replaces the icon data in the
existing RT_ICON and RT_GROUP_ICON entries without touching the .rsrc section
structure — the INTEGRITY (asar checksum) resource is preserved.
"""
import struct
import sys
import os

try:
    import pefile
except ImportError:
    print("ERROR: pefile not installed. Run: pip install pefile")
    sys.exit(1)

from PIL import Image
import io


def patch_exe(exe_path, ico_path):
    # Read icon.png and generate PNGs for available RT_ICON entries
    icon_png = Image.open(ico_path).convert('RGBA')

    # The EXE has 4 RT_ICON entries. Use sizes that fit: 16, 32, 64, 128
    sizes = [16, 32, 64, 128]
    icon_pngs = []
    for s in sizes:
        resized = icon_png.resize((s, s), Image.LANCZOS)
        buf = io.BytesIO()
        resized.save(buf, format='PNG', optimize=True)
        icon_pngs.append(buf.getvalue())

    # Build GRPICONDIR for 4 entries
    group_dir = struct.pack('<HHH', 0, 1, len(sizes))
    for i, (s, png) in enumerate(zip(sizes, icon_pngs)):
        icon_id = i + 1
        group_dir += struct.pack('<BBBBHHIH', s, s, 0, 0, 1, 32, len(png), icon_id)

    # Load EXE with pefile
    pe = pefile.PE(exe_path, fast_load=True)
    pe.parse_data_directories(directories=[pefile.DIRECTORY_ENTRY['IMAGE_DIRECTORY_ENTRY_RESOURCE']])

    # Find RT_ICON and RT_GROUP_ICON data entries
    icon_entries = []  # (file_offset, old_size, icon_id)
    group_icon_entry = None  # (file_offset, old_size)

    for type_entry in pe.DIRECTORY_ENTRY_RESOURCE.entries:
        type_id = type_entry.id
        if type_id == 3:  # RT_ICON
            for name_entry in type_entry.directory.entries:
                for lang_entry in name_entry.directory.entries:
                    rva = lang_entry.data.struct.OffsetToData
                    size = lang_entry.data.struct.Size
                    file_off = pe.get_offset_from_rva(rva)
                    icon_entries.append((file_off, size, name_entry.id))
        elif type_id == 14:  # RT_GROUP_ICON
            for name_entry in type_entry.directory.entries:
                for lang_entry in name_entry.directory.entries:
                    rva = lang_entry.data.struct.OffsetToData
                    size = lang_entry.data.struct.Size
                    file_off = pe.get_offset_from_rva(rva)
                    group_icon_entry = (file_off, size)

    if not icon_entries:
        print(f"WARNING: No RT_ICON entries found in {exe_path}")
        return False

    # Read EXE and replace icon data
    with open(exe_path, 'rb') as f:
        exe = bytearray(f.read())

    # Replace RT_ICON data
    for i, (file_off, old_size, icon_id) in enumerate(icon_entries):
        if i >= len(icon_pngs):
            break
        new_data = icon_pngs[i]
        new_size = len(new_data)
        exe[file_off:file_off+new_size] = new_data
        struct.pack_into('<I', exe, file_off + 4, new_size)  # Update size field
        if new_size < old_size:
            exe[file_off+new_size:file_off+old_size] = b'\x00' * (old_size - new_size)
        print(f"  RT_ICON/{icon_id}: {old_size}B → {new_size}B")

    # Replace RT_GROUP_ICON data
    if group_icon_entry:
        file_off, old_size = group_icon_entry
        new_size = len(group_dir)
        exe[file_off:file_off+new_size] = group_dir
        struct.pack_into('<I', exe, file_off + 4, new_size)
        if new_size < old_size:
            exe[file_off+new_size:file_off+old_size] = b'\x00' * (old_size - new_size)
        print(f"  RT_GROUP_ICON: {old_size}B → {new_size}B")

    with open(exe_path, 'wb') as f:
        f.write(exe)

    # Verify INTEGRITY preserved
    integrity_marker = b'[{"file":"resources/app.asar"'
    idx = exe.find(integrity_marker)
    if idx != -1:
        print(f"  INTEGRITY preserved: OK (at 0x{idx:x})")
    else:
        print(f"  WARNING: INTEGRITY not found in {exe_path}")

    print(f"  Patched icon in {exe_path} ({len(exe)} bytes, {len(icon_entries)} icon entries)")
    return True


if __name__ == '__main__':
    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    exe_path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(repo_root, 'release', 'win-unpacked', 'Yume Haze Zapret.exe')
    ico_path = sys.argv[2] if len(sys.argv) > 2 else os.path.join(repo_root, 'res', 'icon.png')
    patch_exe(exe_path, ico_path)
