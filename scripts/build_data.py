#!/usr/bin/env python3
"""Build compact, static map data from the Tacho World 2 Bedrock archive."""

import argparse
import array
import base64
import json
import logging
import re
import shutil
import struct
import tempfile
import zipfile
from pathlib import Path

import amulet


WORLD_NAME = "Tacho World 2"
WORLD_PREFIX = f"worlds/{WORLD_NAME}/"
CHUNK_STEP = 3
AIR_NAMES = {
    "minecraft:air",
    "minecraft:cave_air",
    "minecraft:void_air",
    "universal_minecraft:air",
}
TERRAIN_TYPES = {
    "unknown": 0,
    "grass": 1,
    "water": 2,
    "sand": 3,
    "snow": 4,
    "stone": 5,
    "foliage": 6,
    "custom": 7,
}


def decode_pack_name(folder, header_name):
    name = re.sub(r"§.", "", header_name or "").strip()
    if not name or name.lower().startswith(("pack.name", "resourcepack.", "behaviorpack.")):
        name = re.sub(r"_[0-9a-f]{8}$", "", folder, flags=re.IGNORECASE)
        name = name.replace("_", " ")
        name = re.sub(r"\s+", " ", name).strip()
        name = re.sub(r"\bby marketplace trader\b", "", name, flags=re.IGNORECASE).strip()
        name = re.sub(r"\s+bedhub$", "", name, flags=re.IGNORECASE)
        name = re.sub(r"\s+", " ", name)
        name = name.title()
    else:
        name = re.sub(r"\s*by marketplace trader\s*", "", name, flags=re.IGNORECASE).strip()
    name = re.sub(r"\s+rp$", "", name, flags=re.IGNORECASE)
    return name


def is_pokemon_pack(folder, name):
    text = f"{folder} {name}".lower()
    return "pokemon" in text or "pokedrock" in text


def is_base_pack(folder, name):
    text = f"{folder} {name}".lower()
    return any(
        token in text
        for token in ("vanilla", "chemistry", "server_", "editor", "experimental_", "offhand_parity")
    )


def read_active_packs(archive):
    manifests = {}
    with zipfile.ZipFile(archive) as source:
        references = {}
        for kind in ("behavior", "resource"):
            path = f"{WORLD_PREFIX}world_{kind}_packs.json"
            references[kind] = json.loads(source.read(path))
        active_ids = {
            str(entry.get("pack_id", "")).lower()
            for entries in references.values()
            for entry in entries
        }

        for path in source.namelist():
            if not path.endswith("/manifest.json") or not path.startswith(
                ("behavior_packs/", "resource_packs/")
            ):
                continue
            parts = path.split("/")
            folder = parts[1]
            try:
                manifest = json.loads(source.read(path))
            except json.JSONDecodeError:
                continue
            header = manifest.get("header", {})
            pack_id = str(header.get("uuid", "")).lower()
            if pack_id in active_ids:
                manifests[pack_id] = {
                    "folder": folder,
                    "name": decode_pack_name(folder, header.get("name", "")),
                    "version": header.get("version", []),
                    "kind": parts[0].removesuffix("_packs"),
                }

        world_packs = {}
        for kind in ("behavior", "resource"):
            for entry in references[kind]:
                pack_id = str(entry.get("pack_id", "")).lower()
                if pack_id not in manifests:
                    raise ValueError(f"Active pack {pack_id} has no readable manifest.")
                manifest = manifests[pack_id]
                folder = manifest["folder"]
                name = manifest["name"]
                if is_pokemon_pack(folder, name):
                    continue
                is_base = is_base_pack(folder, name)
                group_name = re.sub(
                    r"\s*(?:[-–]\s*)?(?:behavior|resource)\s+pack$",
                    "",
                    name,
                    flags=re.IGNORECASE,
                )
                group_name = re.sub(r"\s*\(texturas?\)$", "", group_name, flags=re.IGNORECASE).strip()
                slug = re.sub(r"[^a-z0-9]+", "-", group_name.lower()).strip("-")
                group = world_packs.setdefault(
                    slug,
                    {
                        "name": group_name,
                        "category": "base" if is_base else "addon",
                        "types": set(),
                        "versions": set(),
                    },
                )
                group["types"].add(kind)
                version = entry.get("version") or manifest.get("version")
                if isinstance(version, list):
                    version = ".".join(str(value) for value in version)
                if version:
                    group["versions"].add(str(version))

    packs = []
    for slug, group in sorted(world_packs.items(), key=lambda item: item[1]["name"].lower()):
        packs.append(
            {
                "id": slug,
                "name": group["name"],
                "category": group["category"],
                "types": sorted(group["types"]),
                "versions": sorted(group["versions"]),
            }
        )
    return packs


def read_world_seed(archive):
    marker = b"\x04\x0a\x00RandomSeed"
    with zipfile.ZipFile(archive) as source:
        level_data = source.read(f"{WORLD_PREFIX}level.dat")
    offset = level_data.find(marker)
    if offset < 0 or level_data.find(marker, offset + len(marker)) >= 0:
        raise ValueError("Tacho World 2 has no unique RandomSeed in level.dat.")
    value_offset = offset + len(marker)
    value_end = value_offset + struct.calcsize("<q")
    if value_end > len(level_data):
        raise ValueError("Tacho World 2 has a truncated RandomSeed in level.dat.")
    return struct.unpack_from("<q", level_data, value_offset)[0]


def block_name(block):
    return getattr(block, "namespaced_name", str(block)).lower()


def classify_block(name):
    if "unknown" in name:
        return TERRAIN_TYPES["custom"]
    if any(token in name for token in ("water", "kelp", "seagrass")):
        return TERRAIN_TYPES["water"]
    if any(token in name for token in ("snow", "ice", "frost")):
        return TERRAIN_TYPES["snow"]
    if any(token in name for token in ("sand", "gravel", "terracotta")):
        return TERRAIN_TYPES["sand"]
    if any(token in name for token in ("leaves", "log", "wood", "stem", "vine")):
        return TERRAIN_TYPES["foliage"]
    if any(token in name for token in ("grass", "dirt", "moss", "mycelium", "podzol")):
        return TERRAIN_TYPES["grass"]
    if any(token in name for token in ("stone", "deepslate", "ore", "cobble", "basalt")):
        return TERRAIN_TYPES["stone"]
    if not name.startswith(("minecraft:", "universal_minecraft:")):
        return TERRAIN_TYPES["custom"]
    return TERRAIN_TYPES["grass"]


def extract_world(source, destination):
    root = destination.resolve()
    with zipfile.ZipFile(source) as archive:
        for item in archive.infolist():
            if not item.filename.startswith(WORLD_PREFIX) or item.is_dir():
                continue
            target = (destination / item.filename).resolve()
            if root not in target.parents:
                raise ValueError(f"Unsafe archive path: {item.filename}")
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(item) as file_in, target.open("wb") as file_out:
                shutil.copyfileobj(file_in, file_out)
    return destination / WORLD_PREFIX.rstrip("/")


def make_map(world_path):
    level = amulet.load_level(str(world_path))
    try:
        dimension = "minecraft:overworld"
        coords = list(level.all_chunk_coords(dimension))
        if not coords:
            raise ValueError("Tacho World 2 has no Overworld chunks.")

        min_cx = min(cx for cx, _ in coords)
        max_cx = max(cx for cx, _ in coords)
        min_cz = min(cz for _, cz in coords)
        max_cz = max(cz for _, cz in coords)
        width = (max_cx - min_cx) // CHUNK_STEP + 1
        height = (max_cz - min_cz) // CHUNK_STEP + 1
        size = width * height
        heights = array.array("h", [0]) * size
        terrain = bytearray(size)
        present = bytearray(size)
        min_y = None
        max_y = None

        sampled_coords = [
            (cx, cz)
            for cx, cz in coords
            if (cx - min_cx) % CHUNK_STEP == 0 and (cz - min_cz) % CHUNK_STEP == 0
        ]
        for cx, cz in sampled_coords:
            chunk = level.get_chunk(cx, cz, dimension)
            sample = None
            for section_y in sorted(chunk.blocks.sub_chunks, reverse=True):
                blocks = chunk.blocks.get_sub_chunk(section_y)
                column = blocks[8, :, 8]
                for local_y in range(15, -1, -1):
                    block = chunk.block_palette[int(column[local_y])]
                    name = block_name(block)
                    if name not in AIR_NAMES and not name.endswith(":air"):
                        sample = (section_y * 16 + local_y, classify_block(name))
                        break
                if sample is not None:
                    break

            if sample is None:
                continue
            surface_y, terrain_id = sample
            index = ((max_cz - cz) // CHUNK_STEP) * width + ((cx - min_cx) // CHUNK_STEP)
            heights[index] = surface_y
            terrain[index] = terrain_id
            present[index] = 1
            min_y = surface_y if min_y is None else min(min_y, surface_y)
            max_y = surface_y if max_y is None else max(max_y, surface_y)

        if min_y is None or max_y is None:
            raise ValueError("No surface blocks could be read from Tacho World 2.")

        heights.byteswap()
        return {
            "dimension": dimension,
            "chunkOrigin": {"x": min_cx, "z": min_cz},
            "width": width,
            "height": height,
            "chunkCount": len(coords),
            "sampledChunkCount": sum(present),
            "chunkStep": CHUNK_STEP,
            "surfaceMinY": min_y,
            "surfaceMaxY": max_y,
            "terrainTypes": TERRAIN_TYPES,
            "heights": base64.b64encode(heights.tobytes()).decode("ascii"),
            "terrain": base64.b64encode(terrain).decode("ascii"),
            "present": base64.b64encode(present).decode("ascii"),
        }
    finally:
        level.close()


def main():
    logging.disable(logging.WARNING)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path, help="Path to the exported Bedrock server ZIP")
    parser.add_argument(
        "--output",
        type=Path,
        default=Path(__file__).resolve().parents[1] / "data" / "world.json",
        help="Output JSON path (defaults to data/world.json)",
    )
    args = parser.parse_args()
    if not args.archive.is_file():
        parser.error(f"Archive not found: {args.archive}")

    seed = read_world_seed(args.archive)
    packs = read_active_packs(args.archive)
    with tempfile.TemporaryDirectory(prefix="tacho-world2-") as temp_dir:
        world_path = extract_world(args.archive, Path(temp_dir))
        map_data = make_map(world_path)

    output = {
        "world": {
            "name": WORLD_NAME,
            "edition": "Bedrock",
            "dimension": map_data.pop("dimension"),
            "seed": str(seed),
        },
        "map": map_data,
        "packs": packs,
        "addons": [pack for pack in packs if pack["category"] == "addon"],
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(output, separators=(",", ":")) + "\n", encoding="utf-8")
    print(
        f"Built {args.output}: {map_data['chunkCount']:,} chunks, "
        f"{len(output['addons'])} add-ons, {args.output.stat().st_size / 1024:.0f} KiB"
    )


if __name__ == "__main__":
    main()
