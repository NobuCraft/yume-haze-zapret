#!/usr/bin/env python3
"""
Post-build script: replaces the Electron default icon in the built Windows EXE
with the Yume Haze icon from res/icon.ico.

Root cause: electron-builder's `signAndEditExecutable: false` (required on Linux
CI where wine/signtool are unavailable) skips PE resource editing, so the EXE
keeps the default Electron icon. This script manually rebuilds the .rsrc section
with our icon.ico entries.
"""
import struct
import sys
import os

def patch_exe(exe_path, ico_path):
    with open(ico_path, 'rb') as f:
        ico_data = f.read()

    reserved, ico_type, count = struct.unpack('<HHH', ico_data[:6])
    ico_entries = []
    for i in range(count):
        off = 6 + i * 16
        w, h, colors, reserved2, planes, bitcount, size, offset = struct.unpack('<BBBBHHII', ico_data[off:off+16])
        ico_entries.append((w, h, colors, reserved2, planes, bitcount, size, ico_data[offset:offset+size]))

    with open(exe_path, 'rb') as f:
        exe = bytearray(f.read())

    e_lfanew = struct.unpack('<I', exe[0x3c:0x40])[0]
    machine, num_sections = struct.unpack('<HH', exe[e_lfanew+4:e_lfanew+8])
    size_of_optional_header = struct.unpack('<H', exe[e_lfanew+20:e_lfanew+22])[0]
    opt_header_offset = e_lfanew + 24
    section_table_offset = opt_header_offset + size_of_optional_header
    magic = struct.unpack('<H', exe[opt_header_offset:opt_header_offset+2])[0]

    rsrc_section = None
    rsrc_idx = None
    for i in range(num_sections):
        sec_off = section_table_offset + i * 40
        name = exe[sec_off:sec_off+8].rstrip(b'\x00').decode('ascii', errors='replace')
        if name == '.rsrc':
            virtual_size, virtual_addr, raw_size, raw_ptr = struct.unpack('<IIII', exe[sec_off+8:sec_off+24])
            rsrc_section = {'raw_size': raw_size, 'raw_ptr': raw_ptr}
            rsrc_idx = i
            break

    if rsrc_section is None:
        print(f"ERROR: .rsrc section not found in {exe_path}")
        return False

    # Build icon data
    total_icon_data = b''
    icon_offsets = []
    for entry in ico_entries:
        icon_offsets.append(len(total_icon_data))
        total_icon_data += entry[7]

    # Build GRPICONDIR
    group_dir = struct.pack('<HHH', 0, 1, count)
    for i, entry in enumerate(ico_entries):
        icon_id = i + 1
        gw = entry[0] if entry[0] > 0 else 0
        gh = entry[1] if entry[1] > 0 else 0
        group_dir += struct.pack('<BBBBHHIH', gw, gh, entry[2], entry[3], entry[4], entry[5], entry[6], icon_id)

    # Build new .rsrc section
    n1, n2_icon, n2_group, n3_icon, n3_group = 2, count, 1, count, 1
    dir1_size = 16 + n1 * 8
    dir2_icon_start = dir1_size
    dir2_icon_size = 16 + n2_icon * 8
    dir2_group_start = dir2_icon_start + dir2_icon_size
    dir2_group_size = 16 + n2_group * 8
    dir3_icon_start = dir2_group_start + dir2_group_size
    dir3_icon_size = 16 + n3_icon * 8
    dir3_group_start = dir3_icon_start + dir3_icon_size
    dir3_group_size = 16 + n3_group * 8
    data_start = dir3_group_start + dir3_group_size
    total_rsrc_size = data_start + len(total_icon_data) + len(group_dir)

    new_rsrc = bytearray(total_rsrc_size)
    struct.pack_into('<HHHHI', new_rsrc, 0, 0, 0, 0, 0, n1)
    struct.pack_into('<II', new_rsrc, 16, 3, dir2_icon_start)
    struct.pack_into('<II', new_rsrc, 24, 14, dir2_group_start)
    struct.pack_into('<HHHHI', new_rsrc, dir2_icon_start, 0, 0, 0, 0, n2_icon)
    for i in range(count):
        entry_off = dir2_icon_start + 16 + i * 8
        struct.pack_into('<II', new_rsrc, entry_off, i + 1, dir3_icon_start + 16 + i * 8)
    struct.pack_into('<HHHHI', new_rsrc, dir2_group_start, 0, 0, 0, 0, n2_group)
    struct.pack_into('<II', new_rsrc, dir2_group_start + 16, 1, dir3_group_start)
    struct.pack_into('<HHHHI', new_rsrc, dir3_icon_start, 0, 0, 0, 0, n3_icon)
    for i in range(count):
        entry_off = dir3_icon_start + 16 + i * 8
        data_offset = data_start + icon_offsets[i]
        data_size = len(ico_entries[i][7])
        struct.pack_into('<II', new_rsrc, entry_off, data_offset, data_size | 0x80000000)
    struct.pack_into('<HHHHI', new_rsrc, dir3_group_start, 0, 0, 0, 0, n3_group)
    group_data_offset = data_start + len(total_icon_data)
    struct.pack_into('<II', new_rsrc, dir3_group_start + 16, group_data_offset, len(group_dir) | 0x80000000)
    new_rsrc[data_start : data_start + len(total_icon_data)] = total_icon_data
    new_rsrc[group_data_offset : group_data_offset + len(group_dir)] = group_dir

    # Replace in EXE
    old_raw_ptr = rsrc_section['raw_ptr']
    old_raw_size = rsrc_section['raw_size']
    if len(new_rsrc) <= old_raw_size:
        exe[old_raw_ptr : old_raw_ptr + len(new_rsrc)] = new_rsrc
        if len(new_rsrc) < old_raw_size:
            exe[old_raw_ptr + len(new_rsrc) : old_raw_ptr + old_raw_size] = b'\x00' * (old_raw_size - len(new_rsrc))
    else:
        delta = len(new_rsrc) - old_raw_size
        end_old = old_raw_ptr + old_raw_size
        data_after = exe[end_old:]
        exe[end_old + delta : end_old + delta + len(data_after)] = data_after
        exe[old_raw_ptr : old_raw_ptr + len(new_rsrc)] = new_rsrc

    # Update section header
    sec_off = section_table_offset + rsrc_idx * 40
    struct.pack_into('<I', exe, sec_off + 8, len(new_rsrc))
    struct.pack_into('<I', exe, sec_off + 16, len(new_rsrc))

    with open(exe_path, 'wb') as f:
        f.write(exe)

    print(f"  Patched icon in {exe_path} ({len(exe)} bytes, {count} icon entries)")
    return True

if __name__ == '__main__':
    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    exe_path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(repo_root, 'release', 'win-unpacked', 'Yume Haze Zapret.exe')
    ico_path = sys.argv[2] if len(sys.argv) > 2 else os.path.join(repo_root, 'res', 'icon.ico')
    patch_exe(exe_path, ico_path)
