#!/usr/bin/env python3
"""Build the static data for the Tacho World 2 explorer from the Bedrock server ZIP.

Outputs (all under data/):
  world.json            world info, structures, biomes, block palette and tile index
  surface/L/X_Z.bin     zlib tiles with the top block, height, water depth and biome
                        of every column (512 x 512 samples, level L = 2^L blocks/sample)
  voxels/X_Z.bin        zlib regions of 8 x 8 chunks with the blocks near the surface,
                        used by the 3D view

The ZIP and the add-on resources are only read locally; the generated files contain
block names, numbers and average colours, never the add-on textures themselves.
"""

import argparse
import base64
import collections
import io
import json
import logging
import math
import re
import shutil
import struct
import tempfile
import zipfile
import zlib
from pathlib import Path

import leveldb
import numpy as np
from PIL import Image

WORLD_NAME = "Tacho World 2"
WORLD_PREFIX = f"worlds/{WORLD_NAME}/"
SURFACE_TILE = 512
SURFACE_LEVELS = 5
VOXEL_REGION = 8
MAX_VOXEL_LAYERS = 128
MIN_Y = -64
TEXTURE_REPO = {
    "base": "https://raw.githubusercontent.com/Mojang/bedrock-samples/"
    "8f675ac1018d3c170a8cc1027421275c7867ad2b/resource_pack/",
    "version": "1.26.70.3",
}

# Block classes shared with the browser (app.js).
AIR, SOLID, WATER, LAVA, DECOR, THIN, FOLIAGE, LOG = range(8)

# Render shapes shared with the browser (app.js).
SHAPE_NONE, SHAPE_CUBE, SHAPE_CROSS, SHAPE_WATER, SHAPE_LAVA = 0, 1, 2, 3, 4
SHAPE_SLAB_BOTTOM, SHAPE_SLAB_TOP, SHAPE_THIN, SHAPE_POST, SHAPE_LEAVES, SHAPE_GLASS = 5, 6, 7, 8, 9, 10

INVISIBLE_TOKENS = (
    "particle.", ".mobs", "empty.block", "_helper", "invisible", "structure_void",
    "light_block", ":barrier", "hb_cb:transparent", ":border_block", "spawner_marker",
    ":air", "jigsaw", "structure_block",
)
PLANT_TOKENS = (
    "short_grass", "tall_grass", "fern", "deadbush", "dead_bush", "dandelion", "poppy",
    "orchid", "allium", "azure_bluet", "tulip", "oxeye_daisy", "cornflower",
    "lily_of_the_valley", "wither_rose", "torchflower", "sunflower", "lilac", "rose_bush",
    "peony", "pitcher", "pink_petals", "wildflowers", "leaf_litter", "bush", "sapling",
    "seagrass", "kelp", "sea_pickle", "_mushroom", "fungus", "vine", "glow_lichen",
    "sculk_vein", "hanging_roots", "spore_blossom", "reeds", "sprouts", "_roots",
    "dripleaf", "pointed_dripstone", "amethyst_bud", "amethyst_cluster", "web", "flower",
    "petal", "clover", "sprout", "reed", "cattail", "barley", "lavender", "hydrangea",
    "marigold", "violet", "anenome", "anemone", "clematis", "bellflower", "daffodil",
    "bloom", "berries", "berry_bush", "icicle", "crystal", "toadstool", "glowshroom",
    "silk", "strand", "branch", "stem", "carrot", "potatoes", "wheat", "beetroot",
    "nether_wart", "cobweb", "webbing", "lilax", "bluegrod", "grass", "coral_fan",
    "_coral", "tiny_", "cactus_flower", "firefly", "eyeblossom", "sweet_berry",
    "waterlily", "lily_pad", "fire", "sulfur_spike", "propagule", "azalea",
)
SKIP_DECOR_TOKENS = (
    "rail", "redstone_wire", "lever", "_button", "pressure_plate", "ladder", "tripwire",
    "_sign", "frame", "banner", "flower_pot", "skull", "_head", "candle", "end_rod",
    "chain", "torch", "lantern", "button", "trip_wire", "string", "repeater",
    "comparator", "daylight", "snow_golem", "item_frame", "decorated_pot",
)
FOLIAGE_TOKENS = ("leaves",)
LOG_TOKENS = ("_log", "_wood", "_stem", "mushroom_block", "mushroom_stem", "shrublog", "_hyphae")
POST_TOKENS = ("_fence", "_wall", "iron_bars", "glass_pane", "fence_gate", "cobblestone_wall")
GLASS_TOKENS = ("glass", "ice")
THIN_TOKENS = ("snow_layer", "_carpet", "moss_carpet")
NOT_DECOR_EXACT = {
    "minecraft:grass_block", "minecraft:dirt_with_roots", "minecraft:grass_path",
    "minecraft:mushroom_stem", "minecraft:brown_mushroom_block", "minecraft:red_mushroom_block",
    "minecraft:crimson_stem", "minecraft:warped_stem", "minecraft:chorus_flower",
    "minecraft:glow_lichen_block", "minecraft:flowering_azalea_leaves", "minecraft:azalea_leaves",
    "minecraft:azalea_leaves_flowered", "minecraft:fire_coral_block", "minecraft:moss_block",
    "minecraft:amethyst_block", "minecraft:budding_amethyst", "minecraft:dripstone_block",
    "minecraft:sculk", "minecraft:spruce_wood", "minecraft:flower_pot",
}

LEGACY_BLOCK_STATES = (
    "wood_type", "old_log_type", "new_log_type", "old_leaf_type", "new_leaf_type",
    "stone_type", "color", "flower_type", "tall_grass_type", "double_plant_type",
    "sand_type", "dirt_type", "sapling_type", "coral_color", "sand_stone_type",
    "stone_brick_type", "prismarine_block_type", "chisel_type", "stone_slab_type",
    "stone_slab_type_2", "stone_slab_type_3", "stone_slab_type_4",
)

VANILLA_BIOMES = {
    0: ("ocean", "Océano", "#1e3f8f"), 1: ("plains", "Llanuras", "#8db360"),
    2: ("desert", "Desierto", "#e8b05a"), 3: ("windswept_hills", "Colinas azotadas", "#7a8a7a"),
    4: ("forest", "Bosque", "#2f7a36"), 5: ("taiga", "Taiga", "#2b6e5f"),
    6: ("swamp", "Pantano", "#3f6e4a"), 7: ("river", "Río", "#3266d6"),
    8: ("nether_wastes", "Desiertos del Nether", "#8a2b22"), 9: ("the_end", "El End", "#8080ff"),
    10: ("legacy_frozen_ocean", "Océano helado", "#8fa8e0"), 11: ("frozen_river", "Río helado", "#a4b8ef"),
    12: ("snowy_plains", "Llanuras nevadas", "#e9f1f2"), 13: ("snowy_mountains", "Montañas nevadas", "#c8d3d4"),
    14: ("mushroom_fields", "Campos de champiñones", "#b56fbd"), 15: ("mushroom_shore", "Costa de champiñones", "#a065a8"),
    16: ("beach", "Playa", "#f1dd8d"), 17: ("desert_hills", "Colinas del desierto", "#d99b45"),
    18: ("wooded_hills", "Colinas boscosas", "#2a6a2f"), 19: ("taiga_hills", "Colinas de taiga", "#255f52"),
    20: ("mountain_edge", "Borde de montaña", "#7f9283"), 21: ("jungle", "Jungla", "#4f9b14"),
    22: ("jungle_hills", "Colinas de jungla", "#3f8510"), 23: ("sparse_jungle", "Jungla dispersa", "#6aa82a"),
    24: ("deep_ocean", "Océano profundo", "#14306f"), 25: ("stony_shore", "Costa rocosa", "#9a9a86"),
    26: ("snowy_beach", "Playa nevada", "#f4edcd"), 27: ("birch_forest", "Bosque de abedules", "#4f9b5a"),
    28: ("birch_forest_hills", "Colinas de abedules", "#468a50"), 29: ("dark_forest", "Bosque oscuro", "#2c4a1a"),
    30: ("snowy_taiga", "Taiga nevada", "#4f7a6c"), 31: ("snowy_taiga_hills", "Colinas de taiga nevada", "#46705f"),
    32: ("old_growth_pine_taiga", "Taiga de pinos ancestral", "#5d6e4f"), 33: ("giant_tree_taiga_hills", "Colinas de taiga gigante", "#566548"),
    34: ("windswept_forest", "Bosque azotado", "#4f7454"), 35: ("savanna", "Sabana", "#bdb25f"),
    36: ("savanna_plateau", "Meseta de sabana", "#a79d64"), 37: ("badlands", "Badlands", "#d5652f"),
    38: ("wooded_badlands", "Badlands boscosas", "#b5875a"), 39: ("badlands_plateau", "Meseta de badlands", "#c7764a"),
    40: ("warm_ocean", "Océano cálido", "#2a8fb8"), 41: ("deep_warm_ocean", "Océano cálido profundo", "#1f6f96"),
    42: ("lukewarm_ocean", "Océano templado", "#2864b8"), 43: ("deep_lukewarm_ocean", "Océano templado profundo", "#1d4e96"),
    44: ("cold_ocean", "Océano frío", "#2a4f9a"), 45: ("deep_cold_ocean", "Océano frío profundo", "#1e3b78"),
    46: ("frozen_ocean", "Océano congelado", "#7c97d8"), 47: ("deep_frozen_ocean", "Océano congelado profundo", "#5d77b8"),
    48: ("bamboo_jungle", "Jungla de bambú", "#6d9a1c"), 49: ("bamboo_jungle_hills", "Colinas de bambú", "#5f8a16"),
    129: ("sunflower_plains", "Llanuras de girasoles", "#a9cf6e"), 130: ("desert_lakes", "Lagos del desierto", "#e0a650"),
    131: ("windswept_gravelly_hills", "Colinas de grava azotadas", "#8a8f8a"), 132: ("flower_forest", "Bosque de flores", "#4f9a42"),
    133: ("taiga_mountains", "Montañas de taiga", "#2e6a5c"), 134: ("swamp_hills", "Colinas del pantano", "#3a6646"),
    140: ("ice_spikes", "Picos de hielo", "#bfe3ea"), 149: ("modified_jungle", "Jungla modificada", "#4a9312"),
    151: ("modified_jungle_edge", "Borde de jungla", "#64a326"), 155: ("old_growth_birch_forest", "Bosque de abedules ancestral", "#5aa866"),
    156: ("tall_birch_hills", "Colinas de abedules altos", "#4f985a"), 157: ("dark_forest_hills", "Colinas de bosque oscuro", "#28441a"),
    158: ("snowy_taiga_mountains", "Montañas de taiga nevada", "#4a7264"), 160: ("old_growth_spruce_taiga", "Taiga de abetos ancestral", "#6b7a5c"),
    161: ("giant_spruce_taiga_hills", "Colinas de abetos gigantes", "#627152"), 162: ("modified_gravelly_mountains", "Montañas de grava", "#7e857e"),
    163: ("windswept_savanna", "Sabana azotada", "#d5c97a"), 164: ("shattered_savanna_plateau", "Meseta de sabana fracturada", "#c4b874"),
    165: ("eroded_badlands", "Badlands erosionadas", "#e2703a"), 166: ("modified_wooded_badlands", "Badlands boscosas modificadas", "#b98d62"),
    167: ("modified_badlands_plateau", "Meseta de badlands modificada", "#c97e54"), 178: ("soul_sand_valley", "Valle de arena de almas", "#5e4a3a"),
    179: ("crimson_forest", "Bosque carmesí", "#9a2a2a"), 180: ("warped_forest", "Bosque distorsionado", "#2a8a7a"),
    181: ("basalt_deltas", "Deltas de basalto", "#505056"), 182: ("jagged_peaks", "Picos irregulares", "#e2e4ea"),
    183: ("frozen_peaks", "Picos helados", "#c4cde6"), 184: ("snowy_slopes", "Laderas nevadas", "#d8e0e2"),
    185: ("grove", "Arboleda", "#6f9a7c"), 186: ("meadow", "Pradera", "#7fbf6a"),
    187: ("lush_caves", "Cuevas frondosas", "#5c8a1e"), 188: ("dripstone_caves", "Cuevas de espeleotemas", "#7a5a3a"),
    189: ("stony_peaks", "Picos rocosos", "#9aa59a"), 190: ("deep_dark", "Oscuridad profunda", "#0f2a33"),
    191: ("mangrove_swamp", "Manglar", "#3a8f6a"), 192: ("cherry_grove", "Arboleda de cerezos", "#f2a7cf"),
    193: ("pale_garden", "Jardín pálido", "#8d8f9e"), 194: ("sulfur_caves", "Cuevas de azufre", "#c9c23a"),
    195: ("poplar_forest", "Bosque de álamos", "#d9893a"),
}

VANILLA_STRUCTURE_NAMES = {
    "trial_chambers": ("Cámaras de desafío", "trial"),
    "trail_ruins": ("Ruinas de senderos", "ruins"),
    "pillager_outpost": ("Puesto de saqueadores", "outpost"),
    "abandoned_camp": ("Campamento abandonado", "camp"),
    "village": ("Aldea", "village"),
    "ancient_city": ("Ciudad antigua", "city"),
    "buried_treasure": ("Tesoro enterrado", "treasure"),
    "ruined_portal": ("Portal en ruinas", "portal"),
    "dungeon": ("Mazmorra", "dungeon"),
    "mineshaft": ("Mina abandonada", "mine"),
    "stronghold": ("Fortaleza", "stronghold"),
    "ocean_ruins": ("Ruinas oceánicas", "ruins"),
    "shipwreck": ("Naufragio", "ship"),
    "desert_pyramid": ("Templo del desierto", "temple"),
    "jungle_temple": ("Templo de la jungla", "temple"),
    "igloo": ("Iglú", "igloo"),
    "woodland_mansion": ("Mansión del bosque", "mansion"),
    "ocean_monument": ("Monumento oceánico", "monument"),
    "witch_hut": ("Cabaña de bruja", "hut"),
    "desert_well": ("Pozo del desierto", "well"),
}

VANILLA_LOOT_RULES = (
    ("buriedtreasure", "buried_treasure"), ("buried_treasure", "buried_treasure"),
    ("ruined_portal", "ruined_portal"), ("simple_dungeon", "dungeon"),
    ("ancient_city", "ancient_city"), ("stronghold", "stronghold"),
    ("chests/village/", "village"), ("underwater_ruin", "ocean_ruins"),
    ("ocean_ruins", "ocean_ruins"), ("shipwreck", "shipwreck"),
    ("desert_pyramid", "desert_pyramid"), ("jungle_temple", "jungle_temple"),
    ("igloo", "igloo"), ("woodland_mansion", "woodland_mansion"),
    ("pillager_outpost", "pillager_outpost"), ("abandoned_mineshaft", "mineshaft"),
    ("trial_chambers", "trial_chambers"), ("trail_ruins", "trail_ruins"),
    ("desert_well", "desert_well"), ("abandoned_camp", "abandoned_camp"),
)
VANILLA_SPAWNER_RULES = {
    "minecraft:cave_spider": "mineshaft",
    "minecraft:zombie": "dungeon",
    "minecraft:skeleton": "dungeon",
    "minecraft:spider": "dungeon",
    "minecraft:silverfish": "stronghold",
}


# --------------------------------------------------------------------------- utilities

def loads_lenient(raw):
    """Parse Bedrock JSON, which may contain comments and trailing commas."""
    text = raw.decode("utf-8-sig", "replace") if isinstance(raw, bytes) else raw
    try:
        return json.loads(text, strict=False)
    except json.JSONDecodeError:
        pass
    out = []
    index = 0
    in_string = False
    while index < len(text):
        char = text[index]
        if in_string:
            out.append(char)
            if char == "\\" and index + 1 < len(text):
                out.append(text[index + 1])
                index += 2
                continue
            if char == '"':
                in_string = False
            index += 1
            continue
        if char == '"':
            in_string = True
        elif text.startswith("//", index):
            end = text.find("\n", index)
            index = len(text) if end < 0 else end
            continue
        elif text.startswith("/*", index):
            end = text.find("*/", index + 2)
            index = len(text) if end < 0 else end + 2
            continue
        out.append(char)
        index += 1
    return json.loads(re.sub(r",(\s*[}\]])", r"\1", "".join(out)), strict=False)


def _nbt_value(data, offset, tag):
    if tag == 1:
        return struct.unpack_from("<b", data, offset)[0], offset + 1
    if tag == 2:
        return struct.unpack_from("<h", data, offset)[0], offset + 2
    if tag == 3:
        return struct.unpack_from("<i", data, offset)[0], offset + 4
    if tag == 4:
        return struct.unpack_from("<q", data, offset)[0], offset + 8
    if tag == 5:
        return struct.unpack_from("<f", data, offset)[0], offset + 4
    if tag == 6:
        return struct.unpack_from("<d", data, offset)[0], offset + 8
    if tag == 7:
        size = struct.unpack_from("<i", data, offset)[0]
        return bytes(data[offset + 4:offset + 4 + size]), offset + 4 + size
    if tag == 8:
        size = struct.unpack_from("<H", data, offset)[0]
        return bytes(data[offset + 2:offset + 2 + size]).decode("utf-8", "replace"), offset + 2 + size
    if tag == 9:
        item_tag = data[offset]
        size = struct.unpack_from("<i", data, offset + 1)[0]
        offset += 5
        items = []
        for _ in range(max(size, 0)):
            item, offset = _nbt_value(data, offset, item_tag)
            items.append(item)
        return items, offset
    if tag == 10:
        result = {}
        while True:
            child_tag = data[offset]
            offset += 1
            if child_tag == 0:
                return result, offset
            size = struct.unpack_from("<H", data, offset)[0]
            name = bytes(data[offset + 2:offset + 2 + size]).decode("utf-8", "replace")
            offset += 2 + size
            result[name], offset = _nbt_value(data, offset, child_tag)
    if tag == 11:
        size = struct.unpack_from("<i", data, offset)[0]
        return list(struct.unpack_from(f"<{size}i", data, offset + 4)), offset + 4 + 4 * size
    if tag == 12:
        size = struct.unpack_from("<i", data, offset)[0]
        return list(struct.unpack_from(f"<{size}q", data, offset + 4)), offset + 4 + 8 * size
    raise ValueError(f"Unknown NBT tag {tag} at offset {offset}")


def read_nbt(data, offset=0):
    """Read one little-endian named NBT tag; returns (value, next_offset)."""
    tag = data[offset]
    size = struct.unpack_from("<H", data, offset + 1)[0]
    return _nbt_value(data, offset + 3 + size, tag)


def read_all_nbt(data):
    offset = 0
    values = []
    while offset < len(data):
        value, offset = read_nbt(data, offset)
        values.append(value)
    return values


def read_varint(data, offset):
    result = 0
    shift = 0
    while True:
        byte = data[offset]
        offset += 1
        result |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return result, offset
        shift += 7


def pretty_identifier(identifier):
    path = identifier.split(":", 1)[-1]
    path = path.split("/")[-1]
    path = re.sub(r"[._]+", " ", path)
    path = re.sub(r"\s*\d+$", "", path).strip()
    return path[:1].upper() + path[1:] if path else identifier


def hex_color(rgb):
    return "#" + "".join(f"{max(0, min(255, int(round(value)))):02x}" for value in rgb[:3])


# --------------------------------------------------------------------------- packs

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


class PackIndex:
    """Active packs of the world and the add-on content they define."""

    def __init__(self, archive):
        self.archive = archive
        self.names = archive.namelist()
        self.name_set = set(self.names)
        self.packs = []
        self.groups = {}
        self._read_manifests()

    def _read_manifests(self):
        references = {}
        for kind in ("behavior", "resource"):
            path = f"{WORLD_PREFIX}world_{kind}_packs.json"
            references[kind] = loads_lenient(self.archive.read(path))
        active = {}
        for kind, entries in references.items():
            for order, entry in enumerate(entries):
                active[str(entry.get("pack_id", "")).lower()] = (kind, order, entry)

        manifests = {}
        for path in self.names:
            if not path.endswith("/manifest.json") or path.count("/") != 2:
                continue
            if not path.startswith(("behavior_packs/", "resource_packs/")):
                continue
            try:
                manifest = loads_lenient(self.archive.read(path))
            except (json.JSONDecodeError, UnicodeDecodeError):
                continue
            header = manifest.get("header", {})
            pack_id = str(header.get("uuid", "")).lower()
            if pack_id in active:
                manifests[pack_id] = (path.split("/")[0], path.split("/")[1], header)

        for pack_id, (kind, order, entry) in active.items():
            if pack_id not in manifests:
                raise ValueError(f"Active pack {pack_id} has no readable manifest.")
            root, folder, header = manifests[pack_id]
            name = decode_pack_name(folder, header.get("name", ""))
            group_name = re.sub(r"\s*(?:[-–]\s*)?(?:behavior|resource)\s+pack$", "", name, flags=re.IGNORECASE)
            group_name = re.sub(r"\s*\(texturas?\)$", "", group_name, flags=re.IGNORECASE).strip()
            group_name = re.sub(r"\s+(?:BP|RP)$", "", group_name).strip()
            slug = re.sub(r"[^a-z0-9]+", "-", group_name.lower()).strip("-")
            version = entry.get("version") or header.get("version")
            if isinstance(version, list):
                version = ".".join(str(value) for value in version)
            pack = {
                "id": pack_id,
                "kind": kind,
                "root": root,
                "folder": folder,
                "prefix": f"{root}/{folder}/",
                "order": order,
                "name": name,
                "group": slug,
                "group_name": group_name,
                "pokemon": is_pokemon_pack(folder, name),
                "base": is_base_pack(folder, name),
                "version": str(version) if version else "",
            }
            self.packs.append(pack)
            group = self.groups.setdefault(slug, {
                "id": slug,
                "name": group_name,
                "category": "base" if pack["base"] else "addon",
                "types": set(),
                "versions": set(),
                "pokemon": pack["pokemon"],
            })
            group["types"].add(kind)
            if pack["version"]:
                group["versions"].add(pack["version"])
        self.packs.sort(key=lambda pack: (pack["kind"], pack["order"]))

    def display_packs(self):
        packs = []
        for slug, group in sorted(self.groups.items(), key=lambda item: item[1]["name"].lower()):
            if group["pokemon"]:
                continue
            packs.append({
                "id": slug,
                "name": group["name"],
                "category": group["category"],
                "types": sorted(group["types"]),
                "versions": sorted(group["versions"]),
            })
        return packs

    def files(self, pack, subdir=""):
        prefix = pack["prefix"] + subdir
        return [name for name in self.names if name.startswith(prefix) and not name.endswith("/")]

    def addon_packs(self, kind=None):
        return [
            pack for pack in self.packs
            if not pack["base"] and (kind is None or pack["kind"] == kind)
        ]

    def read_json(self, path):
        try:
            return loads_lenient(self.archive.read(path))
        except (json.JSONDecodeError, UnicodeDecodeError, KeyError):
            return None


def build_addon_index(index):
    """Map namespaces, structures, loot tables and custom blocks to add-on groups."""
    namespace_counts = collections.defaultdict(collections.Counter)
    structure_groups = {}
    loot_groups = {}
    identifier_pattern = re.compile(rb'"identifier"\s*:\s*"([a-z0-9_\-.]+):([^"]+)"')
    for pack in index.addon_packs():
        for path in index.files(pack):
            relative = path[len(pack["prefix"]):]
            top = relative.split("/", 1)[0]
            if pack["kind"] == "behavior" and top == "loot_tables":
                loot_groups[relative.lower()] = pack["group"]
            if top not in ("blocks", "entities", "worldgen", "biomes", "items", "features", "entity"):
                continue
            if not path.endswith(".json"):
                continue
            raw = index.archive.read(path)
            for match in identifier_pattern.finditer(raw):
                namespace = match.group(1).decode()
                if namespace != "minecraft":
                    namespace_counts[namespace][pack["group"]] += 1
                if relative.startswith("worldgen/structures/"):
                    structure_groups[f"{namespace}:{match.group(2).decode()}"] = pack["group"]
    namespaces = {
        namespace: counts.most_common(1)[0][0]
        for namespace, counts in namespace_counts.items()
    }
    return namespaces, structure_groups, loot_groups


def average_texture_color(index, path):
    try:
        image = Image.open(io.BytesIO(index.archive.read(path))).convert("RGBA")
    except Exception:  # noqa: BLE001 - unreadable textures just have no colour
        return None
    width, height = image.size
    if height > width * 1.5:
        image = image.crop((0, 0, width, width))
    pixels = np.asarray(image, dtype=np.float32).reshape(-1, 4)
    alpha = pixels[:, 3]
    mask = alpha > 24
    if not mask.any():
        return None
    weights = alpha[mask] / 255.0
    rgb = (pixels[mask, :3] * weights[:, None]).sum(axis=0) / weights.sum()
    coverage = float(mask.mean())
    return [int(round(value)) for value in rgb], coverage


def resolve_texture_file(index, prefix, texture_path):
    for suffix in (".png", ".tga", ""):
        candidate = f"{prefix}{texture_path}{suffix}"
        if candidate in index.name_set:
            return candidate
    return None


def build_custom_blocks(index, namespaces):
    """Collect render hints, texture paths and average colours for add-on blocks."""
    terrain = {}
    rp_blocks = {}
    for pack in index.addon_packs("resource"):
        data = index.read_json(pack["prefix"] + "textures/terrain_texture.json") or {}
        for short_name, entry in (data.get("texture_data") or {}).items():
            textures = entry.get("textures") if isinstance(entry, dict) else entry
            if isinstance(textures, list):
                textures = textures[0] if textures else None
            if isinstance(textures, dict):
                textures = textures.get("path")
            if isinstance(textures, str):
                file_path = resolve_texture_file(index, pack["prefix"], textures)
                if file_path:
                    terrain[short_name] = file_path
        blocks_json = index.read_json(pack["prefix"] + "blocks.json") or {}
        for name, entry in blocks_json.items():
            if ":" in name and isinstance(entry, dict):
                rp_blocks[name] = entry

    color_cache = {}

    def texture_info(short_name):
        if not short_name or short_name not in terrain:
            return None
        path = terrain[short_name]
        if path not in color_cache:
            color_cache[path] = average_texture_color(index, path)
        result = color_cache[path]
        if result is None:
            return None
        return {"path": path, "color": result[0], "coverage": result[1]}

    blocks = {}
    for pack in index.addon_packs("behavior"):
        for path in index.files(pack, "blocks/"):
            if not path.endswith(".json"):
                continue
            data = index.read_json(path)
            block = (data or {}).get("minecraft:block")
            if not isinstance(block, dict):
                continue
            identifier = (block.get("description") or {}).get("identifier")
            if not identifier:
                continue
            components = dict(block.get("components") or {})
            for permutation in block.get("permutations") or []:
                for key, value in (permutation.get("components") or {}).items():
                    components.setdefault(key, value)
            geometry = components.get("minecraft:geometry")
            if isinstance(geometry, dict):
                geometry = geometry.get("identifier")
            collision = components.get("minecraft:collision_box", True)
            materials = components.get("minecraft:material_instances") or {}
            faces = {}
            render_method = ""
            for face, material in materials.items():
                if isinstance(material, str):
                    material = materials.get(material.lstrip("#"), {})
                if not isinstance(material, dict):
                    continue
                render_method = render_method or material.get("render_method", "")
                faces[face] = material.get("texture")
            rp_entry = rp_blocks.get(identifier)
            if not faces and rp_entry:
                textures = rp_entry.get("textures")
                if isinstance(textures, str):
                    faces["*"] = textures
                elif isinstance(textures, dict):
                    faces.update(textures)
            map_color = components.get("minecraft:map_color")
            if isinstance(map_color, dict):
                map_color = map_color.get("color")
            info = {
                "pack": pack["group"],
                "geometry": geometry or "minecraft:geometry.full_block",
                "collision": collision,
                "render_method": render_method,
                "map_color": map_color if isinstance(map_color, str) else None,
                "faces": {},
            }
            for face, short_name in faces.items():
                details = texture_info(short_name)
                if details:
                    info["faces"][face] = details
                elif short_name:
                    info["faces"][face] = {"missing": short_name}
            blocks[identifier] = info
    for identifier, entry in rp_blocks.items():
        if identifier in blocks:
            continue
        textures = entry.get("textures")
        faces = {"*": textures} if isinstance(textures, str) else (textures or {})
        info = {
            "pack": namespaces.get(identifier.split(":")[0]),
            "geometry": "minecraft:geometry.full_block",
            "collision": True,
            "render_method": "",
            "map_color": None,
            "faces": {},
        }
        for face, short_name in faces.items():
            details = texture_info(short_name)
            if details:
                info["faces"][face] = details
        blocks[identifier] = info
    return blocks


def read_custom_biomes(index):
    biomes = []
    for pack in index.packs:
        if pack["kind"] != "behavior" or pack["base"]:
            continue
        for path in index.files(pack, "biomes/"):
            data = index.read_json(path) if path.endswith(".json") else None
            biome = (data or {}).get("minecraft:biome")
            if not isinstance(biome, dict):
                continue
            identifier = (biome.get("description") or {}).get("identifier")
            if not identifier:
                continue
            components = biome.get("components") or {}
            targets = []
            for replacement in (components.get("minecraft:replace_biomes") or {}).get("replacements", []):
                targets.extend(target.split(":")[-1] for target in replacement.get("targets", []))
            climate = components.get("minecraft:climate") or {}
            builder = (components.get("minecraft:surface_builder") or {}).get("builder") or {}
            tags = (components.get("minecraft:tags") or {}).get("tags", [])
            biomes.append({
                "identifier": identifier,
                "pack": pack["group"],
                "pokemon": pack["pokemon"],
                "targets": targets,
                "temperature": climate.get("temperature"),
                "top": builder.get("top_material") if isinstance(builder.get("top_material"), str) else None,
                "tags": [tag for tag in tags if isinstance(tag, str)],
                "surface": [builder.get(name) for name in ("top_material", "mid_material", "sea_floor_material")
                            if isinstance(builder.get(name), str)],
            })
    biomes.sort(key=lambda item: item["identifier"])
    return biomes


def custom_biome_color(biome):
    name = biome["identifier"].split(":")[-1]
    palette = (
        (("volcan", "magma", "toxic", "wasteland"), "#6e3b2e"),
        (("snow", "tundra", "wintry", "auroral", "frost"), "#dbe8f0"),
        (("desert", "dune", "dryland", "steppe", "scrub"), "#d8b16a"),
        (("lavender",), "#a58ad6"), (("cherry", "snowblossom", "blossom"), "#efb3d6"),
        (("maple", "seasonal", "pumpkin", "orchard"), "#c76b2d"),
        (("redwood", "coniferous", "fir", "muskeg"), "#3b6b45"),
        (("rainforest", "tropic", "jungle", "fungal"), "#3f8f2a"),
        (("bayou", "bog", "wetland", "floodplain", "marsh", "moor"), "#4f6e45"),
        (("dead", "ominous", "spider"), "#6e6550"), (("mystic", "glowing", "crystal", "grotto"), "#5fb3b3"),
        (("crag", "jade", "highland", "rocky", "gravel"), "#8e968c"),
        (("savanna", "prairie", "field", "grassland", "pasture", "shrubland", "meadow"), "#a6bf63"),
        (("abyss", "reef", "sunken", "ocean"), "#24508f"),
    )
    for tokens, color in palette:
        if any(token in name for token in tokens):
            return color
    return "#6fa356"


# --------------------------------------------------------------------------- blocks

class BlockPalette:
    def __init__(self, custom_blocks, namespaces):
        self.custom_blocks = custom_blocks
        self.namespaces = namespaces
        self.keys = ["minecraft:void"]
        self.lookup = {"minecraft:void": 0}
        self.classes = [AIR]
        self.entries = [None]
        self._class_array = np.zeros(1, dtype=np.uint8)
        self.air = self.get("minecraft:air")
        self.water = self.get("minecraft:water")
        self.waterlogged = {}

    def get(self, key):
        gid = self.lookup.get(key)
        if gid is None:
            gid = len(self.keys)
            self.keys.append(key)
            self.lookup[key] = gid
            entry = self._describe(key)
            self.entries.append(entry)
            self.classes.append(entry["class"])
        return gid

    def waterlogged_of(self, gid):
        variant = self.waterlogged.get(gid)
        if variant is None:
            key = self.keys[gid]
            variant = self.get(key + "|w") if self.classes[gid] not in (WATER, AIR) else self.water
            self.waterlogged[gid] = variant
        return variant

    def class_array(self):
        if len(self._class_array) != len(self.classes):
            self._class_array = np.array(self.classes, dtype=np.uint8)
        return self._class_array

    def key_for(self, entry):
        name = entry.get("name", "minecraft:unknown")
        states = entry.get("states") or {}
        extras = []
        for state in LEGACY_BLOCK_STATES:
            if state in states:
                extras.append(f"{state}={states[state]}")
        if "_slab" in name and "double" not in name:
            half = states.get("minecraft:vertical_half")
            if half is None:
                half = "top" if states.get("top_slot_bit") else "bottom"
            if half == "top":
                extras.append("top")
        if name == "minecraft:snow_layer":
            extras.append(f"h{int(states.get('height', 0))}")
        return name + ("[" + ",".join(extras) + "]" if extras else "")

    def _describe(self, key):
        base_key = key.split("|", 1)[0]
        name = base_key.split("[", 1)[0]
        waterlogged = key.endswith("|w")
        lower = name.lower()
        namespace = lower.split(":", 1)[0]
        custom = self.custom_blocks.get(name)
        entry = {"key": key, "name": name, "class": SOLID, "shape": SHAPE_CUBE}
        if waterlogged:
            entry["wl"] = 1
        if namespace != "minecraft":
            entry["pack"] = (custom or {}).get("pack") or self.namespaces.get(namespace)

        if lower in ("minecraft:void", "minecraft:air", "minecraft:cave_air", "minecraft:void_air") or \
                any(token in lower for token in INVISIBLE_TOKENS):
            entry.update({"class": AIR, "shape": SHAPE_NONE})
            return entry
        if lower in ("minecraft:water", "minecraft:flowing_water", "minecraft:bubble_column"):
            entry.update({"class": WATER, "shape": SHAPE_WATER})
            return entry
        if lower in ("minecraft:lava", "minecraft:flowing_lava"):
            entry.update({"class": LAVA, "shape": SHAPE_LAVA})
            return entry

        path = lower.split(":", 1)[-1]
        if custom:
            faces = custom["faces"]
            if faces:
                colors = {face: info["color"] for face, info in faces.items() if "color" in info}
                paths = {face: info["path"] for face, info in faces.items() if "path" in info}
                if colors:
                    entry["colors"] = colors
                if paths:
                    entry["tex"] = paths
                coverage = min((info.get("coverage", 1) for info in faces.values() if "coverage" in info), default=1)
                entry["coverage"] = round(coverage, 2)
            if custom.get("map_color"):
                entry["map"] = custom["map_color"]
            textures_text = " ".join(
                str(info.get("path") or info.get("missing") or "") for info in faces.values()
            ).lower()
            if faces and all("missing" in info for info in faces.values()) and \
                    any(token in textures_text for token in ("none", "transparent", "empty", "invisible")):
                entry.update({"class": AIR, "shape": SHAPE_NONE})
                return entry
            if any(token in textures_text for token in ("/none", "transparent", "invisible", "/empty")):
                entry.update({"class": AIR, "shape": SHAPE_NONE})
                return entry

        if lower in NOT_DECOR_EXACT:
            pass
        elif any(token in path for token in FOLIAGE_TOKENS):
            entry.update({"class": FOLIAGE, "shape": SHAPE_LEAVES})
            return entry
        elif any(path.endswith(token) or token + "_" in path for token in LOG_TOKENS) and "stairs" not in path \
                and "slab" not in path and "fence" not in path and "door" not in path and "button" not in path \
                and "plate" not in path and "sign" not in path:
            entry.update({"class": LOG})
            return entry
        elif any(token in path for token in THIN_TOKENS):
            entry.update({"class": THIN, "shape": SHAPE_THIN})
            return entry

        geometry = (custom or {}).get("geometry", "minecraft:geometry.full_block") or ""
        no_collision = custom is not None and custom.get("collision") is False
        is_cube_geometry = geometry in ("minecraft:geometry.full_block", "")
        if lower not in NOT_DECOR_EXACT and not path.endswith(("_block", "_planks", "_bricks", "_stone")):
            if any(token in path for token in SKIP_DECOR_TOKENS):
                entry.update({"class": DECOR, "shape": SHAPE_NONE})
                return entry
            if any(token in path for token in PLANT_TOKENS) and (custom is None or not is_cube_geometry or no_collision):
                entry.update({"class": DECOR, "shape": SHAPE_CROSS})
                return entry
        if custom is not None and (no_collision or "cross" in geometry or "plant" in geometry):
            entry.update({"class": DECOR, "shape": SHAPE_CROSS})
            return entry

        if "_slab" in path and "double" not in path:
            entry["shape"] = SHAPE_SLAB_TOP if "[" in key and "top" in key.split("[", 1)[1] else SHAPE_SLAB_BOTTOM
        elif any(token in path for token in POST_TOKENS):
            entry["shape"] = SHAPE_POST
        elif any(token in path for token in GLASS_TOKENS) and "glass_pane" not in path and "packed" not in path \
                and "blue_ice" not in path:
            entry["shape"] = SHAPE_GLASS
        elif custom is not None and not is_cube_geometry:
            entry["shape"] = SHAPE_LEAVES if (custom.get("render_method") or "").startswith("alpha") else SHAPE_CUBE
        elif custom is not None and (custom.get("render_method") or "").startswith("alpha"):
            entry["shape"] = SHAPE_LEAVES
        return entry


def decode_storage(data, offset):
    header = data[offset]
    offset += 1
    bits = header >> 1
    if bits == 0:
        # A uniform storage has no index words and no palette size: one entry follows.
        indices = None
        count = 1
    else:
        per_word = 32 // bits
        words = -(-4096 // per_word)
        raw = np.frombuffer(data, dtype="<u4", count=words, offset=offset)
        offset += words * 4
        shifts = np.arange(per_word, dtype=np.uint32) * bits
        indices = ((raw[:, None] >> shifts) & np.uint32((1 << bits) - 1)).reshape(-1)[:4096]
        count = struct.unpack_from("<i", data, offset)[0]
        offset += 4
    entries = []
    for _ in range(count):
        start = offset
        _, offset = read_nbt(data, offset)
        entries.append(bytes(data[start:offset]))
    return indices, entries, offset


class ChunkReader:
    def __init__(self, db, palette):
        self.db = db
        self.palette = palette
        self.entry_cache = {}
        self.skipped_versions = collections.Counter()

    def _gid(self, raw_entry):
        gid = self.entry_cache.get(raw_entry)
        if gid is None:
            entry, _ = read_nbt(raw_entry)
            gid = self.palette.get(self.palette.key_for(entry))
            self.entry_cache[raw_entry] = gid
        return gid

    def _get(self, key):
        try:
            return self.db.get(key)
        except KeyError:
            return None

    def read_blocks(self, cx, cz):
        """Return (base_y, array[x, z, y]) of global block ids, or None."""
        prefix = struct.pack("<ii", cx, cz)
        sections = {}
        for section_y in range(-4, 20):
            value = self._get(prefix + bytes([0x2F, section_y & 0xFF]))
            if not value:
                continue
            version = value[0]
            if version not in (8, 9):
                self.skipped_versions[version] += 1
                continue
            layers = value[1]
            offset = 3 if version == 9 else 2
            block_ids = None
            water_mask = None
            for layer in range(layers):
                indices, entries, offset = decode_storage(value, offset)
                lookup = np.array([self._gid(entry) for entry in entries] or [self.palette.air], dtype=np.uint16)
                ids = np.full(4096, lookup[0], dtype=np.uint16) if indices is None else lookup[np.minimum(indices, len(lookup) - 1)]
                if layer == 0:
                    block_ids = ids
                elif layer == 1:
                    water_mask = self.palette.class_array()[ids] == WATER
            if block_ids is None:
                continue
            if water_mask is not None and water_mask.any():
                for gid in np.unique(block_ids[water_mask]):
                    target = self.palette.waterlogged_of(int(gid))
                    if target != gid:
                        block_ids[water_mask & (block_ids == gid)] = target
            sections[section_y] = block_ids.reshape(16, 16, 16)
        if not sections:
            return None
        low = min(sections)
        high = max(sections)
        blocks = np.full((16, 16, (high - low + 1) * 16), self.palette.air, dtype=np.uint16)
        for section_y, ids in sections.items():
            start = (section_y - low) * 16
            blocks[:, :, start:start + 16] = ids
        return low * 16, blocks

    def read_biomes(self, cx, cz):
        value = self._get(struct.pack("<ii", cx, cz) + b"\x2b")
        if not value or len(value) <= 512:
            return None
        data = value[512:]
        offset = 0
        sections = []
        previous = None
        while offset < len(data) and len(sections) < 24:
            header = data[offset]
            offset += 1
            if header == 0xFF:
                sections.append(previous)
                continue
            bits = header >> 1
            if bits == 0:
                indices = None
            else:
                per_word = 32 // bits
                words = -(-4096 // per_word)
                raw = np.frombuffer(data, dtype="<u4", count=words, offset=offset)
                offset += words * 4
                shifts = np.arange(per_word, dtype=np.uint32) * bits
                indices = ((raw[:, None] >> shifts) & np.uint32((1 << bits) - 1)).reshape(-1)[:4096]
            if bits == 0:
                count = 1
            else:
                count = struct.unpack_from("<i", data, offset)[0]
                offset += 4
            values = np.array(struct.unpack_from(f"<{count}i", data, offset), dtype=np.int32)
            offset += 4 * count
            ids = np.full(4096, values[0], dtype=np.int32) if indices is None else values[np.minimum(indices, count - 1)]
            previous = ids.reshape(16, 16, 16)
            sections.append(previous)
        if not sections or sections[0] is None:
            return None
        for position, section in enumerate(sections):
            if section is None:
                sections[position] = sections[position - 1]
        return np.concatenate(sections, axis=2)


def highest(mask):
    """Index of the highest True along the last axis, -1 if none."""
    any_true = mask.any(axis=2)
    top = mask.shape[2] - 1 - np.argmax(mask[:, :, ::-1], axis=2)
    return np.where(any_true, top, -1)


# --------------------------------------------------------------------------- world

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


def read_world_seed(archive):
    marker = b"\x04\x0a\x00RandomSeed"
    level_data = archive.read(f"{WORLD_PREFIX}level.dat")
    offset = level_data.find(marker)
    if offset < 0 or level_data.find(marker, offset + len(marker)) >= 0:
        raise ValueError("Tacho World 2 has no unique RandomSeed in level.dat.")
    return struct.unpack_from("<q", level_data, offset + len(marker))[0]


def scan_world(db):
    chunks = []
    starts = []
    block_entities = []
    villages = []
    for key, value in db.iterate():
        size = len(key)
        if size == 9 and key[8] == 0x2C:
            chunks.append(struct.unpack_from("<ii", key, 0))
        elif size == 9 and key[8] == 0x31:
            try:
                for entity in read_all_nbt(value):
                    block_entities.append(entity)
            except (ValueError, struct.error, IndexError):
                continue
        elif size in (17, 21) and key[size - 9] == 0x78:
            dimension = struct.unpack_from("<i", key, 8)[0] if size == 21 else 0
            if dimension == 0:
                start = parse_structure_start(value)
                if start:
                    starts.append(start)
        elif key.startswith(b"VILLAGE_Overworld_") and key.endswith(b"_INFO"):
            try:
                info, _ = read_nbt(value)
            except (ValueError, struct.error, IndexError):
                continue
            if all(name in info for name in ("X0", "X1", "Z0", "Z1")):
                villages.append(info)
    return chunks, starts, block_entities, villages


def parse_structure_start(value):
    try:
        numbers = struct.unpack_from("<9i", value, 0)
        offset = 36
        length, offset = read_varint(value, offset)
        identifier = value[offset:offset + length].decode("utf-8")
        offset += length
        pieces, offset = read_varint(value, offset)
    except (struct.error, UnicodeDecodeError, IndexError):
        return None
    if ":" not in identifier:
        return None
    x0, y0, z0, x1, y1, z1 = numbers[3:9]
    if x0 > x1 or z0 > z1:
        return None
    return {
        "id": identifier,
        "start": numbers[0:3],
        "box": [min(x0, x1), min(y0, y1), min(z0, z1), max(x0, x1), max(y0, y1), max(z0, z1)],
        "pieces": pieces,
    }


# --------------------------------------------------------------------------- structures

GENERIC_LOOT_PARTS = re.compile(
    r"^(loot_tables|chests?|loot|str|st|barrels?|entities|pots|eternal|better_structures|normal|good|"
    r"rare|common|uncommon|secret|heart|overworld|traps|floor\d*|common_barrel|uncommon_barrel|rare_chest|"
    r"[a-z]{1,2}|lv_ce|hb|cv|ob|mito|dungeon)$"
)


def loot_label(path):
    parts = path.replace(".json", "").split("/")
    meaningful = [part for part in parts if not GENERIC_LOOT_PARTS.match(part)]
    if not meaningful:
        return "Cofre"
    label = re.sub(r"(_loot|_chest|_barrel|_random)$", "", meaningful[-1])
    label = re.sub(r"^(mito_chest_|chest_)", "", label)
    return pretty_identifier(label)


def classify_loot(loot_table, loot_groups):
    path = loot_table.lower()
    if not path.endswith(".json"):
        path += ".json"
    for token, kind in VANILLA_LOOT_RULES:
        if token in path:
            return "minecraft", kind
    group = loot_groups.get(path)
    if group:
        return group, path
    return None, path


def assemble_structures(starts, villages, block_entities, index, namespaces, structure_groups, loot_groups):
    groups = index.groups
    structures = []

    def group_info(group_id):
        if group_id in (None, "minecraft"):
            return "minecraft", "Minecraft"
        group = groups.get(group_id)
        return group_id, group["name"] if group else group_id

    def is_pokemon(group_id):
        group = groups.get(group_id)
        return bool(group and group["pokemon"])

    # Jigsaw structures saved with their real bounding boxes.
    merged = []
    for start in sorted(starts, key=lambda item: item["id"]):
        namespace, path = start["id"].split(":", 1)
        group_id = structure_groups.get(start["id"]) or (None if namespace == "minecraft" else namespaces.get(namespace))
        if is_pokemon(group_id) or namespace in ("serp", "pokedrock"):
            continue
        base = re.sub(r"(_buffer|_top|_surface|_start|\d+|[-/])+$", "", path) or path
        box = start["box"]
        for other in merged:
            if other["group"] == group_id and other["base"] == base:
                ob = other["box"]
                if box[0] <= ob[3] + 8 and box[3] >= ob[0] - 8 and box[2] <= ob[5] + 8 and box[5] >= ob[2] - 8:
                    other["box"] = [min(ob[0], box[0]), min(ob[1], box[1]), min(ob[2], box[2]),
                                    max(ob[3], box[3]), max(ob[4], box[4]), max(ob[5], box[5])]
                    other["pieces"] += start["pieces"]
                    break
        else:
            merged.append({"group": group_id, "base": base, "id": start["id"], "box": list(box),
                           "pieces": start["pieces"], "start": start["start"]})

    for item in merged:
        namespace, path = item["id"].split(":", 1)
        group_id, pack_name = group_info(item["group"])
        kind = None
        if group_id == "minecraft":
            for token, (label, _icon) in VANILLA_STRUCTURE_NAMES.items():
                if path.startswith(token):
                    kind = token
                    name = label
                    break
        if kind is None:
            kind = f"{namespace}:{item['base']}"
            name = pretty_identifier(item["base"])
        box = item["box"]
        structures.append({
            "type": kind,
            "name": name,
            "pack": group_id,
            "packName": pack_name,
            "x": (box[0] + box[3]) // 2,
            "z": (box[2] + box[5]) // 2,
            "y": box[1],
            "box": box,
            "source": "estructura guardada",
            "detail": f"{item['pieces']} piezas" if item["pieces"] > 1 else "",
        })

    covered = [entry["box"] for entry in structures]
    for info in villages:
        box = [int(info["X0"]), int(info.get("Y0", 0)), int(info["Z0"]),
               int(info["X1"]), int(info.get("Y1", 0)), int(info["Z1"])]
        structures.append({
            "type": "village", "name": "Aldea", "pack": "minecraft", "packName": "Minecraft",
            "x": (box[0] + box[3]) // 2, "z": (box[2] + box[5]) // 2, "y": box[1], "box": box,
            "source": "aldea registrada", "detail": "",
        })
        covered.append(box)

    def inside_known(x, y, z, margin=6):
        for box in covered:
            if box[0] - margin <= x <= box[3] + margin and box[2] - margin <= z <= box[5] + margin:
                return True
        return False

    # Containers with unopened loot, spawners and bells reveal the remaining structures.
    detections = collections.defaultdict(list)
    for entity in block_entities:
        if not all(name in entity for name in ("x", "y", "z")):
            continue
        x, y, z = int(entity["x"]), int(entity["y"]), int(entity["z"])
        kind = None
        group_id = None
        label = None
        if isinstance(entity.get("LootTable"), str) and entity["LootTable"]:
            group_id, kind = classify_loot(entity["LootTable"], loot_groups)
            if group_id is None:
                continue
            if group_id != "minecraft":
                label = loot_label(kind)
                kind = f"{group_id}:{label.lower()}"
        elif entity.get("id") == "MobSpawner" and isinstance(entity.get("EntityIdentifier"), str):
            identifier = entity["EntityIdentifier"]
            if identifier in VANILLA_SPAWNER_RULES:
                group_id, kind = "minecraft", VANILLA_SPAWNER_RULES[identifier]
            elif ":" in identifier and not identifier.startswith("minecraft:"):
                group_id = namespaces.get(identifier.split(":")[0])
                if not group_id:
                    continue
                label = f"Spawner de {pretty_identifier(identifier).lower()}"
                kind = f"{group_id}:spawner"
            else:
                continue
        elif entity.get("id") == "Bell":
            group_id, kind = "minecraft", "village"
        else:
            continue
        if is_pokemon(group_id):
            continue
        if inside_known(x, y, z):
            continue
        detections[(group_id, kind)].append((x, y, z, label))

    for (group_id, kind), points in detections.items():
        clusters = []
        radius = 96 if kind in ("village", "mineshaft", "stronghold", "ancient_city") else 40
        for x, y, z, label in points:
            for cluster in clusters:
                if abs(cluster["x"] - x) <= radius and abs(cluster["z"] - z) <= radius:
                    cluster["points"].append((x, y, z))
                    cluster["x"] = sum(p[0] for p in cluster["points"]) / len(cluster["points"])
                    cluster["z"] = sum(p[2] for p in cluster["points"]) / len(cluster["points"])
                    break
            else:
                clusters.append({"x": x, "z": z, "points": [(x, y, z)], "label": label})
        group, pack_name = group_info(group_id)
        for cluster in clusters:
            xs = [p[0] for p in cluster["points"]]
            ys = [p[1] for p in cluster["points"]]
            zs = [p[2] for p in cluster["points"]]
            if group == "minecraft":
                name = VANILLA_STRUCTURE_NAMES.get(kind, (pretty_identifier(kind), ""))[0]
            else:
                name = cluster["label"] or pretty_identifier(kind)
            structures.append({
                "type": kind,
                "name": name,
                "pack": group,
                "packName": pack_name,
                "x": int(round(sum(xs) / len(xs))),
                "z": int(round(sum(zs) / len(zs))),
                "y": int(min(ys)),
                "box": [min(xs), min(ys), min(zs), max(xs), max(ys), max(zs)],
                "source": "cofres y spawners del mundo",
                "detail": f"{len(xs)} contenedores" if len(xs) > 1 else "",
            })
    structures.sort(key=lambda item: (item["pack"] != "minecraft", item["packName"], item["name"], item["x"], item["z"]))
    for position, item in enumerate(structures):
        item["id"] = position
    return structures


# --------------------------------------------------------------------------- main build

DISTINCTIVE_VANILLA_BLOCKS = {
    "minecraft:podzol", "minecraft:mud", "minecraft:mycelium", "minecraft:coarse_dirt", "minecraft:packed_ice",
    "minecraft:snow_layer", "minecraft:snow", "minecraft:ice", "minecraft:blue_ice", "minecraft:red_sand",
    "minecraft:terracotta", "minecraft:calcite", "minecraft:moss_block", "minecraft:pumpkin", "minecraft:clay",
    "minecraft:mangrove_leaves", "minecraft:cherry_leaves", "minecraft:jungle_leaves", "minecraft:acacia_leaves",
    "minecraft:dark_oak_leaves", "minecraft:azalea_leaves", "minecraft:flowering_azalea_leaves", "minecraft:magma",
    "minecraft:basalt", "minecraft:blackstone", "minecraft:tuff", "minecraft:mossy_cobblestone", "minecraft:sandstone",
    "minecraft:red_sandstone", "minecraft:smooth_basalt", "minecraft:obsidian", "minecraft:pale_oak_leaves",
    "minecraft:dripstone_block", "minecraft:powder_snow", "minecraft:melon_block", "minecraft:hay_block",
}


def load_feature_rules(index):
    """Return [(biome tags, blocks placed)] for every add-on feature rule."""
    features = {}
    reference = re.compile(r'"([a-z0-9_\-.]+:[a-z0-9_\-./]+)"')
    for pack in index.addon_packs("behavior"):
        for path in index.files(pack, "features/"):
            if not path.endswith(".json"):
                continue
            text = index.archive.read(path).decode("utf-8", "replace")
            match = re.search(r'"identifier"\s*:\s*"([^"]+)"', text)
            if match:
                features[match.group(1)] = text
    resolved = {}

    def blocks_of(feature_id, depth=0):
        if feature_id in resolved:
            return resolved[feature_id]
        resolved[feature_id] = set()
        found = set()
        if depth < 12:
            for name in reference.findall(features.get(feature_id, "")):
                if name == feature_id:
                    continue
                if name in features:
                    found |= blocks_of(name, depth + 1)
                elif not name.startswith(("minecraft:geometry", "minecraft:overworld")):
                    found.add(name)
        resolved[feature_id] = found
        return found

    rules = []
    for pack in index.addon_packs("behavior"):
        for path in index.files(pack, "feature_rules/"):
            data = index.read_json(path) if path.endswith(".json") else None
            rule = (data or {}).get("minecraft:feature_rules")
            if not isinstance(rule, dict):
                continue
            placed = (rule.get("description") or {}).get("places_feature")
            biome_filter = json.dumps((rule.get("conditions") or {}).get("minecraft:biome_filter") or {})
            tags = set(re.findall(r'"value"\s*:\s*"([^"]+)"', biome_filter))
            if placed and tags:
                rules.append((tags, blocks_of(placed)))
    return rules


def match_custom_biomes(custom_biomes, rules, biome_grid, top_block, palette, vanilla_name_by_id):
    """Assign each saved custom biome ID to a biome definition using what grew there."""
    custom_ids = sorted({int(value) for value in np.unique(biome_grid) if value >= 30000})
    if not custom_ids or not custom_biomes:
        return {}
    names = palette.keys
    total = len(custom_biomes)
    biome_tags = [set(biome["tags"]) | {biome["identifier"]} for biome in custom_biomes]
    # weight[b][block]: how strongly biome b is tied to a block (rules shared by many biomes count less).
    weights = [collections.Counter() for _ in custom_biomes]
    for rule_tags, rule_blocks in rules:
        matching = [position for position, tags in enumerate(biome_tags) if rule_tags & tags]
        if not matching:
            continue
        share = 1.0 / len(matching)
        for position in matching:
            for block in rule_blocks:
                weights[position][block] = max(weights[position][block], share)
    for position, biome in enumerate(custom_biomes):
        for block in biome.get("surface") or []:
            weights[position][block] = max(weights[position][block], 0.25)
    block_totals = collections.Counter()
    for counter in weights:
        for block, value in counter.items():
            block_totals[block] += value

    observed = {}
    sample = biome_grid[::2, ::2]
    sample_blocks = top_block[::2, ::2]
    for custom_id in custom_ids:
        mask = sample == custom_id
        ids, counts = np.unique(sample_blocks[mask], return_counts=True)
        distribution = collections.Counter()
        for gid, count in zip(ids, counts):
            if gid:
                distribution[names[int(gid)].split("[", 1)[0].split("|", 1)[0]] += int(count)
        observed[custom_id] = distribution

    neighbours = collections.defaultdict(collections.Counter)
    for shift in ((0, 6), (6, 0), (0, -6), (-6, 0)):
        moved = np.roll(sample, shift, axis=(0, 1))
        mask = (sample >= 30000) & (moved >= 0) & (moved < 30000)
        if mask.any():
            pairs, counts = np.unique(np.stack([sample[mask], moved[mask]], axis=1), axis=0, return_counts=True)
            for (custom_id, vanilla_id), count in zip(pairs, counts):
                neighbours[int(custom_id)][vanilla_name_by_id.get(int(vanilla_id))] += int(count)

    scores = np.zeros((len(custom_ids), total))
    for row, custom_id in enumerate(custom_ids):
        distribution = observed[custom_id]
        column_total = sum(distribution.values()) or 1
        neighbour_total = sum(neighbours[custom_id].values()) or 1
        for column in range(total):
            score = 0.0
            for block, count in distribution.items():
                if block.startswith("minecraft:") and block not in DISTINCTIVE_VANILLA_BLOCKS:
                    continue
                weight = weights[column].get(block)
                if weight:
                    score += count / column_total * weight / block_totals[block]
            targets = set(custom_biomes[column]["targets"])
            if targets:
                score += 0.25 * sum(count for name, count in neighbours[custom_id].items() if name in targets) / neighbour_total
            scores[row, column] = score

    assignment = {}
    used_rows = set()
    used_columns = set()
    order = np.dstack(np.unravel_index(np.argsort(-scores, axis=None), scores.shape))[0]
    for row, column in order:
        if row in used_rows or column in used_columns:
            continue
        best_other = max((scores[row, other] for other in range(total) if other != column), default=0)
        assignment[custom_ids[row]] = {
            "position": int(column),
            "score": float(scores[row, column]),
            "confident": bool(scores[row, column] >= 0.1 and scores[row, column] >= best_other * 1.25),
            "alternatives": [custom_biomes[int(other)]["identifier"] for other in np.argsort(-scores[row])[:3]],
        }
        used_rows.add(row)
        used_columns.add(column)
        if len(used_rows) == len(custom_ids):
            break
    return assignment


def build(archive_path, output_dir):
    logging.info("Reading packs…")
    archive = zipfile.ZipFile(archive_path)
    index = PackIndex(archive)
    seed = read_world_seed(archive)
    namespaces, structure_groups, loot_groups = build_addon_index(index)
    custom_blocks = build_custom_blocks(index, namespaces)
    custom_biomes = read_custom_biomes(index)
    feature_rules = load_feature_rules(index)
    logging.info("  %d add-on blocks, %d custom biomes, namespaces: %s",
                 len(custom_blocks), len(custom_biomes), ", ".join(sorted(namespaces)))

    with tempfile.TemporaryDirectory(prefix="tacho-world2-") as temp_dir:
        logging.info("Extracting world…")
        world_path = extract_world(archive_path, Path(temp_dir))
        db = leveldb.LevelDB(str(world_path / "db"))
        try:
            result = build_from_db(db, index, namespaces, structure_groups, loot_groups,
                                   custom_blocks, custom_biomes, feature_rules, output_dir)
        finally:
            db.close()

    world = {
        "world": {
            "name": WORLD_NAME,
            "edition": "Bedrock",
            "dimension": "minecraft:overworld",
            "seed": str(seed),
        },
        **result,
        "textures": TEXTURE_REPO,
        "packs": index.display_packs(),
    }
    world["addons"] = [pack for pack in world["packs"] if pack["category"] == "addon"]
    (output_dir / "world.json").write_text(json.dumps(world, ensure_ascii=False, separators=(",", ":")) + "\n",
                                           encoding="utf-8")
    logging.info("Wrote %s (%.0f KiB)", output_dir / "world.json", (output_dir / "world.json").stat().st_size / 1024)


def build_from_db(db, index, namespaces, structure_groups, loot_groups, custom_blocks, custom_biomes,
                  feature_rules, output_dir):
    logging.info("Scanning keys…")
    chunks, starts, block_entities, villages = scan_world(db)
    if not chunks:
        raise ValueError("Tacho World 2 has no Overworld chunks.")
    logging.info("  %d chunks, %d saved structures, %d block entities, %d villages",
                 len(chunks), len(starts), len(block_entities), len(villages))
    chunk_set = set(chunks)
    min_cx = min(cx for cx, _ in chunks)
    max_cx = max(cx for cx, _ in chunks)
    min_cz = min(cz for _, cz in chunks)
    max_cz = max(cz for _, cz in chunks)
    width = (max_cx - min_cx + 1) * 16
    depth = (max_cz - min_cz + 1) * 16
    origin_x = min_cx * 16
    origin_z = min_cz * 16

    palette = BlockPalette(custom_blocks, namespaces)
    reader = ChunkReader(db, palette)
    top_block = np.zeros((depth, width), dtype=np.uint16)
    heights = np.zeros((depth, width), dtype=np.int16)
    water = np.zeros((depth, width), dtype=np.uint8)
    biomes = np.full((depth, width), -1, dtype=np.int32)
    ground = np.full((depth, width), np.iinfo(np.int16).min, dtype=np.int16)
    ceiling = np.full((depth, width), np.iinfo(np.int16).min, dtype=np.int16)

    logging.info("Pass 1: surface of every column…")
    present_chunks = []
    for number, (cx, cz) in enumerate(sorted(chunks)):
        result = reader.read_blocks(cx, cz)
        if result is None:
            continue
        base_y, blocks = result
        classes = palette.class_array()[blocks]
        top_mask = (classes != AIR) & (classes != DECOR)
        top_index = highest(top_mask)
        if (top_index < 0).all():
            continue
        floor_index = highest((classes != AIR) & (classes != DECOR) & (classes != WATER))
        ground_index = highest(classes == SOLID)
        ceiling_index = highest(classes != AIR)
        xs, zs = np.meshgrid(np.arange(16), np.arange(16), indexing="ij")
        safe_top = np.maximum(top_index, 0)
        top_ids = blocks[xs, zs, safe_top]
        is_water_top = (palette.class_array()[top_ids] == WATER) & (top_index >= 0)
        floor_ids = blocks[xs, zs, np.maximum(floor_index, 0)]
        map_ids = np.where(is_water_top & (floor_index >= 0), floor_ids, top_ids)
        water_depth = np.where(is_water_top, np.where(floor_index >= 0, top_index - floor_index, top_index + 1), 0)
        map_ids = np.where(top_index >= 0, map_ids, 0)

        gx = (cx - min_cx) * 16
        gz = (cz - min_cz) * 16
        top_block[gz:gz + 16, gx:gx + 16] = map_ids.T
        heights[gz:gz + 16, gx:gx + 16] = (top_index + base_y).T
        water[gz:gz + 16, gx:gx + 16] = np.clip(water_depth, 0, 255).T
        ground[gz:gz + 16, gx:gx + 16] = np.where(ground_index >= 0, ground_index + base_y,
                                                  np.where(floor_index >= 0, floor_index + base_y, top_index + base_y)).T
        ceiling[gz:gz + 16, gx:gx + 16] = (ceiling_index + base_y).T

        biome_data = reader.read_biomes(cx, cz)
        if biome_data is not None:
            biome_y = np.clip(top_index + base_y - MIN_Y, 0, biome_data.shape[2] - 1)
            biomes[gz:gz + 16, gx:gx + 16] = biome_data[xs, zs, biome_y].T
        present_chunks.append((cx, cz))
        if number % 5000 == 0:
            logging.info("  %d / %d chunks", number, len(chunks))
    if reader.skipped_versions:
        logging.warning("  Skipped sub-chunks with unsupported versions: %s", dict(reader.skipped_versions))

    # ----- biomes
    vanilla_name_by_id = {key: value[0] for key, value in VANILLA_BIOMES.items()}
    matches = match_custom_biomes(custom_biomes, feature_rules, biomes, top_block, palette, vanilla_name_by_id)
    logging.info("  Custom biomes matched: %d confident of %d",
                 sum(1 for item in matches.values() if item["confident"]), len(matches))
    biome_ids = [int(value) for value in np.unique(biomes) if value >= 0]
    biome_legend = []
    biome_index = {}
    for biome_id in biome_ids:
        if biome_id in VANILLA_BIOMES:
            key, label, color = VANILLA_BIOMES[biome_id]
            entry = {"id": biome_id, "key": f"minecraft:{key}", "name": label, "color": color, "pack": "minecraft"}
        elif biome_id in matches and not custom_biomes[matches[biome_id]["position"]]["pokemon"]:
            match = matches[biome_id]
            info = custom_biomes[match["position"]]
            entry = {"id": biome_id, "key": info["identifier"], "name": pretty_identifier(info["identifier"]),
                     "color": custom_biome_color(info), "pack": info["pack"]}
            if not match["confident"]:
                entry["uncertain"] = True
                entry["name"] = f"{pretty_identifier(info['identifier'])} (probable)"
        else:
            entry = {"id": biome_id, "key": f"unknown:{biome_id}",
                     "name": f"Bioma {biome_id}" if biome_id < 30000 else f"Bioma de add-on {biome_id}",
                     "color": "#8a8f7a" if biome_id < 30000 else "#7aa07a",
                     "pack": "minecraft" if biome_id < 30000 else None}
        biome_index[biome_id] = len(biome_legend) + 1
        biome_legend.append(entry)
    biome_plane = np.zeros(biomes.shape, dtype=np.uint8)
    for biome_id, position in biome_index.items():
        biome_plane[biomes == biome_id] = position
    for entry in biome_legend:
        position = biome_index[entry["id"]]
        mask = biome_plane[::16, ::16] == position
        count = int(np.count_nonzero(biome_plane == position))
        entry["columns"] = count
        zs, xs = np.nonzero(mask)
        samples = []
        for z, x in zip(zs[:: max(1, len(zs) // 400)], xs[:: max(1, len(xs) // 400)]):
            wx, wz = int(x * 16 + origin_x + 8), int(z * 16 + origin_z + 8)
            if all(abs(wx - sx) > 160 or abs(wz - sz) > 160 for sx, sz in samples):
                samples.append((wx, wz))
            if len(samples) >= 24:
                break
        entry["samples"] = samples
        if entry.get("pack") and entry["pack"] not in ("minecraft", None):
            group = index.groups.get(entry["pack"])
            entry["packName"] = group["name"] if group else entry["pack"]

    # ----- surface tiles
    logging.info("Writing surface tiles…")
    surface_dir = output_dir / "surface"
    if surface_dir.exists():
        shutil.rmtree(surface_dir)
    tiles = {}
    total_bytes = 0
    for level in range(SURFACE_LEVELS):
        step = 1 << level
        span = SURFACE_TILE * step
        level_tiles = []
        tx0 = math.floor(origin_x / span)
        tx1 = math.floor((origin_x + width - 1) / span)
        tz0 = math.floor(origin_z / span)
        tz1 = math.floor((origin_z + depth - 1) / span)
        for tz in range(tz0, tz1 + 1):
            for tx in range(tx0, tx1 + 1):
                sample = np.arange(SURFACE_TILE) * step + step // 2
                gx = tx * span + sample - origin_x
                gz = tz * span + sample - origin_z
                valid_x = (gx >= 0) & (gx < width)
                valid_z = (gz >= 0) & (gz < depth)
                if not valid_x.any() or not valid_z.any():
                    continue
                gxc = np.clip(gx, 0, width - 1)
                gzc = np.clip(gz, 0, depth - 1)
                mask = valid_z[:, None] & valid_x[None, :]
                block_tile = np.where(mask, top_block[np.ix_(gzc, gxc)], 0).astype("<u2")
                if not block_tile.any():
                    continue
                height_tile = np.where(mask, heights[np.ix_(gzc, gxc)], 0).astype("<i2")
                water_tile = np.where(mask, water[np.ix_(gzc, gxc)], 0).astype(np.uint8)
                biome_tile = np.where(mask, biome_plane[np.ix_(gzc, gxc)], 0).astype(np.uint8)
                payload = zlib.compress(block_tile.tobytes() + height_tile.tobytes() +
                                        water_tile.tobytes() + biome_tile.tobytes(), 9)
                path = surface_dir / str(level) / f"{tx}_{tz}.bin"
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(payload)
                total_bytes += len(payload)
                level_tiles.append([tx, tz])
        tiles[str(level)] = level_tiles
    logging.info("  %d tiles, %.1f MiB", sum(len(value) for value in tiles.values()), total_bytes / 2 ** 20)

    # ----- voxel regions
    logging.info("Pass 2: 3D blocks near the surface…")
    voxel_dir = output_dir / "voxels"
    if voxel_dir.exists():
        shutil.rmtree(voxel_dir)
    voxel_dir.mkdir(parents=True)
    regions = collections.defaultdict(list)
    for cx, cz in present_chunks:
        regions[(cx // VOXEL_REGION, cz // VOXEL_REGION)].append((cx, cz))
    voxel_bytes = 0
    used_gids = set()
    region_list = []
    for (rx, rz), members in sorted(regions.items()):
        parts = [b"TVX1", struct.pack("<H", len(members))]
        for cx, cz in sorted(members):
            result = reader.read_blocks(cx, cz)
            if result is None:
                continue
            base_y, blocks = result
            gx = (cx - min_cx) * 16
            gz = (cz - min_cz) * 16
            window = ground[max(gz - 1, 0):gz + 17, max(gx - 1, 0):gx + 17]
            valid = window[window > np.iinfo(np.int16).min]
            y_low = int(valid.min()) - 1 if valid.size else base_y
            y_high = int(ceiling[gz:gz + 16, gx:gx + 16].max())
            y_low = max(y_low, base_y)
            y_high = min(y_high, base_y + blocks.shape[2] - 1)
            if y_high < y_low:
                y_high = y_low
            if y_high - y_low + 1 > MAX_VOXEL_LAYERS:
                y_low = y_high - MAX_VOXEL_LAYERS + 1
            section = blocks[:, :, y_low - base_y:y_high - base_y + 1]
            ordered = np.ascontiguousarray(section.transpose(2, 1, 0))
            unique, inverse = np.unique(ordered, return_inverse=True)
            used_gids.update(int(value) for value in unique)
            data = inverse.astype(np.uint8 if len(unique) <= 256 else "<u2")
            parts.append(struct.pack("<iihHH", cx, cz, y_low, y_high - y_low + 1, len(unique)))
            parts.append(unique.astype("<u2").tobytes())
            parts.append(data.tobytes())
        payload = zlib.compress(b"".join(parts), 9)
        (voxel_dir / f"{rx}_{rz}.bin").write_bytes(payload)
        voxel_bytes += len(payload)
        region_list.append([rx, rz])
    logging.info("  %d regions, %.1f MiB", len(region_list), voxel_bytes / 2 ** 20)

    structures = assemble_structures(starts, villages, block_entities, index, namespaces,
                                     structure_groups, loot_groups)
    logging.info("  %d structures (%d from add-ons)", len(structures),
                 sum(1 for item in structures if item["pack"] != "minecraft"))

    blocks_out = []
    for gid, entry in enumerate(palette.entries):
        if entry is None:
            blocks_out.append({"key": "minecraft:void", "name": "minecraft:void", "class": AIR, "shape": SHAPE_NONE})
            continue
        item = {key: value for key, value in entry.items() if value is not None}
        if item.get("pack"):
            group = index.groups.get(item["pack"])
            item["packName"] = group["name"] if group else item["pack"]
        blocks_out.append(item)

    present_bitmap = np.zeros(((max_cz - min_cz + 1), (max_cx - min_cx + 1)), dtype=np.uint8)
    for cx, cz in present_chunks:
        present_bitmap[cz - min_cz, cx - min_cx] = 1
    return {
        "map": {
            "chunkOrigin": {"x": min_cx, "z": min_cz},
            "chunkWidth": max_cx - min_cx + 1,
            "chunkHeight": max_cz - min_cz + 1,
            "chunkCount": len(chunks),
            "chunks": base64.b64encode(np.packbits(present_bitmap.reshape(-1)).tobytes()).decode("ascii"),
            "surfaceMinY": int(heights[top_block > 0].min()),
            "surfaceMaxY": int(heights[top_block > 0].max()),
            "tileSize": SURFACE_TILE,
            "levels": SURFACE_LEVELS,
            "tiles": tiles,
            "voxelRegion": VOXEL_REGION,
            "voxelRegions": region_list,
        },
        "blocks": blocks_out,
        "biomes": biome_legend,
        "structures": structures,
        "classes": {"air": AIR, "solid": SOLID, "water": WATER, "lava": LAVA, "decor": DECOR,
                    "thin": THIN, "foliage": FOLIAGE, "log": LOG},
    }


def main():
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("archive", type=Path, help="Path to the exported Bedrock server ZIP")
    parser.add_argument("--output", type=Path, default=Path(__file__).resolve().parents[1] / "data",
                        help="Output folder (defaults to data/)")
    args = parser.parse_args()
    if not args.archive.is_file():
        parser.error(f"Archive not found: {args.archive}")
    args.output.mkdir(parents=True, exist_ok=True)
    build(args.archive, args.output)


if __name__ == "__main__":
    main()
