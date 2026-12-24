/// <reference types="@mapeditor/tiled-api" />

/**
 * Tiled MCP Pro - Tiled extension (single file)
 *
 * Install: copy this file into Tiled's extensions folder
 * (Edit > Preferences > Plugins > Open extensions folder) and restart Tiled.
 *
 * Architecture:
 *   AI client <-stdio-> MCP server (Node.js, HTTP on 127.0.0.1:6520-6524) <-HTTP-> this extension
 *
 * The extension long-polls the MCP server with XMLHttpRequest, executes the
 * JSON-RPC commands it receives through the Tiled scripting API and POSTs
 * the results back. See "HTTP Communication" near the end of this file.
 */

/* global tiled, Process, TextFile, FileInfo, File, Qt, __filename,
          TileMap, TileLayer, ObjectGroup, GroupLayer, ImageLayer,
          Tileset, Tile, MapObject, WangSet, Image */

(function() {

// CRITICAL: __filename is deleted after module evaluation.
// Must capture at top level immediately.
var EXTENSION_VERSION = "1.1.2";

var EXTENSION_FILE = (typeof __filename !== "undefined") ? __filename : "";
var EXTENSION_DIR = (function() {
  if (!EXTENSION_FILE) return "";
  var lastSlash = Math.max(EXTENSION_FILE.lastIndexOf("/"), EXTENSION_FILE.lastIndexOf("\\"));
  return EXTENSION_FILE.substring(0, lastSlash);
})();

// ══════════════════════════════════════════════════════════════════════════
// CommandRouter
// ══════════════════════════════════════════════════════════════════════════

function CommandRouter() {
  this.handlers = {};
}

CommandRouter.prototype.register = function(commands) {
  for (var key in commands) {
    if (Object.prototype.hasOwnProperty.call(commands, key)) {
      this.handlers[key] = commands[key];
    }
  }
};

CommandRouter.prototype.execute = function(method, params) {
  var handler = this.handlers[method];
  if (!handler) {
    throw new Error("Method not found: " + method);
  }
  return handler(params || {});
};

CommandRouter.prototype.getMethodList = function() {
  return Object.keys(this.handlers);
};

CommandRouter.prototype.hasMethod = function(method) {
  return Object.prototype.hasOwnProperty.call(this.handlers, method);
};

// ══════════════════════════════════════════════════════════════════════════
// Shared Helpers
// ══════════════════════════════════════════════════════════════════════════

// Things the caller must know although the command worked. processCommand
// adds them to the answer as `warnings`.
var _warnings = [];

function warn(text) {
  if (_warnings.indexOf(text) < 0) _warnings.push(text);
}

// What was read from files during the current command; emptied before the next one.
var _fileCache = {};

function readCached(path) {
  if (!_fileCache[path]) {
    var entry = { text: "" };
    try {
      var file = new TextFile(path, TextFile.ReadOnly);
      entry.text = file.readAll();
      file.close();
    } catch (e) {
      // no file, or not readable
    }
    _fileCache[path] = entry;
  }
  return _fileCache[path];
}

// Name of the tileset changed by the last edit (tilesets have their own undo
// history), or null when the last edit was to the map.
var _lastTilesetEdit = null;

function tilesetEdited(ts) {
  _lastTilesetEdit = { name: ts.name, map: tiled.activeAsset };
}

function requireMap() {
  var asset = tiled.activeAsset;
  if (!asset || !asset.isTileMap) {
    if (asset && asset.isTileset) {
      throw new Error("The active document is a tileset, not a map. Use set_active_map to switch to a map");
    }
    throw new Error("No map is currently open in Tiled. Use open_map or create_map first");
  }
  return asset;
}

// ── Enum <-> name helpers ────────────────────────────────────────────────

var ORIENTATION_NAMES = {};
ORIENTATION_NAMES[TileMap.Orthogonal] = "orthogonal";
ORIENTATION_NAMES[TileMap.Isometric] = "isometric";
ORIENTATION_NAMES[TileMap.Staggered] = "staggered";
ORIENTATION_NAMES[TileMap.Hexagonal] = "hexagonal";
if (TileMap.Oblique !== undefined) ORIENTATION_NAMES[TileMap.Oblique] = "oblique";

function orientationValue(name) {
  var values = {
    orthogonal: TileMap.Orthogonal,
    isometric: TileMap.Isometric,
    staggered: TileMap.Staggered,
    hexagonal: TileMap.Hexagonal,
    oblique: TileMap.Oblique
  };
  var v = values[String(name || "").toLowerCase()];
  if (v === undefined) {
    throw new Error("Invalid orientation: " + name +
      ". Use orthogonal, isometric, staggered, hexagonal" + (TileMap.Oblique !== undefined ? " or oblique" : ""));
  }
  return v;
}

var RENDER_ORDER_NAMES = {};
RENDER_ORDER_NAMES[TileMap.RightDown] = "right-down";
RENDER_ORDER_NAMES[TileMap.RightUp] = "right-up";
RENDER_ORDER_NAMES[TileMap.LeftDown] = "left-down";
RENDER_ORDER_NAMES[TileMap.LeftUp] = "left-up";

var SHAPE_NAMES = {};
SHAPE_NAMES[MapObject.Rectangle] = "rectangle";
SHAPE_NAMES[MapObject.Polygon] = "polygon";
SHAPE_NAMES[MapObject.Polyline] = "polyline";
SHAPE_NAMES[MapObject.Ellipse] = "ellipse";
SHAPE_NAMES[MapObject.Text] = "text";
SHAPE_NAMES[MapObject.Point] = "point";
if (MapObject.Capsule !== undefined) SHAPE_NAMES[MapObject.Capsule] = "capsule";

function shapeValue(name) {
  var values = {
    rectangle: MapObject.Rectangle,
    polygon: MapObject.Polygon,
    polyline: MapObject.Polyline,
    ellipse: MapObject.Ellipse,
    text: MapObject.Text,
    point: MapObject.Point,
    capsule: MapObject.Capsule
  };
  var v = values[String(name || "rectangle").toLowerCase()];
  if (v === undefined) {
    throw new Error("Invalid shape: " + name +
      ". Use rectangle, ellipse, point, polygon, polyline, text" + (MapObject.Capsule !== undefined ? " or capsule" : ""));
  }
  return v;
}

var WANG_TYPE_NAMES = {};
WANG_TYPE_NAMES[WangSet.Corner] = "corner";
WANG_TYPE_NAMES[WangSet.Edge] = "edge";
WANG_TYPE_NAMES[WangSet.Mixed] = "mixed";

function wangTypeName(type) {
  var n = WANG_TYPE_NAMES[type];
  return n !== undefined ? n : String(type);
}

// ── Values / paths ───────────────────────────────────────────────────────

/** Convert property values (colors, file paths, object refs, classes) to JSON. */
function plainValue(v, depth) {
  depth = depth || 0;
  if (v === null || v === undefined) return null;
  var t = typeof v;
  if (t === "string" || t === "number" || t === "boolean") return v;
  if (depth > 8) return String(v);
  if (Array.isArray(v)) {
    return v.map(function (x) { return plainValue(x, depth + 1); });
  }
  if (t === "object") {
    if (v.url !== undefined && v.localFile !== undefined) return { type: "file", path: v.localFile || String(v.url) };
    // Object reference: an ObjectRef {id}, or the referenced MapObject itself
    // when it lives in the same map.
    if (isQObject(v)) {
      if (v.shape !== undefined && v.id !== undefined) return { type: "object", id: v.id, name: v.name || "" };
      return String(v);
    }
    if (v.id !== undefined && Object.keys(v).length === 1) return { type: "object", id: v.id };
    if (v.typeName !== undefined && v.value !== undefined) {
      var typed = { type: v.typeName, value: plainValue(v.value, depth + 1) };
      var enumType = projectType(v.typeName);
      if (enumType && enumType.type === "enum" && !enumType.valuesAsFlags && enumType.values[v.value] !== undefined) {
        typed.name = enumType.values[v.value];
      }
      return typed;
    }
    var out = {};
    var keys = Object.keys(v);
    if (keys.length === 0) return String(v);
    for (var i = 0; i < keys.length; i++) out[keys[i]] = plainValue(v[keys[i]], depth + 1);
    return out;
  }
  return String(v);
}

/** Tiled API wrappers (MapObject, Layer, Tileset, ...) expose objectName. */
function isQObject(v) {
  return v !== null && typeof v === "object" && "objectName" in v;
}

/**
 * Run `fn` inside an undo macro and re-throw anything it throws (Tiled's
 * macro() swallows exceptions from the callback).
 */
function runMacro(asset, label, fn) {
  var error = null;
  var result;
  _lastTilesetEdit = null;
  if (asset.isTileset) tilesetEdited(asset);
  asset.macro(label, function () {
    try {
      result = fn();
    } catch (e) {
      error = e;
    }
  });
  if (error) throw error;
  return result;
}

function propertiesToPlain(props) {
  var out = {};
  if (!props) return out;
  for (var key in props) {
    if (Object.prototype.hasOwnProperty.call(props, key)) out[key] = plainValue(props[key]);
  }
  return out;
}

/** A path with forward slashes and without links; the case is kept. */
function plainPath(p) {
  if (!p) return "";
  var s = String(p).replace(/\\/g, "/");
  if (typeof FileInfo !== "undefined") {
    if (FileInfo.cleanPath) s = FileInfo.cleanPath(s);
    // Empty for a file that does not exist.
    if (FileInfo.canonicalPath) s = FileInfo.canonicalPath(s) || s;
  }
  return s;
}

/** Windows: whether two paths that differ in case only are one file. A folder can be set to tell such names apart. */
function sameButForCase(a, b) {
  var partsA = a.split("/"), partsB = b.split("/");
  // The drive, or the server and its share, never tell case apart.
  for (var i = a.indexOf("//") === 0 ? 4 : 1; i < partsA.length; i++) {
    if (partsA[i] === partsB[i]) continue;
    // Both names must lead to the one entry that the folder has for them; it may be spelled in a third way.
    var found = File.directoryEntries(partsA.slice(0, i).join("/") + "/", File.AllEntries | File.Hidden | File.System)
      .filter(function (name) { return name.toLowerCase() === partsA[i].toLowerCase(); });
    if (found.length !== 1 || !File.exists(partsA.slice(0, i + 1).join("/")) || !File.exists(partsB.slice(0, i + 1).join("/"))) return false;
  }
  return true;
}

/**
 * Whether two paths lead to the same file. On Windows canonicalPath does not
 * follow junctions and SUBST drives, so with equal file names look whether a
 * file made in one folder shows up in the other.
 */
function sameFile(a, b) {
  a = plainPath(a);
  b = plainPath(b);
  if (a === b) return true;
  if (tiled.platform !== "windows") return false;
  if (a.toLowerCase() === b.toLowerCase()) return sameButForCase(a, b);
  var nameA = a.split("/").pop(), nameB = b.split("/").pop();
  if (!nameA || nameA.toLowerCase() !== nameB.toLowerCase() || !File.exists(a) || !File.exists(b)) return false;
  var mark = "tiled-mcp-pro-" + Date.now() + "-" + Math.floor(Math.random() * 1e9) + ".tmp";
  var made = a.slice(0, -nameA.length) + mark;
  try {
    var file = new TextFile(made, TextFile.WriteOnly);
    file.commit();
    // Names that differ in case are one file only where the folder ignores case.
    return File.exists(b.slice(0, -nameB.length) + (nameA === nameB ? mark : mark.toUpperCase()));
  } catch (e) {
    return false; // folder not writable
  } finally {
    try {
      if (File.exists(made)) File.remove(made);
    } catch (e) {
      // still in use, e.g. by a virus scanner
    }
  }
}

function findOpenAsset(path) {
  var assets = tiled.openAssets;
  for (var i = 0; i < assets.length; i++) {
    if (plainPath(assets[i].fileName) === plainPath(path)) return assets[i];
  }
  for (var j = 0; j < assets.length; j++) {
    if (assets[j].fileName && sameFile(assets[j].fileName, path)) return assets[j];
  }
  return null;
}

/** Unsaved changes, including those in embedded tilesets (Tiled keeps them apart). */
function isModified(asset) {
  if (asset.modified) return true;
  if (!asset.isTileMap) return false;
  return asset.tilesets.some(function (ts) { return !ts.fileName && ts.modified; });
}

/** Refuse to write over a file that is open in another tab with unsaved changes. */
function checkNotOpenModified(filePath, except) {
  var open = findOpenAsset(filePath);
  if (open && open !== except && isModified(open)) {
    throw new Error(filePath + " is open in Tiled with unsaved changes. Save or close it first, or use another path");
  }
}

/** Files that the map refers to but that do not exist. */
function missingFiles(map) {
  var missing = [];
  function check(path, category, owner) {
    if (path && !File.exists(path)) {
      missing.push({ path: path, category: category, message: owner + " refers to a missing file: " + path });
    }
  }
  map.tilesets.forEach(function (ts) {
    if (ts.fileName && !File.exists(ts.fileName)) {
      check(ts.fileName, "missing_tileset", "Tileset '" + ts.name + "'");
    } else if (!ts.isCollection) {
      check(ts.imageFileName, "missing_image", "Tileset '" + ts.name + "'");
    } else {
      ts.tiles.slice(0, 2000).forEach(function (tile) {
        check(tile.imageFileName, "missing_image", "Tile " + tile.id + " of tileset '" + ts.name + "'");
      });
    }
  });
  eachLayer(map, function (layer) {
    if (layer.isImageLayer) check(layer.imageFileName, "missing_image", "Image layer '" + layer.name + "'");
  });
  return missing;
}

/** Custom types named in a file that the open project does not define. */
function unknownTypes(path) {
  if (!path || !File.exists(path)) return [];
  var text = "";
  try {
    var file = new TextFile(path, TextFile.ReadOnly);
    text = file.readAll();
    file.close();
  } catch (e) {
    return [];
  }
  var names = [], re = /propertytype"?[=:]\s*"([^"]+)"/g, match;
  while ((match = re.exec(text))) if (names.indexOf(match[1]) < 0) names.push(match[1]);
  return names.filter(function (name) { return !projectType(name); });
}

/** Tiled drops the names of types it does not know, and saving then drops them from the file. */
function warnUnknownTypes(asset) {
  var names = unknownTypes(asset.fileName);
  if (asset.isTileMap) asset.tilesets.forEach(function (ts) {
    unknownTypes(ts.fileName).forEach(function (name) { if (names.indexOf(name) < 0) names.push(name); });
  });
  if (names.length) {
    warn("Custom types not defined in the open project: " + names.join(", ") +
      ". Saving now would remove them from the file. Before saving, have the right project opened in Tiled (File > Open File or Project) and open this file again");
  }
}

/** Run save() for an asset and say which custom types the written file has lost. */
function saveKeepingTypes(asset, target, save) {
  var before = unknownTypes(asset.fileName);
  save();
  if (!before.length) return;
  var after = unknownTypes(target);
  var lost = before.filter(function (name) { return after.indexOf(name) < 0; });
  if (lost.length) {
    warn("These custom types are no longer in " + target + ", because the open project does not define them: " +
      lost.join(", ") + ". Their values were kept as plain values. Restore the file from a backup to get the types back");
  }
}

function saveAsset(asset, hint) {
  saveKeepingTypes(asset, asset.fileName, function () {
    if (!asset.save()) throw new Error("Saving " + asset.fileName + " failed" + (hint || ""));
  });
}

function warnMissingFiles(asset) {
  if (!asset || !asset.isTileMap) return;
  var missing = missingFiles(asset);
  if (missing.length) {
    warn("Missing files: " + missing.slice(0, 10).map(function (m) { return m.path; }).join(", ") +
      (missing.length > 10 ? " and " + (missing.length - 10) + " more" : "") +
      ". Their tiles or images cannot be shown or placed until the paths are fixed");
  }
}

// ── Cells ────────────────────────────────────────────────────────────────

function inMap(map, x, y) {
  return map.infinite || (x >= 0 && y >= 0 && x < map.width && y < map.height);
}

/** Cells to visit in a tile layer: the map, or on infinite maps the area that holds tiles. */
function layerBounds(map, layer) {
  if (!map.infinite) return { x: 0, y: 0, width: map.width, height: map.height };
  var r = layer.region().boundingRect;
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}

function unionBounds(a, b) {
  if (!a.width || !a.height) return b;
  if (!b.width || !b.height) return a;
  var x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return {
    x: x, y: y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y
  };
}

/** Call fn(x, y) for every non-empty cell of a tile layer. */
function eachTile(map, layer, fn) {
  // Tiles of an infinite map can lie far apart, so visit only the filled parts.
  var rects = map.infinite ? layer.region().rects : [layerBounds(map, layer)];
  rects.forEach(function (b) {
    for (var y = b.y; y < b.y + b.height; y++) {
      for (var x = b.x; x < b.x + b.width; x++) {
        var cell = layer.cellAt(x, y);
        if (cell && cell.tileId !== -1) fn(x, y, cell);
      }
    }
  });
}

/** Refuse to go through every cell of an area that would block Tiled for minutes. */
function checkArea(map, area) {
  if (map.infinite && area.width * area.height > 4000000) {
    throw new Error("The tiles are spread over " + area.width + "x" + area.height + " cells of this infinite map, too many to go through");
  }
  return area;
}

function countTiles(map) {
  var n = 0;
  eachLayer(map, function (layer) {
    if (layer.isTileLayer) layer.region().rects.forEach(function (r) { n += r.width * r.height; });
  });
  return n;
}

/** Tell the caller about cells outside the map; refuse when nothing is inside. */
function checkCellsInside(map, inside, total) {
  if (inside === total) return;
  var size = map.width + "x" + map.height;
  if (inside === 0) throw new Error("All " + total + " cells are outside the map (" + size + "); nothing was changed");
  warn((total - inside) + " of " + total + " cells are outside the map (" + size + ") and were skipped");
}

/** Part of a rectangle that lies inside the map. */
function clipToMap(map, x, y, width, height) {
  if (map.infinite) return { x: x, y: y, width: width, height: height };
  var x0 = Math.max(0, x), y0 = Math.max(0, y);
  var w = Math.max(0, Math.min(map.width, x + width) - x0);
  var h = Math.max(0, Math.min(map.height, y + height) - y0);
  checkCellsInside(map, w * h, width * height);
  return { x: x0, y: y0, width: w, height: h };
}

/** Identity of the tile at a cell: tileset, id and flip flags ("" when empty). */
function cellKey(layer, x, y) {
  var tile = layer.tileAt(x, y);
  if (!tile) {
    var cell = layer.cellAt(x, y);
    return cell && cell.tileId !== -1 ? "?#" + cell.tileId : "";
  }
  return tile.tileset.name + "#" + tile.id + "#" + layer.flagsAt(x, y);
}

/** Make sure the folder for `filePath` exists. */
function ensureParentDir(filePath) {
  var s = String(filePath).replace(/\\/g, "/");
  var slash = s.lastIndexOf("/");
  if (slash > 0) {
    var dir = s.substring(0, slash);
    if (!File.exists(dir)) File.makePath(dir);
  }
}

/** Write `map` to `filePath` in the format matching the extension (or `formatName`). */
function writeMapFile(map, filePath, formatName) {
  var format = formatName ? tiled.mapFormat(formatName) : tiled.mapFormatForFile(filePath);
  if (!format) {
    throw new Error("No map format for " + (formatName ? "'" + formatName + "'" : filePath) +
      ". Available: " + tiled.mapFormats.join(", "));
  }
  if (!format.canWrite) throw new Error("Map format '" + (formatName || filePath) + "' cannot write");
  ensureParentDir(filePath);
  var error = format.write(map, filePath);
  if (error) throw new Error("Failed to write " + filePath + ": " + error);
  return format;
}

/** Set a pixel from "#rrggbb" / "#aarrggbb" strings or numeric ARGB values. */
function setImagePixel(img, x, y, color) {
  if (typeof color === "number") img.setPixel(x, y, color);
  else img.setPixelColor(x, y, String(color));
}

function saveImage(img, outputPath) {
  ensureParentDir(outputPath);
  if (!img.save(outputPath)) throw new Error("Failed to save image to " + outputPath);
}

function loadImage(path) {
  if (!File.exists(path)) throw new Error("Image file not found: " + path);
  var img = new Image(path);
  if (!img || img.width === 0) throw new Error("Failed to load image: " + path);
  return img;
}

/** Name of the Wang color at 1-based `index`. */
function wangColorName(ws, index) {
  try {
    return ws.colorName(index);
  } catch (e) {
    return "";
  }
}

function requireWangSet(tileset, name) {
  var ws = findWangSet(tileset, name);
  if (!ws) {
    var names = tileset.wangSets.map(function (w) { return w.name; });
    throw new Error("Terrain set not found: " + name + " in tileset " + tileset.name +
      (names.length ? ". Available: " + names.join(", ") : " (it has no terrain sets)"));
  }
  return ws;
}

/** Call fn(layer, path) for every layer, group children included. */
function eachLayer(map, fn) {
  function walk(parent, prefix) {
    for (var i = 0; i < parent.layerCount; i++) {
      var layer = parent.layerAt(i);
      fn(layer, prefix + layer.name);
      if (layer.isGroupLayer) walk(layer, prefix + layer.name + "/");
    }
  }
  walk(map, "");
}

/**
 * Layers that `name` can mean, best first: the one of that name outside the
 * groups, then those of that name inside groups, then those with that path.
 */
function layersFor(map, name) {
  var root = [], inGroup = [], byPath = [];
  eachLayer(map, function (layer, path) {
    if (layer.name === name) (path === name ? root : inGroup).push({ layer: layer, path: path });
    else if (path === name) byPath.push({ layer: layer, path: path });
  });
  return root.concat(inGroup, byPath);
}

/** Layer by name, or by path ("Group/Layer"). */
function findLayer(map, name) {
  var found = layersFor(map, name)[0];
  return found ? found.layer : null;
}

/** "'Floor' in 'G'", which a path alone does not say when names contain slashes. */
function layerPlace(found) {
  if (found.path === found.layer.name) return "'" + found.layer.name + "' outside the groups";
  var group = found.path.substring(0, found.path.length - found.layer.name.length - 1);
  return "'" + found.layer.name + "' in " + (group ? "'" + group + "'" : "a group without a name");
}

function warnSameName(map, name) {
  var found = layersFor(map, name);
  if (found.length < 2) return;
  // Paths can change with the call that this warning is for, so none is named here.
  var names = {}, firstAt = {};
  eachLayer(map, function (layer, path) {
    names["$" + layer.name] = true;
    if (!firstAt["$" + path]) firstAt["$" + path] = layer;
  });
  var byPath = found.slice(1).some(function (f) { return !names["$" + f.path] && firstAt["$" + f.path] === f.layer; });
  warn("'" + name + "' can mean " + found.length + " layers (" + found.slice(0, 5).map(layerPlace).join(", ") +
    (found.length > 5 ? ", ..." : "") + "); used " + layerPlace(found[0]) + ". " + (byPath
      ? "Address a layer inside a group by its path, such as 'Group/Layer', or rename one"
      : "Rename one to tell them apart"));
}

/** Say how to address a layer whose new name also means another layer. */
function warnNameTaken(map, layer) {
  if (layersFor(map, layer.name).length < 2) return;
  var path;
  eachLayer(map, function (l, p) { if (l === layer) path = p; });
  warn("'" + layer.name + "' already means another layer. " + (path !== layer.name && findLayer(map, path) === layer
    ? "Address this one as '" + path + "'"
    : "Tools that take a layer name use only one of them; rename one"));
}

function findLayerIndex(map, name) {
  for (var i = 0; i < map.layerCount; i++) {
    if (map.layerAt(i).name === name) return i;
  }
  return -1;
}

function layerNames(map) {
  var names = [];
  function walk(parent) {
    for (var i = 0; i < parent.layerCount; i++) {
      var l = parent.layerAt(i);
      names.push(l.name);
      if (l.isGroupLayer) walk(l);
    }
  }
  walk(map);
  return names;
}

function layerNotFound(map, name) {
  return new Error("Layer not found: " + name + ". Layers: " + (layerNames(map).join(", ") || "(none)"));
}

function requireLayer(map, name) {
  if (!name) throw new Error("layer name is required");
  var layer = findLayer(map, name);
  if (!layer) throw layerNotFound(map, name);
  warnSameName(map, name);
  return layer;
}

/** Parent (map or group layer) that directly contains `layer`. */
function findParentOf(map, layer) {
  function search(parent) {
    for (var i = 0; i < parent.layerCount; i++) {
      var l = parent.layerAt(i);
      if (l === layer) return parent;
      if (l.isGroupLayer) {
        var found = search(l);
        if (found) return found;
      }
    }
    return null;
  }
  return search(map);
}

function indexInParent(parent, layer) {
  for (var i = 0; i < parent.layerCount; i++) {
    if (parent.layerAt(i) === layer) return i;
  }
  return -1;
}

/**
 * Insert a new layer. `parentName` selects a group layer (default: map root);
 * `aboveName` places it directly above that sibling (default: on top).
 */
function insertNewLayer(map, layer, parentName, aboveName) {
  var parent = map;
  if (parentName) {
    parent = requireLayer(map, parentName);
    if (!parent.isGroupLayer) throw new Error("Parent layer is not a group layer: " + parentName);
  }
  if (aboveName) {
    var sibling = requireLayer(map, aboveName);
    var siblingParent = findParentOf(map, sibling);
    if (siblingParent !== parent && parentName) {
      throw new Error("Layer '" + aboveName + "' is not inside group '" + parentName + "'");
    }
    parent = siblingParent;
    parent.insertLayerAt(indexInParent(parent, sibling) + 1, layer);
  } else {
    parent.addLayer(layer);
  }
}

function requireTileLayer(map, name) {
  var layer = requireLayer(map, name);
  if (!layer.isTileLayer) throw new Error("Layer is not a tile layer: " + name);
  return layer;
}

function requireObjectLayer(map, name) {
  var layer = requireLayer(map, name);
  if (!layer.isObjectLayer) throw new Error("Layer is not an object layer: " + name);
  return layer;
}

function findTileset(map, name) {
  for (var i = 0; i < map.tilesets.length; i++) {
    if (map.tilesets[i].name === name) return map.tilesets[i];
  }
  return null;
}

function requireTileset(map, name) {
  if (!name) throw new Error("tileset name is required");
  var ts = findTileset(map, name);
  if (!ts) {
    var names = map.tilesets.map(function (t) { return t.name; });
    throw new Error("Tileset not found: " + name + ". Tilesets in this map: " + (names.join(", ") || "(none)"));
  }
  var sameName = map.tilesets.filter(function (t) { return t.name === name; }).length;
  if (sameName > 1) {
    warn("There are " + sameName + " tilesets named '" + name + "'; used the first (" +
      (ts.fileName || "embedded") + ")");
  }
  return ts;
}

function getTileFromTileset(tileset, tileId) {
  if (tileId === undefined || tileId === null) throw new Error("tile_id is required");
  var tile = null;
  try { tile = tileset.tile(tileId); } catch (e) { tile = null; }
  if (!tile) throw new Error("Tile ID " + tileId + " not found in tileset " + tileset.name);
  return tile;
}

function findObjectById(layer, id) {
  var objects = layer.objects;
  for (var i = 0; i < objects.length; i++) {
    if (objects[i].id === id) return objects[i];
  }
  return null;
}

function findObjectByName(layer, name) {
  var objects = layer.objects;
  for (var i = 0; i < objects.length; i++) {
    if (objects[i].name === name) return objects[i];
  }
  return null;
}

function findWangSet(tileset, name) {
  var sets = tileset.wangSets;
  for (var i = 0; i < sets.length; i++) {
    if (sets[i].name === name) return sets[i];
  }
  return null;
}

function describeLayer(layer, index) {
  var info = {
    index: index,
    name: layer.name,
    visible: layer.visible,
    locked: layer.locked,
    opacity: layer.opacity,
    offset: { x: layer.offset.x, y: layer.offset.y }
  };

  if (layer.className) info.className = layer.className;

  if (layer.isTileLayer) {
    info.type = "tilelayer";
    info.width = layer.width;
    info.height = layer.height;
  } else if (layer.isObjectLayer) {
    info.type = "objectgroup";
    info.objectCount = layer.objectCount;
  } else if (layer.isGroupLayer) {
    info.type = "group";
    info.childCount = layer.layerCount;
  } else if (layer.isImageLayer) {
    info.type = "imagelayer";
    info.imageFileName = layer.imageFileName || null;
  } else {
    info.type = "unknown";
  }

  if (layer.parallaxFactor && (layer.parallaxFactor.x !== 1 || layer.parallaxFactor.y !== 1)) {
    info.parallaxFactor = { x: layer.parallaxFactor.x, y: layer.parallaxFactor.y };
  }
  if (layer.tintColor) {
    var tint = layer.tintColor.toString();
    if (tint.toLowerCase() !== "#ffffff" && tint.toLowerCase() !== "#ffffffff") info.tintColor = tint;
  }

  return info;
}

function describeObject(obj) {
  var info = {
    id: obj.id,
    name: obj.name,
    className: obj.className || "",
    shape: SHAPE_NAMES[obj.shape] || String(obj.shape),
    x: obj.x,
    y: obj.y,
    width: obj.width,
    height: obj.height,
    rotation: obj.rotation,
    visible: obj.visible
  };

  if (obj.shape === MapObject.Polygon || obj.shape === MapObject.Polyline) {
    if (obj.polygon) {
      info.polygon = obj.polygon.map(function (p) {
        return { x: p.x, y: p.y };
      });
    }
  }

  if (obj.shape === MapObject.Text) {
    info.text = obj.text;
    info.wordWrap = obj.wordWrap;
    info.textColor = obj.textColor ? obj.textColor.toString() : null;
  }

  if (obj.tile) {
    info.tileId = obj.tile.id;
    info.tileset = obj.tile.tileset ? obj.tile.tileset.name : null;
    if (obj.tileFlippedHorizontally) info.tileFlippedHorizontally = true;
    if (obj.tileFlippedVertically) info.tileFlippedVertically = true;
  }

  return info;
}

function describeTileset(ts) {
  return {
    name: ts.name,
    fileName: ts.fileName || null,
    tileWidth: ts.tileWidth,
    tileHeight: ts.tileHeight,
    tileCount: ts.tileCount,
    columnCount: ts.columnCount,
    spacing: ts.tileSpacing,
    margin: ts.margin,
    imageWidth: ts.imageWidth,
    imageHeight: ts.imageHeight,
    image: ts.imageFileName || null,
    isCollection: ts.isCollection,
    terrainSetCount: ts.wangSets.length
  };
}

function describeWangSet(ws) {
  var info = {
    name: ws.name,
    type: wangTypeName(ws.type),
    colorCount: ws.colorCount
  };

  var colors = [];
  for (var i = 1; i <= ws.colorCount; i++) {
    colors.push({ index: i, name: wangColorName(ws, i) });
  }
  info.colors = colors;

  return info;
}

/**
 * Resolve a property target element.
 * Supports: "map", "layer:<name>", "object:<layer>:<id>", "tile:<tileset>:<id>",
 * "tileset:<name>", or a bare layer name.
 */
function resolveTarget(map, params) {
  var target = params.target;
  if (!target) throw new Error("target is required");

  if (target === "map") {
    return map;
  }

  if (target.indexOf("layer:") === 0) {
    return requireLayer(map, target.substring(6));
  }

  if (target.indexOf("tileset:") === 0) {
    return requireTileset(map, target.substring(8));
  }

  if (target.indexOf("object:") === 0) {
    var rest = target.substring(7);
    var sep = rest.lastIndexOf(":");
    if (sep < 0) throw new Error("object target format: object:<layer>:<id>");
    var objLayerName = rest.substring(0, sep);
    var objId = parseInt(rest.substring(sep + 1), 10);
    var objLayer = requireObjectLayer(map, objLayerName);
    var obj = findObjectById(objLayer, objId);
    if (!obj) throw new Error("Object not found: id=" + objId + " in layer " + objLayerName);
    return obj;
  }

  if (target.indexOf("tile:") === 0) {
    var tileRest = target.substring(5);
    var tsep = tileRest.lastIndexOf(":");
    if (tsep < 0) throw new Error("tile target format: tile:<tileset>:<id>");
    var ts = requireTileset(map, tileRest.substring(0, tsep));
    return getTileFromTileset(ts, parseInt(tileRest.substring(tsep + 1), 10));
  }

  // Try as a layer name directly (convenience)
  if (findLayer(map, target)) return requireLayer(map, target);

  throw new Error(
    "Invalid target: " + target +
    ". Use: 'map', 'layer:<name>', 'tileset:<name>', 'object:<layer>:<id>', 'tile:<tileset>:<id>'"
  );
}

// ── Custom property types ────────────────────────────────────────────────

/** Custom type (enum or class) of the open project, by name. */
function projectType(name) {
  try {
    var entry = readCached(tiled.project.fileName || tiled.projectFilePath);
    if (!entry.types) entry.types = JSON.parse(entry.text).propertyTypes || [];
    for (var i = 0; i < entry.types.length; i++) if (entry.types[i].name === name) return entry.types[i];
  } catch (e) {
    // no project, or not readable
  }
  return null;
}

function toBool(value) {
  if (typeof value !== "string") return !!value;
  var v = value.trim().toLowerCase();
  if (v === "true" || v === "yes" || v === "on" || v === "1") return true;
  if (v === "false" || v === "no" || v === "off" || v === "0") return false;
  return null;
}

function toColor(value) {
  var s = String(value).trim();
  var color = tiled.color(s);
  var valid = s === "" || /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(s) ||
    s.toLowerCase() === "black" || color.toString() !== "#000000";
  return valid ? color : null;
}

function toNumber(value) {
  if (typeof value === "string" && value.trim() === "") return NaN;
  return Number(value);
}

// Property types in maps and tilesets as Tiled would write them now:
// [{ asset, dir, items }]. Emptied together with _fileCache.
var _written = [];

/** Let Tiled write a map or tileset to a temporary file: { dir, text }. */
function writeTemporary(asset) {
  // Formats that Tiled always has; JSON is a plugin that can be switched off.
  var format = asset.isTileset ? tiled.tilesetFormat("tsx") : tiled.mapFormat("tmx");
  var env = new Process();
  var dirs = ["TEMP", "TMP"].map(function (name) { return env.getEnv(name); });
  if (tiled.platform === "windows") dirs.push(env.getEnv("TMPDIR"));
  else dirs = [env.getEnv("TMPDIR")].concat(dirs, "/tmp", "/var/tmp");
  var problem = "no temporary folder";
  for (var i = 0; i < dirs.length; i++) {
    if (!dirs[i]) continue;
    var dir = dirs[i].replace(/\\/g, "/").replace(/\/$/, "");
    var path = dir + "/tiled-mcp-pro-" + Date.now() + "-" + Math.floor(Math.random() * 1e9) + ".tmp";
    try {
      var error = format.write(asset, path);
      if (error) throw new Error(error);
      var file = new TextFile(path, TextFile.ReadOnly);
      var text = file.readAll();
      file.close();
      return { dir: dir, text: text };
    } catch (e) {
      problem = e.message || String(e);
    } finally {
      try {
        if (File.exists(path)) File.remove(path);
      } catch (e2) {
        // still in use, e.g. by a virus scanner
      }
    }
  }
  throw new Error(problem);
}

/**
 * Types of all custom properties in a TMX, TSX or TX file:
 * { "map" | "layer<id>" | "object<id>" | "tileset<n>" | "tile<n>/<id>" | "template": { types: { $name: type }, template } }
 */
function typesInXml(text) {
  function unescaped(value) {
    return value.replace(/&#(\d+);/g, function (_, n) { return String.fromCharCode(n); }).replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
  }
  function attributes(tag) {
    var all = {}, one = /\s([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g, m;
    while ((m = one.exec(tag))) all[m[1]] = unescaped(m[2] === undefined ? m[3] : m[2]);
    return all;
  }

  // Template files may be edited by hand.
  text = text.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, "");
  // Tile and image data can be large and holds no properties.
  var parts = [], at = 0, from;
  while ((from = text.indexOf("<data", at)) >= 0) {
    parts.push(text.substring(at, from));
    at = text.indexOf(">", from) + 1;
    if (!at) throw new Error("incomplete file");
    if (text.charAt(at - 2) === "/") continue; // <data encoding="csv"/>: an empty layer of an infinite map
    at = text.indexOf("</data>", at);
    at = at < 0 ? text.length : at + 7;
  }
  parts.push(text.substring(at));
  text = parts.join("");

  var items = {}, open = [], tilesets = 0;
  var tags = /<(\/?)([\w:-]+)((?:[^>"']|"[^"]*"|'[^']*')*)>/g, m;
  while ((m = tags.exec(text))) {
    if (m[1]) {
      open.pop();
      continue;
    }
    var tag = m[2], has = attributes(m[3]), parent = open[open.length - 1] || {}, element = { tag: tag, parent: parent, types: {} }, key = "";
    if (tag === "property") {
      parent.parent.types["$" + has.name] = has.type || "string";
    } else if (tag === "map") {
      key = "map";
    } else if (tag === "tileset") {
      element.n = tilesets++;
      key = "tileset" + element.n;
    } else if (tag === "tile" && parent.tag === "tileset") {
      key = "tile" + parent.n + "/" + has.id;
    } else if (/^(layer|objectgroup|imagelayer|group)$/.test(tag) && parent.tag !== "tile") {
      key = "layer" + has.id;
    } else if (tag === "object" && parent.tag === "template") {
      key = "template";
    } else if (tag === "object" && (parent.parent || {}).tag !== "tile") { // not a collision shape
      key = "object" + has.id;
      element.template = has.template;
    }
    if (key) items[key] = element;
    if (!/\/$/.test(m[3])) open.push(element);
  }
  return items;
}

/** What Tiled would write now for the asset that holds the element; with `known` only when already looked up. */
function writtenFor(map, element, known) {
  var ts = element.isTileset ? element : element.tileset;
  var asset = ts && ts.fileName ? ts : map;
  var entry = null;
  for (var i = 0; i < _written.length && !entry; i++) if (_written[i].asset === asset) entry = _written[i];
  if (!entry && known) return null;
  if (!entry) {
    entry = { asset: asset };
    _written.push(entry);
    try {
      var written = writeTemporary(asset);
      entry.dir = written.dir;
      entry.items = typesInXml(written.text);
    } catch (e) {
      entry.error = e; // do not write a large asset again for each property
    }
  }
  if (entry.error && !known) throw entry.error;
  return entry.error ? null : entry;
}

function writtenKey(map, element) {
  if (element.isTileMap) return "map";
  var ts = element.isTileset ? element : element.tileset;
  if (ts) {
    var n = ts.fileName ? 0 : map.tilesets.indexOf(ts);
    return ts === element ? "tileset" + n : "tile" + n + "/" + element.id;
  }
  return (isLayer(element) ? "layer" : "object") + element.id;
}

function setNumber(map, element, name, value, type) {
  if (type === "float") element.setFloatProperty(name, value);
  else element.setProperty(name, value);
  var written = writtenFor(map, element, true);
  if (!written) return;
  var key = writtenKey(map, element);
  if (!written.items[key]) written.items[key] = { types: {} };
  written.items[key].types["$" + name] = type;
}

function isLayer(element) {
  return !!(element.isTileLayer || element.isObjectLayer || element.isGroupLayer || element.isImageLayer);
}

/**
 * "int" or "float" for a whole-number property. The scripting API returns 2
 * for both int 2 and float 2, a file tells them apart.
 */
function numberType(map, element, name) {
  if (element.property(name) === undefined) return inheritedNumberType(map, element, name);
  var reason = "";
  try {
    var item = writtenFor(map, element).items[writtenKey(map, element)];
    if (item && item.types["$" + name]) return item.types["$" + name];
  } catch (e) {
    reason = " (" + (e.message || e) + ")";
  }
  throw new Error("Cannot tell whether property '" + name + "' is an int or a float" + reason + ". Pass type");
}

/** The same for a value that comes from the template, tile or class of the element, in this order. */
function inheritedNumberType(map, element, name) {
  var isObject = !element.isTileMap && !element.isTileset && !element.tileset && !isLayer(element);
  function known(type) { return type === "int" || type === "float" ? type : null; }

  var inTemplate = isObject && element.id ? templatePropertyType(map, element, name) : undefined;
  if (known(inTemplate)) return inTemplate;

  var tile = isObject && element.tile, type = null;
  if (tile && tile.property(name) !== undefined) {
    if (inTemplate === undefined) return numberType(map, tile, name);
    try {
      type = known(numberType(map, tile, name));
    } catch (e) {
      // not known either
    }
  } else {
    var cls = projectType(element.className || (tile && tile.className));
    var member = ((cls && cls.members) || []).filter(function (m) { return m.name === name; })[0];
    type = known(member && member.type);
    if (type && inTemplate === undefined) return type;
  }
  type = type || "int";
  warn("Property '" + name + "' was inherited, and it is not known for certain whether as int or float; took it for " + type +
    ". Pass type to choose");
  return type;
}

/** Types in the object of a JSON template; older files keep them in "propertytypes". */
function typesInJsonTemplate(text) {
  var object = JSON.parse(text).object, types = {}, list = object.properties || [];
  if (Array.isArray(list)) list.forEach(function (p) { types["$" + p.name] = p.type || "string"; });
  else Object.keys(list).forEach(function (name) { types["$" + name] = (object.propertytypes || {})[name] || "string"; });
  return types;
}

/** Type in the template of an object; undefined when the template does not set it, null when that is not known. */
function templatePropertyType(map, object, name) {
  try {
    var written = writtenFor(map, object);
    var item = written.items[writtenKey(map, object)];
    if (!item || !item.template) return undefined;
    var path = /^([a-z]:|\/)/i.test(item.template) ? item.template : FileInfo.cleanPath(written.dir + "/" + item.template);
    var entry = readCached(path);
    if (!entry.template) {
      entry.template = {}; // stays without types when the file cannot be read
      entry.template.types = /^\s*\{/.test(entry.text) ? typesInJsonTemplate(entry.text) : typesInXml(entry.text).template.types;
    }
    return entry.template.types ? entry.template.types["$" + name] : null;
  } catch (e) {
    return null;
  }
}

/** The type `name` already has on the element ("" when it is new). */
function existingType(map, element, name) {
  var cur = element.property(name);
  if (cur === undefined) cur = element.resolvedProperty(name);
  if (cur === undefined || cur === null) return "";
  if (typeof cur === "boolean") return "bool";
  if (typeof cur === "string") return "string";
  if (typeof cur === "number") {
    return cur !== Math.floor(cur) ? "float" : numberType(map, element, name);
  }
  if (cur.typeName !== undefined) return "custom:" + cur.typeName;
  if (cur.localFile !== undefined) return "file";
  if (isQObject(cur) || cur.id !== undefined) return "object";
  return String(cur).charAt(0) === "#" ? "color" : "";
}

/** An enum or class value of a project type. */
function customValue(typeName, name, value) {
  var type = projectType(typeName);
  if (type && type.type === "enum") {
    var wanted = type.valuesAsFlags ? String(value).split(",") : [value];
    wanted.forEach(function (v) {
      var known = typeof value === "number"
        ? value >= 0 && value === Math.floor(value) &&
          value < (type.valuesAsFlags ? Math.pow(2, type.values.length) : type.values.length)
        : type.values.indexOf(String(v)) >= 0 || (type.valuesAsFlags && v === "");
      if (!known) {
        throw new Error("'" + v + "' is not a value of the enum " + typeName + " of property '" + name +
          "'. Use one of: " + type.values.join(", "));
      }
    });
    return tiled.propertyValue(typeName, value);
  }
  throw new Error("Property '" + name + "' is a " + typeName + " value, which this tool cannot edit. " +
    "Change it in Tiled, or pass type: \"string\" to replace it with plain text");
}

/**
 * Check a value and return a function that sets it, so that several can be
 * checked before the first is set. type: string, int, float, bool, color,
 * file or object; without it an existing property keeps its type.
 */
function propertySetter(map, element, name, value, type) {
  function fail(what) {
    throw new Error("Property '" + name + "': " + JSON.stringify(value) + " is not a valid " + what);
  }
  function plain(v) {
    return function () { element.setProperty(name, v); };
  }

  if (!type) {
    var old = existingType(map, element, name);
    if (old.indexOf("custom:") === 0) return plain(customValue(old.substring(7), name, value));
    var n = toNumber(value);
    var fits = old === "string" || old === "file" ||
      (old === "int" && n === Math.floor(n)) || (old === "float" && isFinite(n)) ||
      (old === "bool" && typeof value !== "number" && toBool(value) !== null) ||
      (old === "color" && typeof value === "string" && toColor(value) !== null) ||
      (old === "object" && n === Math.floor(n));
    if (old && !fits) {
      warn("Property '" + name + "' was of type " + old + "; " + JSON.stringify(value) +
        " changed its type. Pass type to choose one");
    } else if (old === "string" && typeof value !== "string") {
      warn("Property '" + name + "' is text and stays text. Pass type to change that");
    }
    if (!old || !fits) {
      if (typeof value !== "number") return plain(value);
      return function () { setNumber(map, element, name, value, value === Math.floor(value) ? "int" : "float"); };
    }
    type = old;
  }

  switch (String(type).toLowerCase()) {
    case "string":
      return plain(String(value));
    case "int":
      var i = Math.round(toNumber(value));
      if (!(i >= -2147483648 && i <= 2147483647)) fail("int (whole number from -2147483648 to 2147483647)");
      return function () { setNumber(map, element, name, i, "int"); };
    case "float":
      var f = toNumber(value);
      if (!isFinite(f)) fail("float");
      return function () { setNumber(map, element, name, f, "float"); };
    case "bool":
      var b = toBool(value);
      if (b === null) fail("bool; use true or false");
      return plain(b);
    case "color":
      var color = toColor(value);
      if (color === null) fail("color; use '#rrggbb' or '#aarrggbb'");
      return function () { element.setColorProperty(name, color); };
    case "file":
      return plain(tiled.filePath(String(value)));
    case "object":
      var id = toNumber(value);
      if (!(id >= 0) || id !== Math.floor(id)) fail("object id");
      if (id > 0) {
        var found = false;
        eachLayer(map, function (l) { if (l.isObjectLayer && findObjectById(l, id)) found = true; });
        if (!found) warn("Property '" + name + "' refers to object " + id + ", which is not in this map");
      }
      return plain(tiled.objectRef(id));
    default:
      throw new Error("Unknown property type: " + type + ". Use string, int, float, bool, color, file or object");
  }
}

// ── Undo ─────────────────────────────────────────────────────────────────

/** Everything about a map as text; null when it is too large to look at quickly. */
function mapState(map) {
  var parts = [map.width, map.height, map.tileWidth, map.tileHeight, map.orientation, map.renderOrder,
    map.infinite, map.className, String(map.backgroundColor), JSON.stringify(propertiesToPlain(map.properties())),
    map.tilesets.map(function (ts) { return ts.name + "|" + ts.fileName; }).join()];
  var size = 0;
  eachLayer(map, function (layer, path) {
    parts.push(path, JSON.stringify(describeLayer(layer, 0)), JSON.stringify(propertiesToPlain(layer.properties())));
    if (layer.isTileLayer) {
      var b = layerBounds(map, layer);
      size += b.width * b.height;
      if (size > 250000) return; // also sparse infinite maps
      eachTile(map, layer, function (x, y) { parts.push(x + "," + y + cellKey(layer, x, y)); });
    } else if (layer.isObjectLayer) {
      size += layer.objectCount * 20;
      if (size > 250000) return;
      layer.objects.forEach(function (o) {
        parts.push(JSON.stringify(describeObject(o)), JSON.stringify(propertiesToPlain(o.properties())));
      });
    }
  });
  return size > 250000 ? null : parts.join("\n");
}

/** Run fn and tell whether it changed the map (undefined when the map is too large to tell). */
function changesMap(map, fn) {
  var before = mapState(map);
  fn();
  return before === null ? undefined : mapState(map) !== before;
}

// ══════════════════════════════════════════════════════════════════════════
// Map Commands
// ══════════════════════════════════════════════════════════════════════════

function getMapCommands() {
  /** External tilesets are files of their own: save them, or say that they are unsaved. */
  function saveTilesets(map, save, result) {
    var unsaved = map.tilesets.filter(function (ts) { return ts.fileName && ts.modified; });
    if (!unsaved.length) return;
    var names = unsaved.map(function (ts) { return ts.name; });
    if (!save) {
      result.unsavedTilesets = names;
      warn("The map does not contain its external tilesets, and these have unsaved changes: " + names.join(", ") +
        ". Call save_map with save_tilesets: true to save them too");
      return;
    }
    unsaved.forEach(function (ts) {
      saveKeepingTypes(ts, ts.fileName, function () {
        if (!ts.save()) throw new Error("The map was saved, but saving the tileset " + ts.fileName + " failed");
      });
    });
    result.savedTilesets = names;
  }

  /** Objects positioned outside the map (0 for orientations with other coordinates). */
  function countObjects(map, onlyOutside) {
    var unit = map.orientation === TileMap.Isometric ? map.tileHeight : map.tileWidth;
    if (onlyOutside && map.orientation !== TileMap.Orthogonal && map.orientation !== TileMap.Isometric) return 0;
    var n = 0;
    eachLayer(map, function (layer) {
      if (!layer.isObjectLayer) return;
      n += onlyOutside ? layer.objects.filter(function (o) {
        return o.x < 0 || o.y < 0 || o.x > map.width * unit || o.y > map.height * map.tileHeight;
      }).length : layer.objectCount;
    });
    return n;
  }

  function undoOrRedo(what) {
    var map = requireMap();
    var tileset = _lastTilesetEdit && _lastTilesetEdit.map === map ? _lastTilesetEdit.name : null;
    _lastTilesetEdit = null;
    var changed = changesMap(map, function () { map[what](); });
    if (changed === false) {
      warn("Nothing changed: there was nothing to " + what + " in this map" +
        (tileset ? ". The last edit was to tileset '" + tileset + "', which has its own undo history" : ""));
    } else if (tileset && what === "undo") {
      warn("The last edit was to tileset '" + tileset + "', which has its own undo history. " +
        "This undid the map edit before it; redo_map brings that back");
    }
    return { success: true, changed: changed };
  }

  return {
    get_map_info: function(_params) {
      var map = requireMap();
      var layers = [];
      for (var i = 0; i < map.layerCount; i++) {
        layers.push(describeLayer(map.layerAt(i), i));
      }
      var tilesets = [];
      for (var j = 0; j < map.tilesets.length; j++) {
        var ts = map.tilesets[j];
        tilesets.push({
          name: ts.name,
          fileName: ts.fileName || null,
          tileWidth: ts.tileWidth,
          tileHeight: ts.tileHeight,
          tileCount: ts.tileCount,
          columnCount: ts.columnCount,
          isCollection: ts.isCollection
        });
      }
      var info = {
        fileName: map.fileName || null,
        modified: isModified(map),
        width: map.width,
        height: map.height,
        tileWidth: map.tileWidth,
        tileHeight: map.tileHeight,
        orientation: ORIENTATION_NAMES[map.orientation] || String(map.orientation),
        renderOrder: RENDER_ORDER_NAMES[map.renderOrder] || String(map.renderOrder),
        infinite: map.infinite,
        layerCount: map.layerCount,
        layers: layers,
        tilesets: tilesets,
        backgroundColor: map.backgroundColor ? map.backgroundColor.toString() : null
      };
      if (map.className) info.className = map.className;
      return info;
    },

    create_map: function(params) {
      var w = params.width || 20;
      var h = params.height || 15;
      var tw = params.tileWidth || params.tile_width || 32;
      var th = params.tileHeight || params.tile_height || 32;

      var map = new TileMap();
      map.setSize(w, h);
      map.setTileSize(tw, th);
      if (params.orientation) map.orientation = orientationValue(params.orientation);
      if (params.infinite !== undefined) map.infinite = !!params.infinite;

      map.addLayer(new TileLayer(params.layer_name || "Tile Layer 1"));

      var filePath = params.file_path || null;
      if (!filePath && params.name && /[\\\/]/.test(params.name) && /\.(tmx|tmj|json)$/i.test(params.name)) {
        filePath = params.name;
      }

      if (filePath) {
        // Write the file first so the opened document has a file name and
        // can be saved with save_map.
        if (File.exists(filePath) && !params.overwrite) {
          throw new Error("File already exists: " + filePath + " (pass overwrite: true to replace it)");
        }
        // An open document would stay as it is and later save over the new file.
        checkNotOpenModified(filePath);
        var old = findOpenAsset(filePath);
        writeMapFile(map, filePath);
        if (old) tiled.close(old);
        var opened = tiled.open(filePath);
        if (!opened) throw new Error("Map was written to " + filePath + " but could not be opened");
        return {
          success: true,
          fileName: opened.fileName,
          width: opened.width,
          height: opened.height,
          tileWidth: opened.tileWidth,
          tileHeight: opened.tileHeight
        };
      }

      tiled.activeAsset = map;
      return {
        success: true,
        fileName: null,
        note: "Unsaved map. Use save_map with file_path to save it.",
        width: map.width,
        height: map.height,
        tileWidth: map.tileWidth,
        tileHeight: map.tileHeight
      };
    },

    open_map: function(params) {
      if (!params.file_path) throw new Error("file_path is required");
      var existing = findOpenAsset(params.file_path);
      if (existing) {
        tiled.activeAsset = existing;
        return { success: true, fileName: existing.fileName, isTileMap: existing.isTileMap, alreadyOpen: true };
      }
      if (!File.exists(params.file_path)) throw new Error("File not found: " + params.file_path);
      var asset = tiled.open(params.file_path);
      if (!asset) {
        throw new Error("Failed to open file: " + params.file_path);
      }
      warnMissingFiles(asset);
      warnUnknownTypes(asset);
      return {
        success: true,
        fileName: asset.fileName,
        isTileMap: asset.isTileMap
      };
    },

    save_map: function(params) {
      var map = requireMap();
      function finish(result) {
        saveTilesets(map, params.save_tilesets, result);
        return result;
      }
      if (params.file_path) {
        var target = params.file_path;
        if (map.fileName && sameFile(map.fileName, target)) {
          saveAsset(map);
          return finish({ success: true, fileName: map.fileName });
        }
        checkNotOpenModified(target, map);
        if (File.exists(target)) warn("The file already existed and was replaced: " + target);
        saveKeepingTypes(map, target, function () { writeMapFile(map, target); });
        if (!map.fileName) {
          // Replace the untitled document with the saved file.
          var tilesets = finish({});
          tiled.close(map);
          var reopened = tiled.open(target);
          return Object.assign(tilesets, { success: true, fileName: reopened ? reopened.fileName : target, reopened: !!reopened });
        }
        return finish({
          success: true,
          fileName: target,
          note: "Saved a copy. The open document still refers to " + map.fileName
        });
      }
      if (!map.fileName) {
        throw new Error("This map has not been saved yet. Pass file_path (e.g. C:/maps/level1.tmx)");
      }
      saveAsset(map, " (see the Tiled console)");
      return finish({ success: true, fileName: map.fileName });
    },

    close_map: function(params) {
      var asset;
      if (params.file_path) {
        asset = findOpenAsset(params.file_path);
        if (!asset) throw new Error("Map not open: " + params.file_path);
      } else {
        asset = tiled.activeAsset;
        if (!asset) throw new Error("No map is currently open");
      }

      var fileName = asset.fileName;
      if (params.save) {
        if (!asset.fileName) throw new Error("Map has no file name; save it with save_map file_path first");
        saveAsset(asset);
      }

      var result = { success: true, fileName: fileName || null, discardedChanges: isModified(asset) && !params.save };
      if (params.save && asset.isTileMap) saveTilesets(asset, params.save_tilesets, result);
      tiled.close(asset);
      return result;
    },

    resize_map: function(params) {
      var map = requireMap();
      var w = params.width;
      var h = params.height;
      if (!w || !h) throw new Error("width and height are required");

      var ox = params.offset_x || 0;
      var oy = params.offset_y || 0;
      var cuts = map.infinite || ox < 0 || oy < 0 || w < map.width + ox || h < map.height + oy;
      var tiles = cuts ? countTiles(map) : 0;
      var objects = countObjects(map);
      runMacro(map, "Resize map", function () {
        map.resize(Qt.size(w, h), Qt.point(ox, oy), !!params.remove_objects);
      });

      var result = { success: true, width: map.width, height: map.height };
      if (cuts) {
        result.tilesRemoved = tiles - countTiles(map);
        result.objectsRemoved = objects - countObjects(map);
        result.objectsOutside = countObjects(map, true);
        if (result.tilesRemoved || result.objectsRemoved) {
          warn("Outside the new size: " + result.tilesRemoved + " tiles and " + result.objectsRemoved +
            " objects were removed. undo_map brings them back");
        }
      }
      return result;
    },

    set_map_orientation: function(params) {
      var map = requireMap();
      var val = orientationValue(params.orientation);
      runMacro(map, "Set orientation", function () {
        map.orientation = val;
      });
      return { success: true, orientation: ORIENTATION_NAMES[map.orientation] || params.orientation };
    },

    set_map_tile_size: function(params) {
      var map = requireMap();
      if (!params.tile_width || !params.tile_height) {
        throw new Error("tile_width and tile_height are required");
      }
      runMacro(map, "Set tile size", function () {
        map.setTileSize(params.tile_width, params.tile_height);
      });
      return {
        success: true,
        tileWidth: map.tileWidth,
        tileHeight: map.tileHeight
      };
    },

    get_open_maps: function(_params) {
      var maps = [];
      var openAssets = tiled.openAssets;
      for (var i = 0; i < openAssets.length; i++) {
        var asset = openAssets[i];
        if (asset.isTileMap) {
          maps.push({
            fileName: asset.fileName || null,
            width: asset.width,
            height: asset.height,
            modified: isModified(asset),
            isActive: asset === tiled.activeAsset
          });
        }
      }
      return { maps: maps };
    },

    set_active_map: function(params) {
      if (!params.file_path) throw new Error("file_path is required");
      var asset = findOpenAsset(params.file_path);
      if (!asset) throw new Error("Map not found among open assets: " + params.file_path);
      tiled.activeAsset = asset;
      return { success: true, fileName: asset.fileName };
    },

    render_map_to_image: function(params) {
      if (!params.output_path) throw new Error("output_path is required");
      var map = requireMap();
      var img = map.toImage();
      if (!img || img.width === 0) throw new Error("Failed to render map to image (is the map empty?)");
      var scale = params.scale;
      if (scale && scale !== 1) {
        img = img.scaled(Math.max(1, Math.round(img.width * scale)), Math.max(1, Math.round(img.height * scale)),
          Image.KeepAspectRatio, scale < 1 ? Image.SmoothTransformation : Image.FastTransformation);
      }
      saveImage(img, params.output_path);
      return {
        success: true,
        output_path: params.output_path,
        width: img.width,
        height: img.height
      };
    },

    auto_map: function(params) {
      var map = requireMap();
      var hasRegion = params.region_x !== undefined && params.region_y !== undefined &&
        params.region_width !== undefined && params.region_height !== undefined;
      if (!hasRegion && (params.region_x !== undefined || params.region_y !== undefined ||
          params.region_width !== undefined || params.region_height !== undefined)) {
        throw new Error("A region needs all of region_x, region_y, region_width and region_height. Leave all out for the whole map");
      }
      var rules = params.rules_file || undefined;
      if (rules && !File.exists(rules)) throw new Error("Rules file not found: " + rules);
      _lastTilesetEdit = null;
      var changed = changesMap(map, function () {
        if (hasRegion) {
          var rect = Qt.rect(params.region_x, params.region_y, params.region_width, params.region_height);
          if (rules) map.autoMap(rect, rules); else map.autoMap(rect);
        } else {
          if (rules) map.autoMap(rules); else map.autoMap();
        }
      });
      if (changed === false) warn("Nothing changed: no rules were found, or none matched this map");
      return {
        success: true,
        changed: changed,
        note: rules ? undefined : "Uses the rules configured for this map/project (Project > Project Properties > Automapping rules). Pass rules_file to choose a rules map."
      };
    },

    undo_map: function(_params) {
      return undoOrRedo("undo");
    },

    redo_map: function(_params) {
      return undoOrRedo("redo");
    }
  };
}

// ══════════════════════════════════════════════════════════════════════════
// Layer Commands
// ══════════════════════════════════════════════════════════════════════════

function getLayerCommands() {
  function addLayerCommand(map, layer, params, label, type) {
    runMacro(map, label, function () {
      insertNewLayer(map, layer, params.parent, params.above);
    });
    warnNameTaken(map, layer);
    return { success: true, name: layer.name, type: type, parent: params.parent || null };
  }

  return {
    get_layers: function(_params) {
      var map = requireMap();
      var layers = [];

      function collectLayers(parent, depth, parentName) {
        for (var i = 0; i < parent.layerCount; i++) {
          var layer = parent.layerAt(i);
          var info = describeLayer(layer, i);
          info.depth = depth;
          if (parentName) info.parent = parentName;
          layers.push(info);
          if (layer.isGroupLayer) {
            collectLayers(layer, depth + 1, layer.name);
          }
        }
      }

      collectLayers(map, 0, null);
      return { layers: layers, note: "index 0 is the bottom layer within its parent" };
    },

    add_tile_layer: function(params) {
      var map = requireMap();
      if (!params.name) throw new Error("name is required");
      var layer = new TileLayer(params.name);
      layer.width = map.width;
      layer.height = map.height;
      return addLayerCommand(map, layer, params, "Add tile layer", "tilelayer");
    },

    add_object_layer: function(params) {
      var map = requireMap();
      if (!params.name) throw new Error("name is required");
      return addLayerCommand(map, new ObjectGroup(params.name), params, "Add object layer", "objectgroup");
    },

    add_group_layer: function(params) {
      var map = requireMap();
      if (!params.name) throw new Error("name is required");
      return addLayerCommand(map, new GroupLayer(params.name), params, "Add group layer", "group");
    },

    add_image_layer: function(params) {
      var map = requireMap();
      if (!params.name) throw new Error("name is required");
      if (!params.image_path) throw new Error("image_path is required");
      if (!File.exists(params.image_path)) throw new Error("Image file not found: " + params.image_path);

      var layer = new ImageLayer(params.name);
      layer.imageFileName = params.image_path;
      return addLayerCommand(map, layer, params, "Add image layer", "imagelayer");
    },

    remove_layer: function(params) {
      var map = requireMap();
      if (!params.name) throw new Error("name is required");

      var layer = requireLayer(map, params.name);
      var parent = findParentOf(map, layer) || map;

      var removed = [layer.name];
      if (layer.isGroupLayer) eachLayer(layer, function (l) { removed.push(l.name); });

      runMacro(map, "Remove layer", function () {
        parent.removeLayer(layer);
      });

      var result = { success: true, name: params.name };
      if (removed.length > 1) {
        result.removedLayers = removed;
        warn("The group was removed with the " + (removed.length - 1) + " layers in it. undo_map brings them back");
      }
      return result;
    },

    set_layer_property: function(params) {
      var map = requireMap();
      if (!params.layer) throw new Error("layer name is required");
      if (!params.property) throw new Error("property name is required");

      var layer = requireLayer(map, params.layer);
      var prop = params.property;
      var val = params.value;

      function asNumber(v) {
        var n = Number(v);
        if (!isFinite(n)) throw new Error("Expected a number for " + prop + ", got " + JSON.stringify(v));
        return n;
      }
      function asBool(v) {
        var b = toBool(v);
        if (b === null) throw new Error("Expected true or false for " + prop + ", got " + JSON.stringify(v));
        return b;
      }
      function asPoint(v, defX, defY) {
        if (typeof v === "string") {
          try { v = JSON.parse(v); } catch (e) { /* keep */ }
        }
        if (!v || typeof v !== "object") throw new Error(prop + " expects {x, y}");
        return Qt.point(v.x !== undefined ? asNumber(v.x) : defX, v.y !== undefined ? asNumber(v.y) : defY);
      }
      function stored() {
        switch (prop) {
          case "visible": return layer.visible;
          case "locked": return layer.locked;
          case "opacity": return layer.opacity;
          case "offset": return { x: layer.offset.x, y: layer.offset.y };
          case "offset_x": return layer.offset.x;
          case "offset_y": return layer.offset.y;
          case "parallaxFactor":
          case "parallax_factor": return { x: layer.parallaxFactor.x, y: layer.parallaxFactor.y };
          case "tintColor":
          case "tint_color": return layer.tintColor ? layer.tintColor.toString() : null;
          case "name": return layer.name;
          default: return layer.className;
        }
      }

      var oldName = layer.name;
      runMacro(map, "Set layer property", function () {
        switch (prop) {
          case "visible":
            layer.visible = asBool(val);
            break;
          case "locked":
            layer.locked = asBool(val);
            break;
          case "opacity":
            layer.opacity = Math.max(0, Math.min(1, asNumber(val)));
            if (asNumber(val) !== Math.max(0, Math.min(1, asNumber(val)))) {
              warn("Opacity goes from 0 to 1; " + val + " was changed to " + layer.opacity);
            }
            break;
          case "offset":
            layer.offset = asPoint(val, layer.offset.x, layer.offset.y);
            break;
          case "offset_x":
            layer.offset = Qt.point(asNumber(val), layer.offset.y);
            break;
          case "offset_y":
            layer.offset = Qt.point(layer.offset.x, asNumber(val));
            break;
          case "parallaxFactor":
          case "parallax_factor":
            layer.parallaxFactor = asPoint(val, 1, 1);
            break;
          case "tintColor":
          case "tint_color":
            layer.tintColor = String(val);
            break;
          case "name":
            layer.name = String(val);
            break;
          case "className":
          case "class_name":
            layer.className = String(val);
            break;
          default:
            throw new Error("Unknown layer property: " + prop +
              ". Use visible, locked, opacity, offset, offset_x, offset_y, parallax_factor, tint_color, name or class_name" +
              " (custom properties: set_property)");
        }
      });

      if (prop === "name" && layer.name !== oldName) warnNameTaken(map, layer);
      return { success: true, layer: layer.name, property: prop, value: stored() };
    },

    rename_layer: function(params) {
      var map = requireMap();
      if (!params.old_name) throw new Error("old_name is required");
      if (!params.new_name) throw new Error("new_name is required");

      var layer = requireLayer(map, params.old_name);
      runMacro(map, "Rename layer", function () {
        layer.name = params.new_name;
      });
      warnNameTaken(map, layer);

      return { success: true, old_name: params.old_name, new_name: params.new_name };
    },

    reorder_layer: function(params) {
      var map = requireMap();
      if (!params.name) throw new Error("name is required");
      if (params.index === undefined) throw new Error("index is required");

      var layer = requireLayer(map, params.name);
      var parent = findParentOf(map, layer) || map;
      var current = indexInParent(parent, layer);
      var target = Math.max(0, Math.min(params.index, parent.layerCount - 1));

      if (current !== target) {
        runMacro(map, "Reorder layer", function () {
          parent.removeLayerAt(current);
          parent.insertLayerAt(target, layer);
        });
      }

      return { success: true, name: params.name, oldIndex: current, newIndex: indexInParent(parent, layer) };
    }
  };
}

// ══════════════════════════════════════════════════════════════════════════
// Tile Commands
// ══════════════════════════════════════════════════════════════════════════

function getTileCommands() {
  function checkInBounds(map, layer, x, y) {
    if (map.infinite) return;
    if (x < 0 || y < 0 || x >= layer.width || y >= layer.height) {
      throw new Error("Position (" + x + ", " + y + ") is outside the layer (" + layer.width + "x" + layer.height + ")");
    }
  }
  function tileKey(tile) {
    return tile ? tile.tileset.name + "#" + tile.id : "";
  }
  return {
    get_tile: function(params) {
      var map = requireMap();
      if (!params.layer) throw new Error("layer is required");
      if (params.x === undefined || params.y === undefined) {
        throw new Error("x and y are required");
      }

      var layer = requireTileLayer(map, params.layer);
      var cell = layer.cellAt(params.x, params.y);

      if (!cell || cell.tileId === -1) {
        return {
          x: params.x,
          y: params.y,
          empty: true,
          tileId: -1,
          outOfBounds: inMap(map, params.x, params.y) ? undefined : true
        };
      }

      var tilesetName = null;
      var localId = cell.tileId;
      var tile = layer.tileAt(params.x, params.y);
      if (tile && tile.tileset) {
        tilesetName = tile.tileset.name;
        localId = tile.id;
      }

      return {
        x: params.x,
        y: params.y,
        empty: false,
        tileId: cell.tileId,
        localTileId: localId,
        tileset: tilesetName,
        flippedHorizontally: cell.flippedHorizontally || false,
        flippedVertically: cell.flippedVertically || false,
        flippedAntiDiagonally: cell.flippedAntiDiagonally || false,
        rotatedHexagonal120: cell.rotatedHexagonal120 || false
      };
    },

    set_tile: function(params) {
      var map = requireMap();
      if (!params.layer) throw new Error("layer is required");
      if (params.x === undefined || params.y === undefined) {
        throw new Error("x and y are required");
      }
      if (!params.tileset) throw new Error("tileset is required");
      if (params.tile_id === undefined) throw new Error("tile_id is required");

      var layer = requireTileLayer(map, params.layer);
      var tileset = requireTileset(map, params.tileset);
      var tile = getTileFromTileset(tileset, params.tile_id);
      checkInBounds(map, layer, params.x, params.y);

      runMacro(map, "Set tile", function () {
        var edit = layer.edit();
        edit.setTile(params.x, params.y, tile);
        edit.apply();
      });

      return {
        success: true,
        x: params.x,
        y: params.y,
        tileset: params.tileset,
        tile_id: params.tile_id
      };
    },

    fill_rect: function(params) {
      var map = requireMap();
      if (!params.layer) throw new Error("layer is required");
      if (params.x === undefined || params.y === undefined) {
        throw new Error("x and y are required");
      }
      if (!params.width || !params.height) throw new Error("width and height are required");
      if (!params.tileset) throw new Error("tileset is required");
      if (params.tile_id === undefined) throw new Error("tile_id is required");

      var layer = requireTileLayer(map, params.layer);
      var tileset = requireTileset(map, params.tileset);
      var tile = getTileFromTileset(tileset, params.tile_id);

      var r = clipToMap(map, params.x, params.y, params.width, params.height);
      var count = r.width * r.height;

      runMacro(map, "Fill rectangle", function () {
        var edit = layer.edit();
        for (var dy = 0; dy < r.height; dy++) {
          for (var dx = 0; dx < r.width; dx++) {
            edit.setTile(r.x + dx, r.y + dy, tile);
          }
        }
        edit.apply();
      });

      return {
        success: true,
        tilesPlaced: count,
        region: {
          x: params.x,
          y: params.y,
          width: params.width,
          height: params.height
        }
      };
    },

    clear_rect: function(params) {
      var map = requireMap();
      if (!params.layer) throw new Error("layer is required");
      if (params.x === undefined || params.y === undefined) {
        throw new Error("x and y are required");
      }
      if (!params.width || !params.height) throw new Error("width and height are required");

      var layer = requireTileLayer(map, params.layer);

      var r = clipToMap(map, params.x, params.y, params.width, params.height);
      var removed = 0;

      runMacro(map, "Clear rectangle", function () {
        var edit = layer.edit();
        for (var dy = 0; dy < r.height; dy++) {
          for (var dx = 0; dx < r.width; dx++) {
            var cell = layer.cellAt(r.x + dx, r.y + dy);
            if (cell && cell.tileId !== -1) removed++;
            edit.setTile(r.x + dx, r.y + dy, null);
          }
        }
        edit.apply();
      });

      return {
        success: true,
        tilesCleared: r.width * r.height,
        tilesRemoved: removed
      };
    },

    clear_layer: function(params) {
      var map = requireMap();
      if (!params.layer) throw new Error("layer is required");

      var layer = requireTileLayer(map, params.layer);

      runMacro(map, "Clear layer", function () {
        var edit = layer.edit();
        eachTile(map, layer, function (x, y) { edit.setTile(x, y, null); });
        edit.apply();
      });

      return { success: true, layer: params.layer };
    },

    get_used_tiles: function(params) {
      var map = requireMap();
      if (!params.layer) throw new Error("layer is required");

      var layer = requireTileLayer(map, params.layer);
      var tiles = [];

      eachTile(map, layer, function (x, y, cell) {
        var tile = layer.tileAt(x, y);
        var tilesetName = tile && tile.tileset ? tile.tileset.name : null;
        var localId = tile ? tile.id : cell.tileId;

        if (params.tileset && tilesetName !== params.tileset) return;
        if (params.tile_id !== undefined && localId !== params.tile_id) return;

        var used = {
          x: x,
          y: y,
          tileId: cell.tileId,
          localTileId: localId,
          tileset: tilesetName
        };
        if (cell.flippedHorizontally) used.flippedHorizontally = true;
        if (cell.flippedVertically) used.flippedVertically = true;
        if (cell.flippedAntiDiagonally) used.flippedAntiDiagonally = true;
        tiles.push(used);
      });

      return { layer: params.layer, tiles: tiles, count: tiles.length };
    },

    set_tiles_batch: function(params) {
      var map = requireMap();
      if (!params.layer) throw new Error("layer is required");
      if (!params.tiles || !Array.isArray(params.tiles)) {
        throw new Error("tiles array is required");
      }

      var layer = requireTileLayer(map, params.layer);

      var tilesetCache = {};
      var resolvedTiles = params.tiles.map(function (t, i) {
        if (t.x === undefined || t.y === undefined) throw new Error("tiles[" + i + "] needs x and y");
        checkInBounds(map, layer, t.x, t.y);
        if (t.tile_id === undefined || t.tile_id === null || t.tile_id < 0) {
          return { x: t.x, y: t.y, tile: null };
        }
        var tsName = t.tileset || params.tileset;
        var tileset = tilesetCache[tsName] || (tilesetCache[tsName] = requireTileset(map, tsName));
        return { x: t.x, y: t.y, tile: getTileFromTileset(tileset, t.tile_id) };
      });

      runMacro(map, "Set tiles batch", function () {
        var edit = layer.edit();
        for (var i = 0; i < resolvedTiles.length; i++) {
          var t = resolvedTiles[i];
          edit.setTile(t.x, t.y, t.tile);
        }
        edit.apply();
      });

      return {
        success: true,
        tilesPlaced: resolvedTiles.length
      };
    },

    flood_fill: function(params) {
      var map = requireMap();
      if (!params.layer) throw new Error("layer is required");
      if (params.x === undefined || params.y === undefined) {
        throw new Error("x and y are required");
      }
      if (!params.tileset) throw new Error("tileset is required");
      if (params.tile_id === undefined) throw new Error("tile_id is required");

      var layer = requireTileLayer(map, params.layer);
      var tileset = requireTileset(map, params.tileset);
      var newTile = getTileFromTileset(tileset, params.tile_id);

      checkInBounds(map, layer, params.x, params.y);
      var startTile = layer.tileAt(params.x, params.y);
      var targetKey = tileKey(startTile);
      if (startTile && startTile.tileset === tileset && startTile.id === params.tile_id) {
        return { success: true, tilesFilled: 0, note: "Start position already has the target tile" };
      }

      var area = { x: 0, y: 0, width: layer.width, height: layer.height };
      if (map.infinite) {
        area = unionBounds(unionBounds(layerBounds(map, layer), { x: 0, y: 0, width: map.width, height: map.height }),
          { x: params.x, y: params.y, width: 1, height: 1 });
      }
      // Empty cells between tiles that lie far apart can be too many to go through.
      var most = map.infinite && !startTile ? 4000000 : Infinity;
      var reachedEdge = false;
      function inArea(x, y) {
        return x >= area.x && x < area.x + area.width && y >= area.y && y < area.y + area.height;
      }

      // Visited cells in blocks of 64x64, since the area can be large and mostly unused.
      var blocks = {}, block = null, blockKey = -1;
      var acrossBlocks = Math.floor(area.width / 64) + 1;
      function visit(x, y) {
        if (!inArea(x, y)) {
          reachedEdge = true;
          return;
        }
        var dx = x - area.x, dy = y - area.y;
        var k = Math.floor(dy / 64) * acrossBlocks + Math.floor(dx / 64);
        if (k !== blockKey) {
          blockKey = k;
          block = blocks[k] || (blocks[k] = new Uint8Array(4096));
        }
        var at = (dy % 64) * 64 + dx % 64;
        if (block[at]) return;
        block[at] = 1;
        if (tileKey(layer.tileAt(x, y)) !== targetKey) return;
        fillX.push(x);
        fillY.push(y);
      }

      var fillX = [], fillY = [];
      visit(params.x, params.y);
      for (var next = 0; next < fillX.length; next++) {
        if (fillX.length > most) {
          throw new Error("The empty area around (" + params.x + ", " + params.y + ") has more than " + most +
            " cells; nothing was changed. Use fill_rect for a part of it");
        }
        var px = fillX[next], py = fillY[next];
        visit(px - 1, py);
        visit(px + 1, py);
        visit(px, py - 1);
        visit(px, py + 1);
      }

      if (map.infinite && !startTile && reachedEdge) {
        warn("An infinite map has no edge: only empty cells from (" + area.x + ", " + area.y + ") to (" +
          (area.x + area.width - 1) + ", " + (area.y + area.height - 1) + ") were filled");
      }

      runMacro(map, "Flood fill", function () {
        var edit = layer.edit();
        for (var fi = 0; fi < fillX.length; fi++) {
          edit.setTile(fillX[fi], fillY[fi], newTile);
        }
        edit.apply();
      });

      return { success: true, tilesFilled: fillX.length };
    }
  };
}

// ══════════════════════════════════════════════════════════════════════════
// Tileset Commands
// ══════════════════════════════════════════════════════════════════════════

function getTilesetCommands() {
  function requireTile(ts, tileId) {
    if (tileId === undefined || tileId === null) throw new Error("tile_id is required");
    var tile = null;
    try { tile = ts.tile(tileId); } catch (e) { tile = null; }
    if (!tile) throw new Error("Tile not found: " + tileId + " in tileset " + ts.name);
    return tile;
  }

  return {
    get_tilesets: function(_params) {
      var map = requireMap();
      var tilesets = [];
      for (var i = 0; i < map.tilesets.length; i++) {
        tilesets.push(describeTileset(map.tilesets[i]));
      }
      return { tilesets: tilesets };
    },

    get_tileset_info: function(params) {
      var map = requireMap();
      if (!params.name) throw new Error("name is required");
      var ts = requireTileset(map, params.name);

      var info = describeTileset(ts);
      info.terrainSets = ts.wangSets.map(function (ws) {
        return { name: ws.name, type: wangTypeName(ws.type), colorCount: ws.colorCount };
      });

      // Only list tiles with extra data (class, probability, image, animation,
      // properties) - a 4096-tile atlas would otherwise flood the response.
      var tiles = [];
      var tilesArr = ts.tiles;
      for (var i = 0; i < tilesArr.length; i++) {
        var tile = tilesArr[i];
        var tileInfo = { id: tile.id };
        var interesting = false;
        if (tile.className) { tileInfo.className = tile.className; interesting = true; }
        if (tile.probability !== undefined && tile.probability !== 1) { tileInfo.probability = tile.probability; interesting = true; }
        if (ts.isCollection) {
          tileInfo.imageFileName = tile.imageFileName || null;
          tileInfo.width = tile.width;
          tileInfo.height = tile.height;
          interesting = true;
        }
        if (tile.animated) { tileInfo.animated = true; interesting = true; }
        if (Object.keys(tile.properties()).length > 0) { tileInfo.hasProperties = true; interesting = true; }
        if (interesting) tiles.push(tileInfo);
      }
      info.tilesWithData = tiles;
      info.note = "Tile IDs are 0-based local IDs (row * columnCount + column for image tilesets). Use get_tile_info for details.";

      return info;
    },

    add_tileset: function(params) {
      var map = requireMap();

      if (params.file_path) {
        if (!File.exists(params.file_path)) throw new Error("Tileset file not found: " + params.file_path);
        var asset = findOpenAsset(params.file_path) || tiled.open(params.file_path);
        // tiled.open activates the tileset; switch back to the map.
        tiled.activeAsset = map;
        if (!asset || !asset.isTileset) throw new Error("Failed to open tileset: " + params.file_path);
        if (findTileset(map, asset.name) === asset) {
          return { success: true, name: asset.name, alreadyInMap: true };
        }
        if (findTileset(map, asset.name)) {
          warn("A tileset named '" + asset.name + "' already exists in this map. Tools that take a tileset name use the first one");
        }
        if (!map.addTileset(asset)) throw new Error("Could not add tileset " + asset.name + " to the map");
        _lastTilesetEdit = null;
        return {
          success: true,
          name: asset.name,
          external: true,
          fileName: asset.fileName,
          tileCount: asset.tileCount,
          columnCount: asset.columnCount
        };
      }

      if (!params.name) throw new Error("name is required (or pass file_path to add an external .tsx)");
      if (findTileset(map, params.name)) throw new Error("A tileset named '" + params.name + "' already exists in this map");

      var ts = new Tileset(params.name);
      ts.tileWidth = params.tile_width || map.tileWidth;
      ts.tileHeight = params.tile_height || map.tileHeight;
      if (params.tile_spacing !== undefined) ts.tileSpacing = params.tile_spacing;
      if (params.margin !== undefined) ts.margin = params.margin;

      if (params.image) {
        if (!File.exists(params.image)) throw new Error("Image file not found: " + params.image);
        ts.imageFileName = params.image;
      }

      map.addTileset(ts);
      _lastTilesetEdit = null;
      if (params.image && ts.tileCount === 0) {
        warn("The tileset has no tiles: the image (" + ts.imageWidth + "x" + ts.imageHeight +
          ") is smaller than one tile, or could not be read");
      }

      return {
        success: true,
        name: ts.name,
        embedded: true,
        tileWidth: ts.tileWidth,
        tileHeight: ts.tileHeight,
        tileCount: ts.tileCount,
        columnCount: ts.columnCount,
        isCollection: ts.isCollection
      };
    },

    remove_tileset: function(params) {
      var map = requireMap();
      if (!params.name) throw new Error("name is required");
      var ts = requireTileset(map, params.name);

      var used = map.usedTilesets().indexOf(ts) >= 0;
      if (used) {
        throw new Error("Tileset '" + params.name + "' is still used by tiles or tile objects in this map. " +
          "Clear those tiles (and tile objects) first");
      }
      if (!map.removeTileset(ts)) throw new Error("Tiled refused to remove tileset " + params.name);
      _lastTilesetEdit = null;
      return { success: true, name: params.name };
    },

    set_tileset_image: function(params) {
      var map = requireMap();
      if (!params.name) throw new Error("name is required");
      if (!params.image) throw new Error("image path is required");
      if (!File.exists(params.image)) throw new Error("Image file not found: " + params.image);

      var ts = requireTileset(map, params.name);
      if (ts.isCollection && ts.tileCount > 0) {
        throw new Error("Tileset '" + ts.name + "' is an image collection; use add_tile_to_collection instead");
      }

      var oldColumns = ts.columnCount;
      var inUse = map.usedTilesets().indexOf(ts) >= 0;
      if (params.tile_width || params.tile_height) {
        if (params.tile_width) ts.tileWidth = params.tile_width;
        if (params.tile_height) ts.tileHeight = params.tile_height;
      }
      if (params.tile_spacing !== undefined) ts.tileSpacing = params.tile_spacing;
      if (params.margin !== undefined) ts.margin = params.margin;
      ts.imageFileName = params.image;
      tilesetEdited(ts);

      if (inUse && ts.columnCount !== oldColumns) {
        warn("The image has " + ts.columnCount + " columns instead of " + oldColumns +
          ". Tiles already placed keep their IDs and now show another part of the image");
      }
      var perColumn = Math.floor((ts.imageHeight - ts.margin + ts.tileSpacing) / (ts.tileHeight + ts.tileSpacing));
      if (ts.columnCount * perColumn < ts.tileCount) {
        warn("The image holds " + (ts.columnCount * perColumn) + " tiles, but the tileset still lists " +
          ts.tileCount + ". Tiles with higher IDs are blank");
      }

      return {
        success: true,
        name: ts.name,
        image: ts.imageFileName,
        tileCount: ts.tileCount,
        columnCount: ts.columnCount
      };
    },

    add_tile_to_collection: function(params) {
      var map = requireMap();
      var ts = requireTileset(map, params.tileset);
      if (!ts.isCollection && ts.tileCount > 0) {
        throw new Error("Tileset '" + ts.name + "' is based on a single image; tiles can only be added to image collection tilesets");
      }
      if (params.image && !File.exists(params.image)) throw new Error("Image file not found: " + params.image);

      var tile = ts.addTile();
      if (params.image) tile.imageFileName = params.image;
      if (params.class_name) tile.className = params.class_name;
      tilesetEdited(ts);

      return {
        success: true,
        tileset: ts.name,
        tileId: tile.id,
        width: tile.width,
        height: tile.height,
        tileCount: ts.tileCount
      };
    },

    remove_tile_from_collection: function(params) {
      var map = requireMap();
      var ts = requireTileset(map, params.tileset);
      var tile = requireTile(ts, params.tile_id);
      if (!ts.isCollection) throw new Error("Tiles can only be removed from image collection tilesets");

      ts.removeTiles([tile]);
      tilesetEdited(ts);

      return {
        success: true,
        tileset: ts.name,
        tileId: params.tile_id,
        tileCount: ts.tileCount
      };
    },

    set_tile_class: function(params) {
      var map = requireMap();
      var ts = requireTileset(map, params.tileset);
      var tile = requireTile(ts, params.tile_id);

      tile.className = params.class_name || "";
      tilesetEdited(ts);

      return {
        success: true,
        tileset: ts.name,
        tileId: params.tile_id,
        className: tile.className
      };
    },

    set_tile_probability: function(params) {
      var map = requireMap();
      if (params.probability === undefined) throw new Error("probability is required");
      var ts = requireTileset(map, params.tileset);
      var tile = requireTile(ts, params.tile_id);

      tile.probability = params.probability;
      tilesetEdited(ts);

      return {
        success: true,
        tileset: ts.name,
        tileId: params.tile_id,
        probability: tile.probability
      };
    },

    get_tile_info: function(params) {
      var map = requireMap();
      var ts = requireTileset(map, params.tileset);
      var tile = requireTile(ts, params.tile_id);

      var info = {
        id: tile.id,
        tileset: ts.name,
        width: tile.width,
        height: tile.height,
        className: tile.className || "",
        probability: tile.probability,
        imageFileName: tile.imageFileName || null
      };

      if (!ts.isCollection && ts.columnCount > 0) {
        info.column = tile.id % ts.columnCount;
        info.row = Math.floor(tile.id / ts.columnCount);
        info.imageRect = {
          x: ts.margin + info.column * (ts.tileWidth + ts.tileSpacing),
          y: ts.margin + info.row * (ts.tileHeight + ts.tileSpacing),
          width: ts.tileWidth,
          height: ts.tileHeight
        };
      }

      var props = propertiesToPlain(tile.resolvedProperties());
      if (Object.keys(props).length > 0) info.properties = props;

      if (tile.frames && tile.frames.length > 0) {
        info.animation = tile.frames.map(function (f) {
          return { tileId: f.tileId, duration: f.duration };
        });
      }

      if (tile.objectGroup) {
        info.collisionObjectCount = tile.objectGroup.objectCount;
      }

      var terrain = [];
      for (var i = 0; i < ts.wangSets.length; i++) {
        var id = ts.wangSets[i].wangId(tile);
        if (id && id.some(function (v) { return v > 0; })) {
          terrain.push({ terrainSet: ts.wangSets[i].name, wangId: id });
        }
      }
      if (terrain.length) info.terrain = terrain;

      return info;
    }
  };
}

// ══════════════════════════════════════════════════════════════════════════
// Object Commands
// ══════════════════════════════════════════════════════════════════════════

function getObjectCommands() {
  function toPoints(list, what) {
    if (!Array.isArray(list) || list.length < 2) throw new Error(what + " needs at least 2 points [{x, y}, ...]");
    return list.map(function (p) {
      return Qt.point(Number(p.x), Number(p.y));
    });
  }

  /** Create a MapObject from a spec (shared by add_object and add_objects_batch). */
  function buildObject(map, spec) {
    // Without a shape, a point list or text says what is meant.
    var hasTile = spec.tile_id !== undefined || spec.tileset !== undefined;
    var shapeName = String(spec.shape ||
      (hasTile ? "rectangle" : spec.polygon ? "polygon" : spec.text !== undefined ? "text" : "rectangle")).toLowerCase();
    if (spec.polygon && shapeName !== "polygon" && shapeName !== "polyline") {
      warn("polygon was ignored: a " + shapeName + " object has no point list. Use shape: \"polygon\" or \"polyline\"");
    }
    if (spec.text !== undefined && shapeName !== "text") {
      warn("text was ignored: a " + shapeName + " object holds no text. Use shape: \"text\"");
    }
    var obj = new MapObject(shapeValue(shapeName), spec.name || "");

    obj.x = spec.x || 0;
    obj.y = spec.y || 0;
    if (spec.width !== undefined) obj.width = spec.width;
    if (spec.height !== undefined) obj.height = spec.height;
    if (spec.class_name) obj.className = spec.class_name;
    if (spec.rotation !== undefined) obj.rotation = spec.rotation;
    if (spec.visible !== undefined) obj.visible = !!spec.visible;

    if (shapeName === "polygon" || shapeName === "polyline") {
      if (!spec.polygon) throw new Error(shapeName + " objects need a polygon point list (relative to x/y)");
      obj.polygon = toPoints(spec.polygon, shapeName);
    }

    if (shapeName === "text") {
      obj.text = spec.text || "";
      if (spec.word_wrap !== undefined) obj.wordWrap = !!spec.word_wrap;
      if (spec.text_color) obj.textColor = spec.text_color;
      if (spec.width === undefined) obj.width = Math.max(32, (obj.text.length || 4) * 8);
      if (spec.height === undefined) obj.height = 20;
    }

    if (spec.tileset !== undefined || spec.tile_id !== undefined) {
      if (spec.tileset === undefined || spec.tile_id === undefined) {
        throw new Error("Tile objects need both tileset and tile_id");
      }
      var ts = requireTileset(map, spec.tileset);
      var tile = getTileFromTileset(ts, spec.tile_id);
      obj.tile = tile;
      if (spec.width === undefined) obj.width = tile.width;
      if (spec.height === undefined) obj.height = tile.height;
    }

    if (spec.properties && typeof spec.properties === "object") {
      for (var key in spec.properties) {
        if (Object.prototype.hasOwnProperty.call(spec.properties, key)) {
          propertySetter(map, obj, key, spec.properties[key])();
        }
      }
    }

    return obj;
  }

  return {
    get_objects: function(params) {
      var map = requireMap();
      var layer = requireObjectLayer(map, params.layer);
      var objects = [];
      var layerObjs = layer.objects;
      for (var i = 0; i < layerObjs.length; i++) {
        var info = describeObject(layerObjs[i]);
        if (params.class_name && info.className !== params.class_name) continue;
        if (params.name && info.name !== params.name) continue;
        objects.push(info);
      }

      return { layer: params.layer, objects: objects, count: objects.length };
    },

    get_object: function(params) {
      var map = requireMap();
      if (params.id === undefined && !params.name) {
        throw new Error("id or name is required");
      }

      var layer = requireObjectLayer(map, params.layer);
      var obj;
      if (params.id !== undefined) {
        obj = findObjectById(layer, params.id);
        if (!obj) throw new Error("Object not found with id: " + params.id + " in layer " + layer.name);
      } else {
        obj = findObjectByName(layer, params.name);
        if (!obj) throw new Error("Object not found with name: " + params.name + " in layer " + layer.name);
        var ids = layer.objects.filter(function (o) { return o.name === params.name; }).map(function (o) { return o.id; });
        if (ids.length > 1) {
          warn("There are " + ids.length + " objects named '" + params.name + "' (ids " + ids.join(", ") +
            "); this is the first. Use id to choose");
        }
      }

      var info = describeObject(obj);
      var props = propertiesToPlain(obj.resolvedProperties());
      if (Object.keys(props).length > 0) info.properties = props;
      return info;
    },

    add_object: function(params) {
      var map = requireMap();
      var layer = requireObjectLayer(map, params.layer);
      var obj = buildObject(map, params);

      runMacro(map, "Add object", function () {
        layer.addObject(obj);
      });

      return {
        success: true,
        id: obj.id,
        name: obj.name,
        shape: SHAPE_NAMES[obj.shape] || String(obj.shape),
        x: obj.x,
        y: obj.y,
        width: obj.width,
        height: obj.height
      };
    },

    update_object: function(params) {
      var map = requireMap();
      if (params.id === undefined) throw new Error("id is required");

      var layer = requireObjectLayer(map, params.layer);
      var obj = findObjectById(layer, params.id);
      if (!obj) throw new Error("Object not found with id: " + params.id + " in layer " + layer.name);

      var shape = SHAPE_NAMES[obj.shape] || String(obj.shape);
      if (params.polygon && shape !== "polygon" && shape !== "polyline") {
        throw new Error("Object " + params.id + " is a " + shape + " and has no polygon. Nothing was changed");
      }
      if (params.text !== undefined && shape !== "text") {
        throw new Error("Object " + params.id + " is a " + shape + " and holds no text. Nothing was changed");
      }

      runMacro(map, "Update object", function () {
        if (params.name !== undefined) obj.name = params.name;
        if (params.class_name !== undefined) obj.className = params.class_name;
        if (params.x !== undefined) obj.x = params.x;
        if (params.y !== undefined) obj.y = params.y;
        if (params.width !== undefined) obj.width = params.width;
        if (params.height !== undefined) obj.height = params.height;
        if (params.rotation !== undefined) obj.rotation = params.rotation;
        if (params.visible !== undefined) obj.visible = !!params.visible;
        if (params.polygon) obj.polygon = toPoints(params.polygon, "polygon");
        if (params.text !== undefined) obj.text = params.text;
      });

      return { success: true, object: describeObject(obj) };
    },

    remove_object: function(params) {
      var map = requireMap();
      if (params.id === undefined) throw new Error("id is required");

      var layer = requireObjectLayer(map, params.layer);
      var obj = findObjectById(layer, params.id);
      if (!obj) throw new Error("Object not found with id: " + params.id + " in layer " + layer.name);

      runMacro(map, "Remove object", function () {
        layer.removeObject(obj);
      });

      return { success: true, id: params.id };
    },

    add_objects_batch: function(params) {
      var map = requireMap();
      if (!params.objects || !Array.isArray(params.objects)) {
        throw new Error("objects array is required");
      }

      var layer = requireObjectLayer(map, params.layer);
      // Build (and validate) everything first so a bad entry adds nothing.
      var built = params.objects.map(function (spec, i) {
        try {
          return buildObject(map, spec);
        } catch (e) {
          throw new Error("objects[" + i + "]: " + (e.message || e));
        }
      });

      runMacro(map, "Add objects", function () {
        for (var i = 0; i < built.length; i++) layer.addObject(built[i]);
      });

      return {
        success: true,
        objectIds: built.map(function (o) { return o.id; }),
        count: built.length
      };
    }
  };
}

// ══════════════════════════════════════════════════════════════════════════
// Property Commands
// ══════════════════════════════════════════════════════════════════════════

function getPropertyCommands() {
  /** Asset whose undo history covers the element. */
  function assetOf(map, element) {
    if (element.isTileset) return element;
    return element.tileset && element.tileset.isTileset ? element.tileset : map;
  }

  return {
    get_property: function(params) {
      var map = requireMap();
      if (!params.name) throw new Error("property name is required");

      var element = resolveTarget(map, params);
      var value = element.property(params.name);
      var resolved = element.resolvedProperty(params.name);

      return {
        target: params.target,
        name: params.name,
        value: value !== undefined ? plainValue(value) : null,
        exists: value !== undefined,
        inherited: value === undefined && resolved !== undefined ? plainValue(resolved) : undefined
      };
    },

    set_property: function(params) {
      var map = requireMap();
      if (!params.name) throw new Error("property name is required");
      if (params.value === undefined) throw new Error("property value is required");

      var element = resolveTarget(map, params);

      runMacro(assetOf(map, element), "Set property", propertySetter(map, element, params.name, params.value, params.type));

      return {
        success: true,
        target: params.target,
        name: params.name,
        value: plainValue(element.property(params.name))
      };
    },

    remove_property: function(params) {
      var map = requireMap();
      if (!params.name) throw new Error("property name is required");

      var element = resolveTarget(map, params);
      var existed = element.property(params.name) !== undefined;

      runMacro(assetOf(map, element), "Remove property", function () {
        element.removeProperty(params.name);
      });

      return {
        success: true,
        target: params.target,
        name: params.name,
        existed: existed
      };
    },

    get_properties: function(params) {
      var map = requireMap();
      var element = resolveTarget(map, params);

      var own = propertiesToPlain(element.properties());
      var resolved = propertiesToPlain(element.resolvedProperties());
      var inherited = {};
      for (var key in resolved) {
        if (!Object.prototype.hasOwnProperty.call(own, key)) inherited[key] = resolved[key];
      }

      return {
        target: params.target,
        className: element.className || "",
        properties: own,
        inherited: inherited
      };
    },

    set_properties_batch: function(params) {
      var map = requireMap();
      if (!params.properties || typeof params.properties !== "object") {
        throw new Error("properties object is required");
      }

      var element = resolveTarget(map, params);
      var types = params.types || {};

      // Check everything first so a bad value sets nothing.
      var setters = Object.keys(params.properties).map(function (key) {
        return propertySetter(map, element, key, params.properties[key], types[key]);
      });
      for (var t in types) {
        if (params.properties[t] === undefined) warn("types names '" + t + "', which is not in properties");
      }

      runMacro(assetOf(map, element), "Set properties", function () {
        setters.forEach(function (set) { set(); });
      });

      return {
        success: true,
        target: params.target,
        propertiesSet: Object.keys(params.properties).length
      };
    },

    get_map_properties: function(_params) {
      var map = requireMap();
      return { className: map.className || "", properties: propertiesToPlain(map.properties()) };
    },

    set_map_property: function(params) {
      var map = requireMap();
      if (!params.name) throw new Error("property name is required");
      if (params.value === undefined) throw new Error("property value is required");

      runMacro(map, "Set map property", propertySetter(map, map, params.name, params.value, params.type));

      return {
        success: true,
        name: params.name,
        value: plainValue(map.property(params.name))
      };
    }
  };
}

// ══════════════════════════════════════════════════════════════════════════
// Terrain Commands
// ══════════════════════════════════════════════════════════════════════════

function getTerrainCommands() {
  function wangIdFromParam(ws, value) {
    var id = value;
    if (typeof id === "string") {
      try { id = JSON.parse(id); } catch (e) { id = id.split(",").map(function (v) { return Number(v.trim()); }); }
    }
    if (!Array.isArray(id) || id.length !== 8) {
      throw new Error("wang_id must be 8 numbers [top, topRight, right, bottomRight, bottom, bottomLeft, left, topLeft]");
    }
    var nameToIndex = {};
    for (var c = 1; c <= ws.colorCount; c++) nameToIndex[wangColorName(ws, c).toLowerCase()] = c;
    return id.map(function (v, i) {
      if (typeof v === "string" && isNaN(Number(v))) {
        var idx = nameToIndex[v.toLowerCase()];
        if (idx === undefined) throw new Error("Unknown terrain color '" + v + "' at wang_id[" + i + "]");
        return idx;
      }
      var n = Number(v);
      if (!(n >= 0 && n <= ws.colorCount) || Math.floor(n) !== n) {
        throw new Error("wang_id[" + i + "] = " + v + " is not a color index 0-" + ws.colorCount);
      }
      return n;
    });
  }

  return {
    get_terrain_sets: function(params) {
      var map = requireMap();
      var ts = requireTileset(map, params.tileset);
      return { tileset: ts.name, terrainSets: ts.wangSets.map(describeWangSet) };
    },

    get_terrain_set_info: function(params) {
      var map = requireMap();
      if (!params.name) throw new Error("name is required");
      var ts = requireTileset(map, params.tileset);
      var ws = requireWangSet(ts, params.name);

      var info = describeWangSet(ws);
      var limit = params.limit || 500;
      var tileAssignments = [];
      var total = 0;
      var tilesArr = ts.tiles;
      for (var i = 0; i < tilesArr.length; i++) {
        var wangId = ws.wangId(tilesArr[i]);
        if (wangId && wangId.some(function (v) { return v > 0; })) {
          total++;
          if (tileAssignments.length < limit) tileAssignments.push({ tileId: tilesArr[i].id, wangId: wangId });
        }
      }
      info.taggedTileCount = total;
      info.tileAssignments = tileAssignments;
      if (total > tileAssignments.length) info.truncated = true;
      info.wangIdOrder = "[top, topRight, right, bottomRight, bottom, bottomLeft, left, topLeft]; 0 = no terrain";

      return info;
    },

    add_terrain_set: function(params) {
      var map = requireMap();
      if (!params.name) throw new Error("name is required");
      var ts = requireTileset(map, params.tileset);
      if (findWangSet(ts, params.name)) throw new Error("Terrain set '" + params.name + "' already exists");

      var typeMap = { corner: WangSet.Corner, edge: WangSet.Edge, mixed: WangSet.Mixed };
      var typeName = String(params.type || "corner").toLowerCase();
      var type = typeMap[typeName];
      if (type === undefined) {
        throw new Error("Invalid terrain set type: " + params.type + ". Use: corner, edge, mixed");
      }

      var ws = ts.addWangSet(params.name, type);
      tilesetEdited(ts);

      return {
        success: true,
        tileset: ts.name,
        name: ws.name,
        type: wangTypeName(ws.type)
      };
    },

    remove_terrain_set: function(params) {
      var map = requireMap();
      if (!params.name) throw new Error("name is required");
      var ts = requireTileset(map, params.tileset);
      var ws = requireWangSet(ts, params.name);

      ts.removeWangSet(ws);
      tilesetEdited(ts);

      return { success: true, tileset: ts.name, name: params.name };
    },

    add_terrain_color: function(params) {
      var map = requireMap();
      if (!params.terrain_set) throw new Error("terrain_set is required");
      if (!params.name) throw new Error("name is required");
      var ts = requireTileset(map, params.tileset);
      var ws = requireWangSet(ts, params.terrain_set);

      for (var i = 1; i <= ws.colorCount; i++) {
        if (wangColorName(ws, i).toLowerCase() === String(params.name).toLowerCase()) {
          warn("A terrain named '" + params.name + "' already exists (index " + i + "). Use the index to choose one");
          break;
        }
      }

      // The scripting API exposes Wang colors only by count and name.
      ws.colorCount = ws.colorCount + 1;
      var index = ws.colorCount;
      ws.setColorName(index, params.name);
      tilesetEdited(ts);

      var result = {
        success: true,
        tileset: ts.name,
        terrainSet: ws.name,
        colorName: params.name,
        index: index,
        colorCount: ws.colorCount
      };
      if (params.color || params.probability !== undefined) {
        result.note = "Tiled's scripting API cannot set a terrain's display color or probability; " +
          "Tiled assigned a default color. Change it in the Terrain Sets panel if needed.";
      }
      return result;
    },

    remove_terrain_color: function(params) {
      var map = requireMap();
      if (!params.terrain_set) throw new Error("terrain_set is required");
      if (params.index === undefined) throw new Error("color index is required");
      var ts = requireTileset(map, params.tileset);
      var ws = requireWangSet(ts, params.terrain_set);

      var index = params.index;
      var count = ws.colorCount;
      if (index < 1 || index > count) throw new Error("Color index must be 1-" + count);

      // No API to delete a color in the middle: clear it from all tiles, shift
      // higher colors down by one (tile assignments and names), then drop the
      // last color.
      var removedName = wangColorName(ws, index);
      var tilesArr = ts.tiles;
      var updated = 0;
      for (var i = 0; i < tilesArr.length; i++) {
        var id = ws.wangId(tilesArr[i]);
        var changed = false;
        var newId = id.map(function (v) {
          if (v === index) { changed = true; return 0; }
          if (v > index) { changed = true; return v - 1; }
          return v;
        });
        if (changed) {
          ws.setWangId(tilesArr[i], newId);
          updated++;
        }
      }
      for (var c = index; c < count; c++) ws.setColorName(c, wangColorName(ws, c + 1));
      ws.colorCount = count - 1;
      tilesetEdited(ts);

      return {
        success: true,
        tileset: ts.name,
        terrainSet: ws.name,
        removed: removedName,
        tilesUpdated: updated,
        colorCount: ws.colorCount,
        note: index < count ? "Colors above index " + index + " moved down by one" : undefined
      };
    },

    set_terrain_tile: function(params) {
      var map = requireMap();
      if (!params.terrain_set) throw new Error("terrain_set is required");
      if (params.tile_id === undefined) throw new Error("tile_id is required");
      if (!params.wang_id) throw new Error("wang_id is required");
      var ts = requireTileset(map, params.tileset);
      var ws = requireWangSet(ts, params.terrain_set);
      var tile = getTileFromTileset(ts, params.tile_id);

      var wangId = wangIdFromParam(ws, params.wang_id);
      ws.setWangId(tile, wangId);
      tilesetEdited(ts);

      // Positions the set type does not use make the tile match nothing.
      var unused = ws.type === WangSet.Corner ? 0 : ws.type === WangSet.Edge ? 1 : -1;
      if (unused >= 0 && wangId.some(function (v, i) { return v > 0 && i % 2 === unused; })) {
        warn("This is " + (unused ? "an edge" : "a corner") + " set: only the positions " +
          (unused ? "top, right, bottom and left" : "topRight, bottomRight, bottomLeft and topLeft") +
          " may have a color. Set the others to 0, or the tile will not be used");
      }

      return {
        success: true,
        tileset: ts.name,
        terrainSet: ws.name,
        tileId: params.tile_id,
        wangId: ws.wangId(tile)
      };
    }
  };
}

// ══════════════════════════════════════════════════════════════════════════
// Editor Commands
// ══════════════════════════════════════════════════════════════════════════

function getEditorCommands() {
  // Actions that are meant to change the map; the answer says whether they did.
  var EDIT_ACTIONS = { Undo: 1, Redo: 1, Cut: 1, Paste: 1, PasteInPlace: 1, Delete: 1, AutoMap: 1 };

  // Actions that open a modal dialog; triggering them would block Tiled (and
  // this extension) until a human closes the dialog.
  var DIALOG_ACTIONS = {
    About: 1, AboutQt: 1, AddExternalTileset: 1, AddFolderToProject: 1, AddAnotherMap: 1, AddMap: 1,
    CustomTypesEditor: 1, Donate: 1, EditCommands: 1, ExportAs: 1, ExportAsImage: 1, GoToTile: 1,
    LayerProperties: 1, LoadWorld: 1, MapProperties: 1, NewMap: 1, NewProject: 1, NewTileset: 1,
    NewWorld: 1, OffsetMap: 1, Open: 1, OpenFileInProject: 1, Preferences: 1, ProjectProperties: 1,
    Quit: 1, RenameProperty: 1, ResizeMap: 1, SaveAs: 1, SearchActions: 1, TilesetProperties: 1,
    WorldProperties: 1, EditTilesetParameters: 1
  };

  return {
    ping: function(_params) {
      return { pong: true, timestamp: Date.now() };
    },

    get_editor_info: function(_params) {
      var info = {
        version: tiled.version,
        qtVersion: tiled.qtVersion,
        platform: tiled.platform,
        arch: tiled.arch,
        extensionVersion: EXTENSION_VERSION,
        extensionFile: EXTENSION_FILE || null,
        extensionsPath: tiled.extensionsPath,
        commandCount: router.getMethodList().length
      };

      if (tiled.activeAsset) {
        info.activeAsset = {
          fileName: tiled.activeAsset.fileName || null,
          isTileMap: tiled.activeAsset.isTileMap,
          isTileset: tiled.activeAsset.isTileset,
          modified: isModified(tiled.activeAsset)
        };
      }

      info.openAssetCount = tiled.openAssets ? tiled.openAssets.length : 0;
      if (tiled.projectFilePath) info.projectFilePath = tiled.projectFilePath;

      return info;
    },

    get_open_assets: function(_params) {
      var assets = [];
      var openAssets = tiled.openAssets;
      for (var i = 0; i < openAssets.length; i++) {
        var asset = openAssets[i];
        assets.push({
          fileName: asset.fileName || null,
          type: asset.isTileMap ? "map" : asset.isTileset ? "tileset" : "other",
          isTileMap: asset.isTileMap,
          isActive: asset === tiled.activeAsset,
          modified: isModified(asset)
        });
      }
      return { assets: assets };
    },

    trigger_action: function(params) {
      if (!params.action) throw new Error("action is required");
      var actions = tiled.actions;
      if (params.action === "list") return { actions: actions };
      if (actions.indexOf(params.action) < 0) {
        var lower = params.action.toLowerCase();
        var similar = actions.filter(function (a) { return a.toLowerCase().indexOf(lower) >= 0; }).slice(0, 15);
        throw new Error("Unknown action: " + params.action +
          (similar.length ? ". Similar: " + similar.join(", ") : ". Call trigger_action with action 'list' to see all"));
      }
      if (DIALOG_ACTIONS[params.action] && !params.allow_dialog) {
        throw new Error("Action '" + params.action + "' opens a dialog and would block Tiled until a person closes it. " +
          "Use the dedicated tool instead (e.g. save_map with file_path, export_map, render_map_to_image), " +
          "or pass allow_dialog: true if someone is at the editor");
      }
      var result = { success: true, action: params.action };
      var map = tiled.activeAsset;
      if (!EDIT_ACTIONS[params.action] || !map || !map.isTileMap) {
        tiled.trigger(params.action);
        return result;
      }
      _lastTilesetEdit = null;
      result.changed = changesMap(map, function () { tiled.trigger(params.action); });
      if (result.changed === false) {
        warn("The map did not change. Nothing was selected, on the clipboard or left to undo" +
          (params.action === "Paste" ? "; pasting tiles only picks them up as a stamp for the mouse" : ""));
      }
      return result;
    },

    log_message: function(params) {
      var msg = params.message || "";
      tiled.log("[MCP] " + msg);
      return { success: true };
    },

    get_current_tool: function(_params) {
      var tool = tiled.mapEditor ? tiled.mapEditor.selectedTool : null;
      return {
        currentTool: tool ? (tool.name || null) : null,
        shortName: tool ? (tool.shortName || null) : null
      };
    },

    set_active_asset: function(params) {
      if (!params.file_path) throw new Error("file_path is required");
      var asset = findOpenAsset(params.file_path);
      if (!asset) throw new Error("Asset not open: " + params.file_path);
      tiled.activeAsset = asset;
      return { success: true, fileName: asset.fileName };
    },

    get_selected_objects: function(_params) {
      var map = requireMap();
      var selected = map.selectedObjects.map(function (obj) {
        var info = describeObject(obj);
        info.layer = obj.layer ? obj.layer.name : null;
        return info;
      });
      return { selectedObjects: selected, count: selected.length };
    },

    get_selected_area: function(_params) {
      var map = requireMap();
      var area = map.selectedArea;
      var rect = area ? area.boundingRect : null;
      if (!rect || rect.width === 0 || rect.height === 0) {
        return { hasSelection: false };
      }
      var rects = [];
      try {
        var parts = area.get().rects;
        for (var i = 0; i < parts.length && i < 100; i++) {
          rects.push({ x: parts[i].x, y: parts[i].y, width: parts[i].width, height: parts[i].height });
        }
      } catch (e) {
        // older Tiled: bounding rect only
      }
      return {
        hasSelection: true,
        boundingRect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        rects: rects
      };
    },

    reload_extension: function(_params) {
      // There is no "reload extensions" action; Tiled reloads extensions when
      // a file in the extensions folder changes. Re-write this file after the
      // response has been sent to trigger that.
      if (!EXTENSION_FILE || !File.exists(EXTENSION_FILE)) {
        throw new Error("Extension file location unknown; restart Tiled to reload extensions");
      }
      _afterResponse = function () {
        var src = new TextFile(EXTENSION_FILE, TextFile.ReadOnly);
        var content = src.readAll();
        src.close();
        var out = new TextFile(EXTENSION_FILE, TextFile.WriteOnly);
        out.write(content);
        out.commit();
      };
      return {
        success: true,
        note: "Tiled reloads its extensions now; the connection is re-established within a few seconds. " +
          "Tiled also reloads automatically whenever tiled_mcp_pro.js changes."
      };
    }
  };
}

// ══════════════════════════════════════════════════════════════════════════
// Project Commands
// ══════════════════════════════════════════════════════════════════════════

function getProjectCommands() {
  function globToRegExp(glob) {
    var re = String(glob).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
    return new RegExp("^" + re + "$", "i");
  }

  return {
    get_project_info: function(_params) {
      var info = {
        hasProject: false
      };

      var project = tiled.project;
      if (project && (project.fileName || tiled.projectFilePath)) {
        info.hasProject = true;
        info.fileName = project.fileName || tiled.projectFilePath || null;
        info.extensionsPath = project.extensionsPath || null;
        info.automappingRulesFile = project.automappingRulesFile || null;
        info.folders = project.folders ? project.folders.slice(0) : [];
      }

      info.openAssets = tiled.openAssets.map(function (a) {
        return { fileName: a.fileName || null, isTileMap: a.isTileMap };
      });

      return info;
    },

    list_files: function(params) {
      if (!params.directory) throw new Error("directory is required");

      var dir = String(params.directory).replace(/\\/g, "/").replace(/\/+$/, "");
      if (!File.exists(dir)) throw new Error("Directory not found: " + params.directory);
      var filter = params.filter || "*";
      var filterRe = globToRegExp(filter);
      var recursive = params.recursive || false;
      var limit = params.limit || 2000;
      var truncated = false;

      var files = [];
      // QDir filters: Dirs=1, Files=2, NoDotAndDotDot=0x1000
      var DIRS = 0x001 | 0x1000;
      var FILES = 0x002 | 0x1000;

      function listDir(path, depth) {
        var subdirs = File.directoryEntries(path, DIRS);
        var entries = File.directoryEntries(path, FILES);
        for (var i = 0; i < entries.length; i++) {
          if (files.length >= limit) { truncated = true; return; }
          if (filterRe.test(entries[i])) {
            files.push({ path: path + "/" + entries[i], type: "file", name: entries[i] });
          }
        }
        for (var j = 0; j < subdirs.length; j++) {
          if (files.length >= limit) { truncated = true; return; }
          var sub = path + "/" + subdirs[j];
          files.push({ path: sub, type: "directory", name: subdirs[j] });
          if (recursive && depth < 10) listDir(sub, depth + 1);
        }
      }

      listDir(dir, 0);

      return { directory: dir, files: files, count: files.length, truncated: truncated };
    },

    read_file: function(params) {
      if (!params.file_path) throw new Error("file_path is required");
      if (!File.exists(params.file_path)) throw new Error("File not found: " + params.file_path);

      var file = new TextFile(params.file_path, TextFile.ReadOnly);
      var content = file.readAll();
      file.close();

      return {
        file_path: params.file_path,
        content: content,
        size: content.length
      };
    },

    write_file: function(params) {
      if (!params.file_path) throw new Error("file_path is required");
      if (params.content === undefined) throw new Error("content is required");

      var open = findOpenAsset(params.file_path);
      if (open && isModified(open)) {
        warn("This file is open in Tiled with unsaved changes. Saving it there will overwrite what was written now");
      }
      ensureParentDir(params.file_path);
      var file = new TextFile(params.file_path, TextFile.WriteOnly);
      file.write(String(params.content));
      file.commit();

      return {
        success: true,
        file_path: params.file_path,
        size: String(params.content).length
      };
    },

    file_exists: function(params) {
      if (!params.file_path) throw new Error("file_path is required");
      return {
        file_path: params.file_path,
        exists: File.exists(params.file_path)
      };
    },

    get_worlds: function(_params) {
      var worlds = [];
      var tiledWorlds = tiled.worlds || [];
      for (var i = 0; i < tiledWorlds.length; i++) {
        var world = tiledWorlds[i];
        var entries = world.allMaps ? world.allMaps() : (world.maps || []);
        var maps = [];
        for (var j = 0; j < entries.length; j++) {
          var wm = entries[j];
          maps.push({
            fileName: wm.fileName,
            rect: wm.rect ? { x: wm.rect.x, y: wm.rect.y, width: wm.rect.width, height: wm.rect.height } : null
          });
        }
        worlds.push({ fileName: world.fileName, maps: maps });
      }
      return { worlds: worlds };
    },

    open_file: function(params) {
      if (!params.file_path) throw new Error("file_path is required");
      var existing = findOpenAsset(params.file_path);
      if (existing) {
        tiled.activeAsset = existing;
        return { success: true, fileName: existing.fileName, isTileMap: existing.isTileMap, alreadyOpen: true };
      }
      if (!File.exists(params.file_path)) throw new Error("File not found: " + params.file_path);
      var asset = tiled.open(params.file_path);
      if (!asset) throw new Error("Failed to open: " + params.file_path);
      warnMissingFiles(asset);
      warnUnknownTypes(asset);
      return {
        success: true,
        fileName: asset.fileName,
        isTileMap: asset.isTileMap,
        isTileset: asset.isTileset
      };
    },

    close_file: function(params) {
      if (!params.file_path) throw new Error("file_path is required");
      var asset = findOpenAsset(params.file_path);
      if (!asset) throw new Error("Asset not open: " + params.file_path);
      var discarded = isModified(asset);
      tiled.close(asset);
      return { success: true, fileName: params.file_path, discardedChanges: discarded };
    }
  };
}

// ══════════════════════════════════════════════════════════════════════════
// Image Commands
// ══════════════════════════════════════════════════════════════════════════

function getImageCommands() {
  /** Copy an indexed / mono image into a 32-bit one so any color can be drawn. */
  function toArgbImage(img) {
    if (img.depth >= 24) return img;
    var out = new Image(img.width, img.height, Image.Format_ARGB32);
    for (var y = 0; y < img.height; y++) {
      for (var x = 0; x < img.width; x++) out.setPixel(x, y, img.pixel(x, y));
    }
    return out;
  }

  /** 8-digit colors are #AARRGGBB in Tiled; the CSS order gives opaque yellow. */
  function warnCssAlpha(color) {
    if (/^#ffffff00$/i.test(String(color))) {
      warn("'" + color + "' is read as #AARRGGBB: opaque yellow. For a transparent background use '#00ffffff'");
    }
  }

  function checkRect(img, x, y, w, h) {
    if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > img.width || y + h > img.height) {
      throw new Error("Region " + x + "," + y + " " + w + "x" + h + " is outside the image (" + img.width + "x" + img.height + ")");
    }
  }

  return {
    create_image: function(params) {
      if (!params.width || !params.height) {
        throw new Error("width and height are required");
      }
      if (!params.output_path) throw new Error("output_path is required");

      var img = new Image(params.width, params.height, Image.Format_ARGB32);
      img.fill(params.fill_color || "#00000000");
      warnCssAlpha(params.fill_color);
      saveImage(img, params.output_path);

      return {
        success: true,
        output_path: params.output_path,
        width: img.width,
        height: img.height
      };
    },

    load_image_info: function(params) {
      if (!params.file_path) throw new Error("file_path is required");
      var img = loadImage(params.file_path);
      return {
        file_path: params.file_path,
        width: img.width,
        height: img.height,
        depth: img.depth
      };
    },

    get_pixel: function(params) {
      if (!params.file_path) throw new Error("file_path is required");
      if (params.x === undefined || params.y === undefined) {
        throw new Error("x and y are required");
      }

      var img = loadImage(params.file_path);
      if (params.x < 0 || params.x >= img.width || params.y < 0 || params.y >= img.height) {
        throw new Error("Coordinates out of bounds (image is " + img.width + "x" + img.height + ")");
      }

      var argb = img.pixel(params.x, params.y) >>> 0;
      var hex = ("00000000" + argb.toString(16)).slice(-8);
      return {
        x: params.x,
        y: params.y,
        color: "#" + hex,
        alpha: (argb >>> 24) & 0xff,
        rgb: "#" + hex.slice(2)
      };
    },

    set_pixels: function(params) {
      if (!params.file_path) throw new Error("file_path is required");
      if (!params.pixels || !Array.isArray(params.pixels)) {
        throw new Error("pixels array is required");
      }
      var output = params.output_path || params.file_path;

      var img = loadImage(params.file_path);
      img = toArgbImage(img);
      var modified = 0;
      var skipped = 0;
      for (var i = 0; i < params.pixels.length; i++) {
        var p = params.pixels[i];
        if (p.x >= 0 && p.x < img.width && p.y >= 0 && p.y < img.height) {
          setImagePixel(img, p.x, p.y, p.color);
          modified++;
        } else {
          skipped++;
        }
      }

      saveImage(img, output);

      return {
        success: true,
        output_path: output,
        pixelsModified: modified,
        pixelsOutOfBounds: skipped
      };
    },

    fill_image_rect: function(params) {
      if (!params.file_path) throw new Error("file_path is required");
      if (params.x === undefined || params.y === undefined) {
        throw new Error("x and y are required");
      }
      if (!params.width || !params.height) {
        throw new Error("width and height are required");
      }
      if (!params.color) throw new Error("color is required");
      var output = params.output_path || params.file_path;

      var img = loadImage(params.file_path);
      img = toArgbImage(img);
      var x0 = Math.max(0, params.x), y0 = Math.max(0, params.y);
      var x1 = Math.min(img.width, params.x + params.width), y1 = Math.min(img.height, params.y + params.height);
      if (x1 <= x0 || y1 <= y0) {
        throw new Error("The region is outside the image (" + img.width + "x" + img.height + "); nothing was changed");
      }
      for (var py = y0; py < y1; py++) {
        for (var px = x0; px < x1; px++) {
          setImagePixel(img, px, py, params.color);
        }
      }

      saveImage(img, output);

      return {
        success: true,
        output_path: output,
        region: { x: x0, y: y0, width: Math.max(0, x1 - x0), height: Math.max(0, y1 - y0) }
      };
    },

    copy_image_region: function(params) {
      if (!params.source_path) throw new Error("source_path is required");
      if (!params.output_path) throw new Error("output_path is required");
      if (params.x === undefined || params.y === undefined) {
        throw new Error("x and y are required");
      }
      if (!params.width || !params.height) {
        throw new Error("width and height are required");
      }

      var src = loadImage(params.source_path);
      checkRect(src, params.x, params.y, params.width, params.height);
      var region = src.copy(params.x, params.y, params.width, params.height);
      if (params.scale && params.scale !== 1) {
        region = region.scaled(Math.round(region.width * params.scale), Math.round(region.height * params.scale),
          Image.IgnoreAspectRatio, Image.FastTransformation);
      }
      saveImage(region, params.output_path);

      return {
        success: true,
        output_path: params.output_path,
        width: region.width,
        height: region.height
      };
    },

    generate_tileset_image: function(params) {
      if (!params.output_path) throw new Error("output_path is required");
      if (!params.tile_width || !params.tile_height) {
        throw new Error("tile_width and tile_height are required");
      }
      if (!params.columns || !params.rows) {
        throw new Error("columns and rows are required");
      }

      var spacing = params.spacing || 0;
      var margin = params.margin || 0;
      var tw = params.tile_width, th = params.tile_height;

      var totalW = margin * 2 + params.columns * tw + (params.columns - 1) * spacing;
      var totalH = margin * 2 + params.rows * th + (params.rows - 1) * spacing;

      var img = new Image(totalW, totalH, Image.Format_ARGB32);
      img.fill(params.background_color || "#00000000");
      warnCssAlpha(params.background_color);

      if (params.draw_grid) {
        // Outline every tile cell (1 px border inside the cell).
        var gridColor = params.grid_color || "#cccccc";
        for (var row = 0; row < params.rows; row++) {
          for (var col = 0; col < params.columns; col++) {
            var cx = margin + col * (tw + spacing);
            var cy = margin + row * (th + spacing);
            for (var dx = 0; dx < tw; dx++) {
              setImagePixel(img, cx + dx, cy, gridColor);
              setImagePixel(img, cx + dx, cy + th - 1, gridColor);
            }
            for (var dy = 0; dy < th; dy++) {
              setImagePixel(img, cx, cy + dy, gridColor);
              setImagePixel(img, cx + tw - 1, cy + dy, gridColor);
            }
          }
        }
      }

      saveImage(img, params.output_path);

      return {
        success: true,
        output_path: params.output_path,
        imageWidth: totalW,
        imageHeight: totalH,
        tileCount: params.columns * params.rows
      };
    }
  };
}

// ══════════════════════════════════════════════════════════════════════════
// Export Commands
// ══════════════════════════════════════════════════════════════════════════

function getExportCommands() {
  function exportWith(map, outputPath, formatName) {
    if (map.fileName && sameFile(map.fileName, outputPath)) {
      var ownExtensions = { tmx: ["tmx", "xml"], json: ["json", "tmj"], js: ["js"] }[formatName] || [];
      if (formatName && ownExtensions.indexOf(map.fileName.split(".").pop().toLowerCase()) < 0) {
        throw new Error("That is the open map's own file. Exporting " + formatName + " there would replace the map; use another path");
      }
    }
    checkNotOpenModified(outputPath, map);
    writeMapFile(map, outputPath, formatName);
    var result = { success: true, output_path: outputPath, format: formatName || "(from file extension)" };
    if (formatName === "csv") describeCsv(map, outputPath, result);
    return result;
  }

  /** Tiled writes one CSV file per tile layer when there are several. */
  function describeCsv(map, outputPath, result) {
    var names = [], others = 0;
    eachLayer(map, function (layer) {
      if (layer.isTileLayer) names.push(layer.name);
      else if (!layer.isGroupLayer) others++;
    });
    var path = String(outputPath).replace(/\\/g, "/");
    var dot = path.lastIndexOf(".");
    if (dot <= path.lastIndexOf("/")) dot = path.length;
    result.files = (names.length === 1 ? [path] : names.map(function (n) {
      return path.substring(0, dot) + "_" + n + path.substring(dot);
    })).filter(function (f) { return File.exists(f); });
    if (names.length > 1) warn("One file per tile layer was written (see files), not " + outputPath);
    if (others) warn("CSV holds tile layers only; " + others + " other layers were not exported");
  }

  return {
    get_export_formats: function(_params) {
      var mapFormats = tiled.mapFormats.map(function (name) {
        var fmt = tiled.mapFormat(name);
        var filter = (fmt && fmt.nameFilter) || ""; // since Tiled 1.11.1
        return {
          name: name,
          description: filter.replace(/\s*\([^()]*\)\s*$/, "") || null,
          extension: (/\*\.(\w+)/.exec(filter) || [])[1] || null,
          canRead: fmt ? fmt.canRead : false,
          canWrite: fmt ? fmt.canWrite : false
        };
      });

      var tilesetFormats = tiled.tilesetFormats.map(function (name) {
        var fmt = tiled.tilesetFormat(name);
        var filter = (fmt && fmt.nameFilter) || "";
        return {
          name: name,
          description: filter.replace(/\s*\([^()]*\)\s*$/, "") || null,
          extension: (/\*\.(\w+)/.exec(filter) || [])[1] || null,
          canRead: fmt ? fmt.canRead : false,
          canWrite: fmt ? fmt.canWrite : false
        };
      });

      return {
        mapFormats: mapFormats,
        tilesetFormats: tilesetFormats
      };
    },

    export_map: function(params) {
      var map = requireMap();
      if (!params.output_path) throw new Error("output_path is required");
      if (params.format && !tiled.mapFormat(params.format)) {
        throw new Error("Map format not found: " + params.format + ". Available: " + tiled.mapFormats.join(", "));
      }
      return exportWith(map, params.output_path, params.format || null);
    },

    export_tileset: function(params) {
      if (!params.tileset) throw new Error("tileset name is required");
      if (!params.output_path) throw new Error("output_path is required");

      var map = requireMap();
      var ts = requireTileset(map, params.tileset);

      var format = params.format ? tiled.tilesetFormat(params.format) : tiled.tilesetFormatForFile(params.output_path);
      if (!format) {
        throw new Error("Tileset format not found: " + (params.format || params.output_path) +
          ". Available: " + tiled.tilesetFormats.join(", "));
      }
      if (!format.canWrite) {
        throw new Error("Tileset format '" + (params.format || format.name) + "' does not support writing");
      }

      ensureParentDir(params.output_path);
      var error = format.write(ts, params.output_path);
      if (error) throw new Error("Failed to export tileset: " + error);

      return {
        success: true,
        output_path: params.output_path,
        tileset: ts.name,
        format: params.format || format.name
      };
    },

    export_as_image: function(params) {
      if (!params.output_path) throw new Error("output_path is required");
      var map = requireMap();
      var img = map.toImage();
      if (!img || img.width === 0) throw new Error("Failed to render map to image (is the map empty?)");
      var scale = params.scale;
      if (scale && scale !== 1) {
        img = img.scaled(Math.max(1, Math.round(img.width * scale)), Math.max(1, Math.round(img.height * scale)),
          Image.KeepAspectRatio, scale < 1 ? Image.SmoothTransformation : Image.FastTransformation);
      }
      saveImage(img, params.output_path);
      return { success: true, output_path: params.output_path, width: img.width, height: img.height };
    },

    export_map_to_json: function(params) {
      var map = requireMap();
      if (!params.output_path) throw new Error("output_path is required");
      return exportWith(map, params.output_path, "json");
    },

    export_map_to_lua: function(params) {
      var map = requireMap();
      if (!params.output_path) throw new Error("output_path is required");
      return exportWith(map, params.output_path, "lua");
    },

    export_map_to_csv: function(params) {
      var map = requireMap();
      if (!params.output_path) throw new Error("output_path is required");
      return exportWith(map, params.output_path, "csv");
    }
  };
}

// ══════════════════════════════════════════════════════════════════════════
// Analysis Commands
// ══════════════════════════════════════════════════════════════════════════

function getAnalysisCommands() {
  return {
    get_map_statistics: function(_params) {
      var map = requireMap();

      var tileLayerCount = 0;
      var objectLayerCount = 0;
      var groupLayerCount = 0;
      var imageLayerCount = 0;
      var totalObjects = 0;
      var totalTilesPlaced = 0;
      var emptyTiles = 0;
      var totalCells = 0;
      var tilesetUsage = {};

      function analyzeLayer(layer) {
        if (layer.isTileLayer) {
          tileLayerCount++;
          var bounds = layerBounds(map, layer);
          var placed = 0;
          eachTile(map, layer, function (x, y) {
            placed++;
            var tile = layer.tileAt(x, y);
            if (tile && tile.tileset) {
              tilesetUsage[tile.tileset.name] = (tilesetUsage[tile.tileset.name] || 0) + 1;
            }
          });
          totalTilesPlaced += placed;
          totalCells += bounds.width * bounds.height;
          emptyTiles += bounds.width * bounds.height - placed;
        } else if (layer.isObjectLayer) {
          objectLayerCount++;
          totalObjects += layer.objectCount;
        } else if (layer.isGroupLayer) {
          groupLayerCount++;
          for (var i = 0; i < layer.layerCount; i++) {
            analyzeLayer(layer.layerAt(i));
          }
        } else if (layer.isImageLayer) {
          imageLayerCount++;
        }
      }

      for (var i = 0; i < map.layerCount; i++) {
        analyzeLayer(map.layerAt(i));
      }

      var fillPercentage = totalCells > 0
        ? Math.round((totalTilesPlaced / totalCells) * 10000) / 100
        : 0;

      return {
        mapSize: { width: map.width, height: map.height },
        tileSize: { width: map.tileWidth, height: map.tileHeight },
        pixelSize: {
          width: map.width * map.tileWidth,
          height: map.height * map.tileHeight
        },
        layers: {
          total: tileLayerCount + objectLayerCount + groupLayerCount + imageLayerCount,
          tileLayers: tileLayerCount,
          objectLayers: objectLayerCount,
          groupLayers: groupLayerCount,
          imageLayers: imageLayerCount
        },
        tiles: {
          placed: totalTilesPlaced,
          empty: emptyTiles,
          totalCells: totalCells,
          fillPercentage: fillPercentage
        },
        objects: {
          total: totalObjects
        },
        tilesets: {
          count: map.tilesets.length,
          usage: tilesetUsage
        }
      };
    },

    get_layer_statistics: function(params) {
      var map = requireMap();
      if (!params.layer) throw new Error("layer is required");

      var layer = requireLayer(map, params.layer);

      var result = {
        name: layer.name,
        visible: layer.visible,
        locked: layer.locked,
        opacity: layer.opacity
      };

      if (layer.isTileLayer) {
        result.type = "tilelayer";
        var placed = 0;
        var tileIds = {};
        var bounds = layerBounds(map, layer);
        var cells = bounds.width * bounds.height;

        // The same local ID in two tilesets is two different tiles.
        eachTile(map, layer, function (x, y, cell) {
          placed++;
          var tile = layer.tileAt(x, y);
          var tilesetName = tile && tile.tileset ? tile.tileset.name : null;
          var key = tilesetName + "#" + cell.tileId;
          if (!tileIds[key]) tileIds[key] = { tileId: cell.tileId, tileset: tilesetName, count: 0 };
          tileIds[key].count++;
        });

        result.tilesPlaced = placed;
        result.tilesEmpty = cells - placed;
        result.uniqueTileIds = Object.keys(tileIds).length;
        result.fillPercentage =
          cells > 0 ? Math.round((placed / cells) * 10000) / 100 : 0;

        result.mostUsedTiles = Object.values(tileIds)
          .sort(function (a, b) { return b.count - a.count; })
          .slice(0, 10);
      } else if (layer.isObjectLayer) {
        result.type = "objectgroup";
        result.objectCount = layer.objectCount;

        var classCounts = {};
        var shapeCounts = {};
        var objs = layer.objects;
        for (var oi = 0; oi < objs.length; oi++) {
          var obj = objs[oi];
          var cls = obj.className || "(none)";
          classCounts[cls] = (classCounts[cls] || 0) + 1;
          var shp = SHAPE_NAMES[obj.shape] || String(obj.shape);
          shapeCounts[shp] = (shapeCounts[shp] || 0) + 1;
        }
        result.classCounts = classCounts;
        result.shapeCounts = shapeCounts;
      }

      return result;
    },

    validate_map: function(params) {
      var map = requireMap();
      var issues = [];

      function checkLayers(parent) {
        for (var i = 0; i < parent.layerCount; i++) {
          var layer = parent.layerAt(i);

          if (layer.isTileLayer) {
            var hasContent = layer.region().boundingRect.width > 0;
            if (!hasContent) {
              issues.push({
                type: "warning",
                category: "empty_layer",
                message: "Tile layer '" + layer.name + "' has no tiles placed"
              });
            }
          }

          if (layer.isObjectLayer && layer.objectCount === 0) {
            issues.push({
              type: "info",
              category: "empty_layer",
              message: "Object layer '" + layer.name + "' has no objects"
            });
          }

          if (layer.isGroupLayer) {
            if (layer.layerCount === 0) {
              issues.push({
                type: "info",
                category: "empty_layer",
                message: "Group layer '" + layer.name + "' has no children"
              });
            }
            checkLayers(layer);
          }
        }
      }
      checkLayers(map);

      var usedTilesets = {};
      function collectUsedTilesets(parent) {
        for (var i = 0; i < parent.layerCount; i++) {
          var layer = parent.layerAt(i);
          if (layer.isTileLayer) {
            eachTile(map, layer, function (x, y) {
              var tile = layer.tileAt(x, y);
              if (tile && tile.tileset) usedTilesets[tile.tileset.name] = true;
            });
          }
          if (layer.isGroupLayer) collectUsedTilesets(layer);
        }
      }
      collectUsedTilesets(map);

      var tilesets = map.tilesets;
      for (var ti = 0; ti < tilesets.length; ti++) {
        if (!usedTilesets[tilesets[ti].name]) {
          issues.push({
            type: "warning",
            category: "unused_tileset",
            message: "Tileset '" + tilesets[ti].name + "' is not used by any tile layer"
          });
        }
      }

      for (var mi = 0; mi < tilesets.length; mi++) {
        if (!tilesets[mi].isCollection && tilesets[mi].imageFileName && tilesets[mi].imageWidth === 0 &&
            File.exists(tilesets[mi].imageFileName)) {
          issues.push({
            type: "error",
            category: "missing_image",
            message: "Tileset '" + tilesets[mi].name + "' has a broken image"
          });
        }
      }
      missingFiles(map).forEach(function (m) {
        issues.push({ type: "error", category: m.category, message: m.message });
      });

      if (isModified(map)) {
        issues.push({
          type: "info",
          category: "unsaved",
          message: "Map has unsaved changes"
        });
      }

      if (!map.fileName) {
        issues.push({
          type: "warning",
          category: "no_filename",
          message: "Map has not been saved to a file yet"
        });
      }

      return {
        valid: issues.filter(function (i) { return i.type === "error"; }).length === 0,
        issues: issues,
        errorCount: issues.filter(function (i) { return i.type === "error"; }).length,
        warningCount: issues.filter(function (i) { return i.type === "warning"; }).length,
        infoCount: issues.filter(function (i) { return i.type === "info"; }).length
      };
    },

    compare_layers: function(params) {
      var map = requireMap();
      if (!params.layer_a) throw new Error("layer_a is required");
      if (!params.layer_b) throw new Error("layer_b is required");

      var a = requireLayer(map, params.layer_a);
      var b = requireLayer(map, params.layer_b);
      if (!a.isTileLayer || !b.isTileLayer) {
        throw new Error("Both layers must be tile layers");
      }

      var matching = 0;
      var different = 0;
      var onlyInA = 0;
      var onlyInB = 0;
      var differences = [];

      var area = checkArea(map, unionBounds(layerBounds(map, a), layerBounds(map, b)));
      for (var y = area.y; y < area.y + area.height; y++) {
        for (var x = area.x; x < area.x + area.width; x++) {
          var cellA = a.cellAt(x, y);
          var cellB = b.cellAt(x, y);
          var aEmpty = !cellA || cellA.tileId === -1;
          var bEmpty = !cellB || cellB.tileId === -1;

          if (aEmpty && bEmpty) {
            matching++;
          } else if (aEmpty) {
            onlyInB++;
            if (differences.length < 100) {
              differences.push({ x: x, y: y, type: "only_in_b" });
            }
          } else if (bEmpty) {
            onlyInA++;
            if (differences.length < 100) {
              differences.push({ x: x, y: y, type: "only_in_a" });
            }
          } else if (cellKey(a, x, y) === cellKey(b, x, y)) {
            matching++;
          } else {
            different++;
            if (differences.length < 100) {
              differences.push({
                x: x,
                y: y,
                type: "different",
                tileIdA: cellA.tileId,
                tileIdB: cellB.tileId,
                tileA: cellKey(a, x, y),
                tileB: cellKey(b, x, y)
              });
            }
          }
        }
      }

      var total = area.width * area.height;

      return {
        layerA: params.layer_a,
        layerB: params.layer_b,
        totalCells: total,
        matching: matching,
        different: different,
        onlyInA: onlyInA,
        onlyInB: onlyInB,
        similarity: total > 0 ? Math.round((matching / total) * 10000) / 100 : 100,
        differences: differences,
        differencesTruncated: differences.length >= 100
      };
    },

    find_tile_patterns: function(params) {
      var map = requireMap();
      if (!params.layer) throw new Error("layer is required");

      var layer = requireTileLayer(map, params.layer);

      var patternSize = params.size || 2;
      var patterns = {};

      var b = checkArea(map, layerBounds(map, layer));
      if (b.width < patternSize || b.height < patternSize) {
        return { layer: params.layer, patternSize: patternSize, uniquePatterns: 0, repeatingPatterns: 0, topPatterns: [] };
      }
      var work = Math.max(0, b.width - patternSize + 1) * Math.max(0, b.height - patternSize + 1) * patternSize * patternSize;
      if (map.infinite && work > 50000000) {
        throw new Error("Patterns of " + patternSize + "x" + patternSize + " are too many to go through: the tiles are spread over " +
          b.width + "x" + b.height + " cells of this infinite map. Use a smaller size");
      }

      // Cells of the rows in use, so that each cell is read once.
      var rows = {};
      function readRow(y) {
        var row = { ids: [], keys: [] };
        for (var x = b.x; x < b.x + b.width; x++) {
          var cell = layer.cellAt(x, y);
          row.ids.push(cell ? cell.tileId : -1);
          row.keys.push(cellKey(layer, x, y));
        }
        return row;
      }

      for (var y = b.y; y <= b.y + b.height - patternSize; y++) {
        delete rows[y - 1];
        for (var ry = y; ry < y + patternSize; ry++) if (!rows[ry]) rows[ry] = readRow(ry);
        for (var x = b.x; x <= b.x + b.width - patternSize; x++) {
          var ids = [];
          var key = [];
          for (var dy = 0; dy < patternSize; dy++) {
            for (var dx = 0; dx < patternSize; dx++) {
              ids.push(rows[y + dy].ids[x - b.x + dx]);
              key.push(rows[y + dy].keys[x - b.x + dx]);
            }
          }
          var patternKey = key.join(",");
          if (!patterns[patternKey]) {
            patterns[patternKey] = { count: 0, firstAt: { x: x, y: y }, tileIds: ids };
            if (map.tilesets.length > 1) {
              patterns[patternKey].tilesets = key.map(function (k) { return k ? k.split("#")[0] : null; });
            }
          }
          patterns[patternKey].count++;
        }
      }

      var sorted = Object.values(patterns)
        .filter(function (p) { return p.count > 1; })
        .sort(function (a, b) { return b.count - a.count; })
        .slice(0, params.limit || 20);

      return {
        layer: params.layer,
        patternSize: patternSize,
        uniquePatterns: Object.keys(patterns).length,
        repeatingPatterns: sorted.length,
        topPatterns: sorted
      };
    }
  };
}

// ══════════════════════════════════════════════════════════════════════════
// Smart Tile Commands
// ══════════════════════════════════════════════════════════════════════════

function getSmartTileCommands() {

  var RULES_PROPERTY = "_autotile_rules";

  function loadRules(tileset) {
    var raw = tileset.resolvedProperties()[RULES_PROPERTY];
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch (e) {
      throw new Error("Failed to parse autotile rules: " + e.message);
    }
  }

  function computeBitmask(x, y, terrain, terrainMap, mode) {
    function isMatch(nx, ny) {
      return terrainMap[nx + "," + ny] === terrain;
    }

    var n = isMatch(x, y - 1);
    var e = isMatch(x + 1, y);
    var s = isMatch(x, y + 1);
    var w = isMatch(x - 1, y);

    var bitmask = 0;
    if (n) bitmask |= 1;
    if (e) bitmask |= 2;
    if (s) bitmask |= 4;
    if (w) bitmask |= 8;

    if (mode === "simple16") return bitmask;

    if (n && e && isMatch(x + 1, y - 1)) bitmask |= 16;
    if (e && s && isMatch(x + 1, y + 1)) bitmask |= 32;
    if (s && w && isMatch(x - 1, y + 1)) bitmask |= 64;
    if (w && n && isMatch(x - 1, y - 1)) bitmask |= 128;

    return bitmask;
  }

  function lookupTile(terrainName, bitmask, rules) {
    var terrainTiles = rules.terrain_tiles[terrainName];
    if (!terrainTiles) {
      return rules.terrain_types[terrainName].default_tile;
    }

    var key = String(bitmask);
    if (terrainTiles[key] !== undefined) return terrainTiles[key];

    if (rules.mode !== "simple16") {
      var cardinalKey = String(bitmask & 0x0F);
      if (terrainTiles[cardinalKey] !== undefined) return terrainTiles[cardinalKey];
    }

    return rules.terrain_types[terrainName].default_tile;
  }

  function resolveAndPlace(map, layer, tileset, rules, terrainGrid, originX, originY, updateNeighbors) {
    var gridHeight = terrainGrid.length;
    var gridWidth = 0;
    for (var r = 0; r < gridHeight; r++) {
      if (terrainGrid[r].length > gridWidth) gridWidth = terrainGrid[r].length;
    }

    // Two cells around: the neighbours that are updated look at their own neighbours.
    var terrainMap = {};
    var minX = originX - 2;
    var minY = originY - 2;
    var maxX = originX + gridWidth + 1;
    var maxY = originY + gridHeight + 1;
    if (!map.infinite) {
      minX = Math.max(0, minX);
      minY = Math.max(0, minY);
      maxX = Math.min(map.width - 1, maxX);
      maxY = Math.min(map.height - 1, maxY);
    }

    var tileToTerrain = rules.tile_to_terrain || {};
    for (var ey = minY; ey <= maxY; ey++) {
      for (var ex = minX; ex <= maxX; ex++) {
        var cell = layer.cellAt(ex, ey);
        if (cell.tileId === -1) continue;
        var existingTile = layer.tileAt(ex, ey);
        if (!existingTile) continue;
        if (existingTile.tileset && existingTile.tileset.name === tileset.name) {
          var localId = existingTile.id;
          var t = tileToTerrain[String(localId)];
          if (t) terrainMap[ex + "," + ey] = t;
        }
      }
    }

    var placementKeys = {};
    for (var row = 0; row < gridHeight; row++) {
      for (var col = 0; col < terrainGrid[row].length; col++) {
        var terrainName = terrainGrid[row][col];
        if (terrainName && terrainName !== "") {
          var px = originX + col;
          var py = originY + row;
          if (inMap(map, px, py)) terrainMap[px + "," + py] = terrainName;
          placementKeys[px + "," + py] = true;
        }
      }
    }

    var cellsToResolve = [];
    var resolveSet = {};

    var requested = 0;
    for (var pkey in placementKeys) {
      requested++;
      var parts = pkey.split(",");
      var cellX = parseInt(parts[0]), cellY = parseInt(parts[1]);
      if (!inMap(map, cellX, cellY)) continue;
      resolveSet[pkey] = true;
      cellsToResolve.push({ x: cellX, y: cellY });
    }
    checkCellsInside(map, cellsToResolve.length, requested);

    if (updateNeighbors) {
      var dx = [-1, 0, 1, -1, 1, -1, 0, 1];
      var dy = [-1, -1, -1, 0, 0, 1, 1, 1];
      var neighborCells = [];
      for (var ci = 0; ci < cellsToResolve.length; ci++) {
        var cx = cellsToResolve[ci].x;
        var cy = cellsToResolve[ci].y;
        for (var di = 0; di < 8; di++) {
          var nx = cx + dx[di];
          var ny = cy + dy[di];
          var nk = nx + "," + ny;
          if (inMap(map, nx, ny) && terrainMap[nk] && !placementKeys[nk] && !resolveSet[nk]) {
            resolveSet[nk] = true;
            neighborCells.push({ x: nx, y: ny });
          }
        }
      }
      cellsToResolve = cellsToResolve.concat(neighborCells);
    }

    var tilePlacements = [];
    var unmappedBitmasks = [];
    var placedCount = 0;
    var neighborCount = 0;

    for (var ci2 = 0; ci2 < cellsToResolve.length; ci2++) {
      var c = cellsToResolve[ci2];
      var tn = terrainMap[c.x + "," + c.y];
      if (!tn || !rules.terrain_types[tn]) continue;

      var bm = computeBitmask(c.x, c.y, tn, terrainMap, rules.mode);
      var tileId = lookupTile(tn, bm, rules);

      var terrainTilesMap = rules.terrain_tiles[tn] || {};
      if (terrainTilesMap[String(bm)] === undefined) {
        unmappedBitmasks.push({ terrain: tn, bitmask: bm, x: c.x, y: c.y, usedTile: tileId });
      }

      tilePlacements.push({ x: c.x, y: c.y, tileId: tileId });

      if (placementKeys[c.x + "," + c.y]) {
        placedCount++;
      } else {
        neighborCount++;
      }
    }

    runMacro(map, "Place terrain", function () {
      var edit = layer.edit();
      for (var pi = 0; pi < tilePlacements.length; pi++) {
        var tp = tilePlacements[pi];
        var tile = tileset.tile(tp.tileId);
        if (tile) {
          edit.setTile(tp.x, tp.y, tile);
        }
      }
      edit.apply();
    });

    var result = {
      success: true,
      tilesPlaced: placedCount,
      neighborsUpdated: neighborCount,
      totalResolved: tilePlacements.length
    };
    if (unmappedBitmasks.length > 0) {
      result.unmappedBitmasks = unmappedBitmasks;
    }
    return result;
  }

  return {

    get_tileset_preview: function (params) {
      var map = requireMap();
      var ts = requireTileset(map, params.tileset);

      var imagePath = ts.imageFileName;
      if (!imagePath) {
        throw new Error("Tileset '" + ts.name + "' has no image (collection tileset). Preview not supported.");
      }

      var cols = ts.columnCount || 1;
      var rows = Math.ceil(ts.tileCount / cols);
      var gridLines = [];
      gridLines.push("Tileset: " + ts.name);
      gridLines.push("Tile size: " + ts.tileWidth + "x" + ts.tileHeight);
      gridLines.push("Grid: " + cols + " columns x " + rows + " rows (" + ts.tileCount + " tiles)");
      gridLines.push("Spacing: " + (ts.tileSpacing || 0) + ", Margin: " + (ts.margin || 0));
      gridLines.push("");
      gridLines.push("Tile ID layout (row, col -> ID):");

      var header = "     ";
      for (var c = 0; c < cols; c++) {
        var cs = String(c);
        while (cs.length < 4) cs = " " + cs;
        header += cs;
      }
      gridLines.push(header);
      gridLines.push("     " + new Array(cols + 1).join("----"));

      for (var r = 0; r < rows; r++) {
        var rs = String(r);
        while (rs.length < 3) rs = " " + rs;
        var line = rs + " |";
        for (var c2 = 0; c2 < cols; c2++) {
          var id = r * cols + c2;
          if (id < ts.tileCount) {
            var ids = String(id);
            while (ids.length < 4) ids = " " + ids;
            line += ids;
          } else {
            line += "   -";
          }
        }
        gridLines.push(line);
      }

      var rules = loadRules(ts);
      if (rules) {
        gridLines.push("");
        gridLines.push("Autotile rules defined: " + Object.keys(rules.terrain_types).join(", "));
      }

      return {
        image_path: imagePath,
        tile_width: ts.tileWidth,
        tile_height: ts.tileHeight,
        columns: cols,
        rows: rows,
        tile_count: ts.tileCount,
        spacing: ts.tileSpacing || 0,
        margin: ts.margin || 0,
        grid_text: gridLines.join("\n")
      };
    },

    define_autotile_rules: function (params) {
      var map = requireMap();
      var ts = requireTileset(map, params.tileset);

      var terrainTypes = params.terrain_types;
      if (!terrainTypes || Object.keys(terrainTypes).length === 0) {
        throw new Error("At least one terrain type must be defined");
      }

      for (var tName in terrainTypes) {
        var tt = terrainTypes[tName];
        if (tt.default_tile === undefined) {
          throw new Error("Terrain '" + tName + "' missing default_tile");
        }
        if (!tt.symbol) {
          throw new Error("Terrain '" + tName + "' missing symbol");
        }
        if (!ts.tile(tt.default_tile)) {
          throw new Error("Default tile " + tt.default_tile + " not found in tileset for terrain '" + tName + "'");
        }
      }

      var tileToTerrain = params.tile_to_terrain || {};
      for (var tid in tileToTerrain) {
        if (!terrainTypes[tileToTerrain[tid]]) {
          throw new Error("tile_to_terrain references unknown terrain '" + tileToTerrain[tid] + "' for tile " + tid);
        }
      }

      var terrainTiles = params.terrain_tiles || {};
      for (var tn in terrainTiles) {
        if (!terrainTypes[tn]) {
          throw new Error("terrain_tiles references unknown terrain '" + tn + "'");
        }
        var bitmaskMap = terrainTiles[tn];
        for (var bmKey in bitmaskMap) {
          if (!ts.tile(bitmaskMap[bmKey])) {
            throw new Error("Tile " + bitmaskMap[bmKey] + " not found in tileset for terrain '" + tn + "' bitmask " + bmKey);
          }
        }
      }

      var mode = params.mode || "blob47";
      var rules = {
        version: 1,
        mode: mode,
        terrain_types: terrainTypes,
        tile_to_terrain: tileToTerrain,
        terrain_tiles: terrainTiles
      };

      var symbols = {};
      for (var sn in terrainTypes) {
        var symbol = terrainTypes[sn].symbol;
        if (symbols[symbol]) warn("Terrains '" + symbols[symbol] + "' and '" + sn + "' share the symbol '" + symbol + "'; get_semantic_map cannot tell them apart");
        symbols[symbol] = sn;
      }
      var previous = null;
      try { previous = loadRules(ts); } catch (e) { previous = null; }
      var gone = previous ? Object.keys(previous.terrain_types).filter(function (n) { return !terrainTypes[n]; }) : [];
      if (gone.length) {
        warn("The earlier rules were replaced, and these terrains are gone: " + gone.join(", ") +
          ". Pass all terrains in one call to keep them");
      }

      runMacro(ts, "Define autotile rules", function () {
        ts.setProperty(RULES_PROPERTY, JSON.stringify(rules));
      });

      return {
        success: true,
        tileset: ts.name,
        mode: mode,
        terrainTypes: Object.keys(terrainTypes),
        mappedTiles: Object.keys(tileToTerrain).length
      };
    },

    get_autotile_rules: function (params) {
      var map = requireMap();
      var ts = requireTileset(map, params.tileset);
      var rules = loadRules(ts);
      if (!rules) {
        return { defined: false, tileset: ts.name };
      }
      return { defined: true, tileset: ts.name, rules: rules };
    },

    get_semantic_map: function (params) {
      var map = requireMap();
      var layer = requireTileLayer(map, params.layer);
      var ts = requireTileset(map, params.tileset);
      var rules = loadRules(ts);
      if (!rules) {
        throw new Error("No autotile rules defined for tileset '" + ts.name + "'. Use define_autotile_rules first.");
      }

      var bounds = layerBounds(map, layer);
      var startX = params.x !== undefined ? params.x : bounds.x;
      var startY = params.y !== undefined ? params.y : bounds.y;
      var width = params.width || Math.max(0, bounds.x + bounds.width - startX);
      var height = params.height || Math.max(0, bounds.y + bounds.height - startY);

      checkArea(map, { width: width, height: height });
      if (!map.infinite && startX + width > map.width) width = map.width - startX;
      if (!map.infinite && startY + height > map.height) height = map.height - startY;

      var tileToTerrain = rules.tile_to_terrain || {};
      var terrainTypes = rules.terrain_types || {};

      var terrainToSymbol = {};
      for (var tn in terrainTypes) {
        terrainToSymbol[tn] = terrainTypes[tn].symbol || "?";
      }

      var asciiLines = [];
      var unknownTiles = {};
      var jsonGrid = [];

      for (var y = startY; y < startY + height; y++) {
        var asciiLine = "";
        var jsonRow = [];
        for (var x = startX; x < startX + width; x++) {
          var cell = layer.cellAt(x, y);
          if (cell.tileId === -1) {
            asciiLine += " ";
            jsonRow.push(null);
            continue;
          }
          var tile = layer.tileAt(x, y);
          var terrainName = null;
          if (tile && tile.tileset && tile.tileset.name === ts.name) {
            terrainName = tileToTerrain[String(tile.id)];
          }
          if (terrainName) {
            asciiLine += terrainToSymbol[terrainName] || "?";
            jsonRow.push(terrainName);
          } else {
            asciiLine += "?";
            jsonRow.push(null);
            if (tile && tile.tileset && tile.tileset.name === ts.name) {
              unknownTiles[String(tile.id)] = (unknownTiles[String(tile.id)] || 0) + 1;
            }
          }
        }
        asciiLines.push(asciiLine);
        jsonGrid.push(jsonRow);
      }

      var legend = {};
      for (var tn2 in terrainTypes) {
        legend[terrainToSymbol[tn2]] = tn2;
      }
      legend[" "] = "(empty)";
      legend["?"] = "(unmapped tile)";

      var result = {
        ascii: asciiLines.join("\n"),
        legend: legend,
        grid: jsonGrid,
        region: { x: startX, y: startY, width: width, height: height }
      };
      if (Object.keys(unknownTiles).length > 0) {
        result.unknownTiles = unknownTiles;
      }
      return result;
    },

    place_terrain: function (params) {
      var map = requireMap();
      var layer = requireTileLayer(map, params.layer);
      var ts = requireTileset(map, params.tileset);
      var rules = loadRules(ts);
      if (!rules) {
        throw new Error("No autotile rules defined for tileset '" + ts.name + "'. Use define_autotile_rules first.");
      }

      var terrainGrid = params.terrain_grid;
      if (!terrainGrid || !Array.isArray(terrainGrid) || terrainGrid.length === 0) {
        throw new Error("terrain_grid must be a non-empty 2D array");
      }

      for (var r = 0; r < terrainGrid.length; r++) {
        if (!Array.isArray(terrainGrid[r])) {
          throw new Error("terrain_grid row " + r + " is not an array");
        }
        for (var c = 0; c < terrainGrid[r].length; c++) {
          var tn = terrainGrid[r][c];
          if (tn && tn !== "" && !rules.terrain_types[tn]) {
            throw new Error("Unknown terrain type '" + tn + "' at row " + r + ", col " + c);
          }
        }
      }

      var updateNeighbors = params.update_neighbors !== false;
      return resolveAndPlace(map, layer, ts, rules, terrainGrid, params.x, params.y, updateNeighbors);
    },

    place_terrain_rect: function (params) {
      var map = requireMap();
      var layer = requireTileLayer(map, params.layer);
      var ts = requireTileset(map, params.tileset);
      var rules = loadRules(ts);
      if (!rules) {
        throw new Error("No autotile rules defined for tileset '" + ts.name + "'. Use define_autotile_rules first.");
      }

      var terrain = params.terrain;
      if (!rules.terrain_types[terrain]) {
        throw new Error("Unknown terrain type: " + terrain);
      }

      var terrainGrid = [];
      for (var r = 0; r < params.height; r++) {
        var row = [];
        for (var c = 0; c < params.width; c++) {
          row.push(terrain);
        }
        terrainGrid.push(row);
      }

      var updateNeighbors = params.update_neighbors !== false;
      return resolveAndPlace(map, layer, ts, rules, terrainGrid, params.x, params.y, updateNeighbors);
    }

  };
}

// ══════════════════════════════════════════════════════════════════════════
// Wang Placement Commands
// ══════════════════════════════════════════════════════════════════════════

function getWangPlacementCommands() {

  function buildColorNameMap(ws) {
    var nameToIndex = {};
    for (var i = 1; i <= ws.colorCount; i++) {
      var name = wangColorName(ws, i);
      if (name) nameToIndex[name.toLowerCase()] = i;
    }
    return nameToIndex;
  }

  function resolveColorValue(value, nameMap, colorCount) {
    var index = colorIndex(value, nameMap);
    if (index < 0 || index > colorCount) {
      throw new Error("Terrain color " + value + " does not exist. Use 1-" + colorCount + " or a name, 0 for no change");
    }
    return index;
  }

  function colorIndex(value, nameMap) {
    if (typeof value === "number") return value;
    if (typeof value === "string") {
      if (value === "" || value === "0") return 0;
      var idx = nameMap[value.toLowerCase()];
      if (idx !== undefined) return idx;
      var num = parseInt(value);
      if (!isNaN(num)) return num;
      throw new Error("Unknown terrain color: " + value);
    }
    return 0;
  }

  function buildWangIdLookup(tileset, ws) {
    var lookup = {};
    for (var i = 0; i < tileset.tileCount; i++) {
      var tile = tileset.tile(i);
      if (!tile) continue;
      var wangId = ws.wangId(tile);
      if (!wangId || !wangId.some(function (v) { return v > 0; })) continue;
      var key = wangId.join(",");
      if (!lookup[key]) lookup[key] = [];
      lookup[key].push(tile.id);
    }
    return lookup;
  }

  /**
   * Terrain a placed tile stands for: the topLeft corner in corner sets, else
   * its most frequent color (edge sets have no corners). 0 when it has none.
   */
  function ownColor(ws, wangId) {
    if (!wangId) return 0;
    if (ws.type === WangSet.Corner) return wangId[7];
    var counts = {}, best = 0;
    wangId.forEach(function (v) {
      if (v > 0) counts[v] = (counts[v] || 0) + 1;
      if (v > 0 && (!best || counts[v] > counts[best])) best = v;
    });
    return best;
  }

  function computeWangId(x, y, colorMap, mapWidth, mapHeight, wsType) {
    function colorOf(cx, cy) {
      var key = cx + "," + cy;
      if (colorMap[key] !== undefined) return colorMap[key];
      return colorMap[x + "," + y] || 0;
    }

    // Corner type (multi-terrain transitions)
    if (wsType === WangSet.Corner) {
      return [
        0, colorOf(x + 1, y), 0, colorOf(x + 1, y + 1),
        0, colorOf(x, y + 1), 0, colorOf(x, y)
      ];
    }

    // Mixed or Edge type (single-terrain, binary adjacency)
    var selfColor = colorMap[x + "," + y] || 0;
    if (selfColor === 0) return [0, 0, 0, 0, 0, 0, 0, 0];

    function has(cx, cy) {
      var key = cx + "," + cy;
      var v = colorMap[key];
      return (v !== undefined && v === selfColor) ? selfColor : 0;
    }

    var n = has(x, y - 1);
    var e = has(x + 1, y);
    var s = has(x, y + 1);
    var w = has(x - 1, y);
    if (wsType === WangSet.Edge) return [n, 0, e, 0, s, 0, w, 0];

    var ne = (n && e && has(x + 1, y - 1)) ? selfColor : 0;
    var se = (e && s && has(x + 1, y + 1)) ? selfColor : 0;
    var sw = (s && w && has(x - 1, y + 1)) ? selfColor : 0;
    var nw = (w && n && has(x - 1, y - 1)) ? selfColor : 0;

    return [n, ne, e, se, s, sw, w, nw];
  }

  function findTileForWangId(wangId, lookup, wsType, color) {
    var key = wangId.join(",");
    if (lookup[key] && lookup[key].length > 0) {
      return { tileId: lookup[key][0], exact: true };
    }

    // Fallback: the closest match. Corner sets compare corners; the others
    // compare all positions and avoid tiles of another terrain.
    var corner = wsType === WangSet.Corner;
    var bestDist = 999;
    var bestTileId = -1;
    for (var lkey in lookup) {
      var parts = lkey.split(",");
      var dist = 0;
      for (var ci = corner ? 1 : 0; ci < 8; ci += corner ? 2 : 1) {
        var v = parseInt(parts[ci]);
        if (v !== wangId[ci]) dist += !corner && v > 0 && v !== color ? 10 : 1;
      }
      if (dist < bestDist) {
        bestDist = dist;
        bestTileId = lookup[lkey][0];
      }
    }
    if (bestTileId >= 0) {
      return { tileId: bestTileId, exact: false };
    }
    return null;
  }

  function readExistingColors(layer, tileset, ws, minX, minY, maxX, maxY, map) {
    var colorMap = {}, wangIds = {};
    for (var ey = minY; ey <= maxY; ey++) {
      for (var ex = minX; ex <= maxX; ex++) {
        if (!inMap(map, ex, ey)) continue;
        var cell = layer.cellAt(ex, ey);
        if (cell.tileId === -1) continue;
        var tile = layer.tileAt(ex, ey);
        if (!tile || !tile.tileset || tile.tileset.name !== tileset.name) continue;
        var wangId = cellWangId(ws, tile, cell);
        var own = ownColor(ws, wangId);
        if (own > 0) {
          colorMap[ex + "," + ey] = own;
          wangIds[ex + "," + ey] = map.orientation === TileMap.Hexagonal &&
            (cell.flippedAntiDiagonally || cell.rotatedHexagonal120) ? "rotated" : wangId.join(",");
        }
      }
    }
    return { colors: colorMap, wangIds: wangIds };
  }

  /** Wang ID of a tile as it is shown in the cell, flips included. */
  function cellWangId(ws, tile, cell) {
    var id = ws.wangId(tile);
    if (!id) return id;
    // Positions run clockwise from the top edge; turning over maps i to n - i.
    function turned(from, n) { return from.map(function (_, i) { return from[(n - i) % 8]; }); }
    if (cell.flippedAntiDiagonally) id = turned(id, 14);
    if (cell.flippedHorizontally) id = turned(id, 8);
    if (cell.flippedVertically) id = turned(id, 12);
    return id;
  }

  return {

    place_wang_terrain: function (params) {
      var map = requireMap();
      var layer = requireTileLayer(map, params.layer);
      var ts = requireTileset(map, params.tileset);
      var wsName = params.terrain_set;

      var ws = null;
      for (var wi = 0; wi < ts.wangSets.length; wi++) {
        if (ts.wangSets[wi].name === wsName) { ws = ts.wangSets[wi]; break; }
      }
      if (!ws) throw new Error("Terrain set not found: " + wsName);

      var terrainGrid = params.terrain_grid;
      if (!terrainGrid || !Array.isArray(terrainGrid) || terrainGrid.length === 0) {
        throw new Error("terrain_grid must be a non-empty 2D array");
      }

      var originX = params.x;
      var originY = params.y;
      var gridHeight = terrainGrid.length;
      var gridWidth = 0;
      for (var r = 0; r < gridHeight; r++) {
        if (terrainGrid[r].length > gridWidth) gridWidth = terrainGrid[r].length;
      }

      var updateNeighbors = params.update_neighbors !== false;
      var nameMap = buildColorNameMap(ws);
      var lookup = buildWangIdLookup(ts, ws);

      // Read existing colors in expanded region
      var minX = originX - 2;
      var minY = originY - 2;
      var maxX = originX + gridWidth + 1;
      var maxY = originY + gridHeight + 1;
      var existing = readExistingColors(layer, ts, ws, minX, minY, maxX, maxY, map);
      var colorMap = existing.colors;

      // Overlay new placements
      var placementKeys = {};
      for (var row = 0; row < gridHeight; row++) {
        for (var col = 0; col < (terrainGrid[row] ? terrainGrid[row].length : 0); col++) {
          var val = terrainGrid[row][col];
          var colorIdx = resolveColorValue(val, nameMap, ws.colorCount);
          if (colorIdx > 0) {
            var px = originX + col;
            var py = originY + row;
            if (inMap(map, px, py)) colorMap[px + "," + py] = colorIdx;
            placementKeys[px + "," + py] = true;
          }
        }
      }

      // Determine cells to resolve
      var cellsToResolve = [];
      var resolveSet = {};

      var requested = 0;
      for (var pkey in placementKeys) {
        requested++;
        var parts = pkey.split(",");
        var cellX = parseInt(parts[0]), cellY = parseInt(parts[1]);
        if (!inMap(map, cellX, cellY)) continue;
        resolveSet[pkey] = true;
        cellsToResolve.push({ x: cellX, y: cellY });
      }
      checkCellsInside(map, cellsToResolve.length, requested);

      // Add neighbor cells
      if (updateNeighbors) {
        // Corner type: only 3 offsets. Edge: the 4 that share an edge. Mixed: all 8 neighbors.
        var offsets = (ws.type === WangSet.Corner)
          ? [[-1, -1], [0, -1], [-1, 0]]
          : ws.type === WangSet.Edge
          ? [[0, -1], [-1, 0], [1, 0], [0, 1]]
          : [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]];
        var neighborCells = [];
        for (var ci = 0; ci < cellsToResolve.length; ci++) {
          for (var oi = 0; oi < offsets.length; oi++) {
            var nx = cellsToResolve[ci].x + offsets[oi][0];
            var ny = cellsToResolve[ci].y + offsets[oi][1];
            var nk = nx + "," + ny;
            if (inMap(map, nx, ny) && colorMap[nk] && !placementKeys[nk] && !resolveSet[nk]) {
              resolveSet[nk] = true;
              neighborCells.push({ x: nx, y: ny });
            }
          }
        }
        cellsToResolve = cellsToResolve.concat(neighborCells);
      }

      // Compute wangIds and find tiles
      var tilePlacements = [];
      var unmatchedCells = [];
      var placedCount = 0;
      var neighborCount = 0;
      var rotatedNeighbors = 0;

      for (var ci2 = 0; ci2 < cellsToResolve.length; ci2++) {
        var c = cellsToResolve[ci2];
        if (!colorMap[c.x + "," + c.y]) continue;

        var wangId = computeWangId(c.x, c.y, colorMap, map.width, map.height, ws.type);
        // A neighbour that already fits stays: it may be a variant or flipped.
        var before = placementKeys[c.x + "," + c.y] ? null : existing.wangIds[c.x + "," + c.y];
        if (before === wangId.join(",")) continue;
        if (before === "rotated") { // by 60 or 120 degrees, which wang IDs cannot follow
          rotatedNeighbors++;
          continue;
        }
        var match = findTileForWangId(wangId, lookup, ws.type, colorMap[c.x + "," + c.y]);

        if (!match) {
          unmatchedCells.push({ x: c.x, y: c.y, wangId: wangId });
          continue;
        }

        if (!match.exact) {
          unmatchedCells.push({ x: c.x, y: c.y, wangId: wangId, usedTile: match.tileId, approximate: true });
        }

        tilePlacements.push({ x: c.x, y: c.y, tileId: match.tileId });

        if (placementKeys[c.x + "," + c.y]) {
          placedCount++;
        } else {
          neighborCount++;
        }
      }

      if (rotatedNeighbors) {
        warn(rotatedNeighbors + " rotated tile(s) next to the new terrain were left as they are; check whether they still fit");
      }

      // Batch place
      runMacro(map, "Place Wang terrain", function () {
        var edit = layer.edit();
        for (var pi = 0; pi < tilePlacements.length; pi++) {
          var tp = tilePlacements[pi];
          var tile = ts.tile(tp.tileId);
          if (tile) {
            edit.setTile(tp.x, tp.y, tile);
          }
        }
        edit.apply();
      });

      var result = {
        success: true,
        tilesPlaced: placedCount,
        neighborsUpdated: neighborCount,
        totalResolved: tilePlacements.length
      };
      if (unmatchedCells.length > 0) {
        result.unmatchedCells = unmatchedCells;
      }
      return result;
    },

    get_wang_terrain_map: function (params) {
      var map = requireMap();
      var layer = requireTileLayer(map, params.layer);
      var ts = requireTileset(map, params.tileset);
      var wsName = params.terrain_set;

      var ws = null;
      for (var wi = 0; wi < ts.wangSets.length; wi++) {
        if (ts.wangSets[wi].name === wsName) { ws = ts.wangSets[wi]; break; }
      }
      if (!ws) throw new Error("Terrain set not found: " + wsName);

      var bounds = layerBounds(map, layer);
      var startX = params.x !== undefined ? params.x : bounds.x;
      var startY = params.y !== undefined ? params.y : bounds.y;
      var width = params.width || Math.max(0, bounds.x + bounds.width - startX);
      var height = params.height || Math.max(0, bounds.y + bounds.height - startY);

      checkArea(map, { width: width, height: height });
      if (!map.infinite && startX + width > map.width) width = map.width - startX;
      if (!map.infinite && startY + height > map.height) height = map.height - startY;

      // Build color name legend
      var indexToName = {};
      for (var i = 1; i <= ws.colorCount; i++) {
          indexToName[i] = wangColorName(ws, i) || "color_" + i;
      }
      indexToName[0] = "(empty)";

      // One character per terrain: a letter of its name, else any free one
      var indexToSymbol = { 0: " " };
      var usedSymbols = { " ": true, "?": true };
      for (var idx in indexToName) {
        if (idx === "0") continue;
        var name = indexToName[idx].replace(/\s/g, "");
        var candidates = name.toUpperCase() + name.toLowerCase() +
          "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789#$%&*+-=@";
        var sym = "?";
        for (var ch = 0; ch < candidates.length; ch++) {
          if (!usedSymbols[candidates.charAt(ch)]) { sym = candidates.charAt(ch); break; }
        }
        usedSymbols[sym] = true;
        indexToSymbol[idx] = sym;
      }

      var asciiLines = [];
      var jsonGrid = [];

      for (var y = startY; y < startY + height; y++) {
        var asciiLine = "";
        var jsonRow = [];
        for (var x = startX; x < startX + width; x++) {
          var cell = layer.cellAt(x, y);
          if (cell.tileId === -1) {
            asciiLine += " ";
            jsonRow.push(null);
            continue;
          }
          var tile = layer.tileAt(x, y);
          if (!tile || !tile.tileset || tile.tileset.name !== ts.name) {
            asciiLine += "?";
            jsonRow.push(null);
            continue;
          }
          var wangId = ws.wangId(tile);
          var colorIdx = ownColor(ws, wangId);
          asciiLine += indexToSymbol[colorIdx] || "?";
          jsonRow.push(colorIdx > 0 ? indexToName[colorIdx] : null);
        }
        asciiLines.push(asciiLine);
        jsonGrid.push(jsonRow);
      }

      var legend = {};
      for (var si in indexToSymbol) {
        legend[indexToSymbol[si]] = indexToName[si];
      }
      legend["?"] = "(tile of another tileset)";

      return {
        ascii: asciiLines.join("\n"),
        legend: legend,
        grid: jsonGrid,
        colorNames: indexToName,
        region: { x: startX, y: startY, width: width, height: height }
      };
    }

  };
}

// ══════════════════════════════════════════════════════════════════════════
// Router Setup
// ══════════════════════════════════════════════════════════════════════════

var router = new CommandRouter();

router.register(getMapCommands());
router.register(getLayerCommands());
router.register(getTileCommands());
router.register(getTilesetCommands());
router.register(getObjectCommands());
router.register(getPropertyCommands());
router.register(getTerrainCommands());
router.register(getEditorCommands());
router.register(getProjectCommands());
router.register(getImageCommands());
router.register(getExportCommands());
router.register(getAnalysisCommands());
router.register(getSmartTileCommands());
router.register(getWangPlacementCommands());

// Override get_method_list to use the router
router.handlers["get_method_list"] = function (_params) {
  return { methods: router.getMethodList() };
};

tiled.log("[Tiled MCP] Registered " + router.getMethodList().length + " command handlers");

// ══════════════════════════════════════════════════════════════════════════
// HTTP Communication (XMLHttpRequest long polling)
// ══════════════════════════════════════════════════════════════════════════
//
// Tiled's script engine cannot listen on a socket and has no setTimeout, but
// it does provide an asynchronous XMLHttpRequest. The extension therefore
// acts as the HTTP client:
//
//   1. Discovery: GET /status on every port in PORTS (in parallel).
//   2. For each MCP server found, a long-poll loop: GET /poll?wait=N is held
//      open by the server until a command arrives (or N ms pass). Commands
//      are executed and each result is POSTed to /response, then the next
//      poll starts. No busy loop, no helper processes, no UI blocking.
//   3. When no server answers, discovery is retried. On Windows a refused
//      localhost connection takes ~2 s to fail, which paces the retries; where
//      refusals are instant (macOS / Linux) the retry waits for the next
//      editor signal (switching tabs, opening or saving a file) or the
//      "MCP: Reconnect" action, after a few quick retries.
//
// Several MCP servers (one per AI client, ports 6520-6524) can be served at
// the same time.

var PORTS = [6520, 6521, 6522, 6523, 6524];
var POLL_WAIT_MS = 20000;
var FAST_FAIL_MS = 1000;
var MAX_FAST_RETRIES = 3;

// Identifies this script engine instance (changes when extensions reload).
var INSTANCE_ID = Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);

var _generation = 0;          // bumped by "Reconnect" to retire old loops
var _activePorts = {};        // port -> true while a poll loop runs
var _discovering = false;
var _fastFailures = 0;
var _commandsHandled = 0;
var _afterResponse = null;     // set by a command to run once its response is sent
var _lastError = "";

function connectedPortList() {
  var list = [];
  for (var p in _activePorts) {
    if (_activePorts[p]) list.push(parseInt(p, 10));
  }
  return list;
}

function httpRequest(method, url, body, callback) {
  var xhr = new XMLHttpRequest();
  xhr.onreadystatechange = function () {
    if (xhr.readyState !== 4) return;
    var status = xhr.status;
    var text = xhr.responseText;
    try {
      callback(status, text);
    } catch (e) {
      tiled.log("[Tiled MCP] Internal error: " + (e && e.message ? e.message : e));
    }
  };
  xhr.open(method, url);
  if (body !== undefined && body !== null) {
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.send(body);
  } else {
    xhr.send();
  }
}

/** Probe all ports that do not have a poll loop yet. */
function discover() {
  if (_discovering) return;
  _discovering = true;
  var gen = _generation;
  var started = Date.now();
  var remaining = 0;

  function finish() {
    remaining--;
    if (remaining > 0) return;
    _discovering = false;
    if (gen !== _generation) return;
    if (connectedPortList().length > 0) {
      _fastFailures = 0;
      return;
    }
    // Nothing found: retry. Slow failures (Windows) pace themselves; instant
    // failures get a few quick retries, then wait for an editor signal.
    if (Date.now() - started >= FAST_FAIL_MS) {
      discover();
    } else if (_fastFailures < MAX_FAST_RETRIES) {
      _fastFailures++;
      discover();
    }
  }

  for (var i = 0; i < PORTS.length; i++) {
    var port = PORTS[i];
    if (_activePorts[port]) continue;
    remaining++;
    (function (port) {
      httpRequest("GET", "http://127.0.0.1:" + port + "/status", null, function (status, text) {
        if (gen === _generation && status === 200 && !_activePorts[port]) {
          var info = null;
          try { info = JSON.parse(text); } catch (e) { info = null; }
          // 1.1+ servers identify themselves; 1.0 servers report their port.
          if (info && (info.server === "tiled-mcp-pro" || info.port === port)) {
            startPollLoop(port, gen, info);
          }
        }
        finish();
      });
    })(port);
  }

  if (remaining === 0) {
    _discovering = false;
  }
}

function startPollLoop(port, gen, info) {
  _activePorts[port] = true;
  _fastFailures = 0;
  tiled.log("[Tiled MCP] Connected to MCP server " + (info.version ? "v" + info.version + " " : "") +
    "on port " + port);
  poll(port, gen);
}

function stopPollLoop(port, reason) {
  if (!_activePorts[port]) return;
  _activePorts[port] = false;
  tiled.log("[Tiled MCP] Disconnected from port " + port + (reason ? " (" + reason + ")" : ""));
}

function poll(port, gen) {
  var baseUrl = "http://127.0.0.1:" + port;
  httpRequest("GET", baseUrl + "/poll?wait=" + POLL_WAIT_MS + "&ext=" + EXTENSION_VERSION + "&instance=" + INSTANCE_ID, null,
    function (status, text) {
      if (gen !== _generation) return;
      if (status !== 200) {
        stopPollLoop(port, status === 0 ? "server closed" : "HTTP " + status);
        discover();
        return;
      }

      var commands = null;
      try { commands = JSON.parse(text); } catch (e) { commands = null; }

      try {
        if (Array.isArray(commands) && commands.length > 0) {
          for (var i = 0; i < commands.length; i++) {
            var response = processCommand(commands[i]);
            sendResponse(baseUrl, response, commands[i].method);
          }
        } else if (Array.isArray(commands)) {
          // Idle poll timed out: a good moment to look for other servers.
          discover();
        }
      } finally {
        poll(port, gen);
      }
    });
}

function sendResponse(baseUrl, response, method) {
  var after = _afterResponse;
  _afterResponse = null;
  var body;
  try {
    body = JSON.stringify(response);
  } catch (e) {
    body = JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32603, message: "Result could not be serialized: " + e },
      id: response.id
    });
  }
  httpRequest("POST", baseUrl + "/response", body, function (status) {
    if (status !== 200) {
      tiled.log("[Tiled MCP] Failed to send response for " + method + " (HTTP " + status + ")");
    }
    if (after) {
      try { after(); } catch (e) { tiled.log("[Tiled MCP] " + method + " follow-up failed: " + e); }
    }
  });
}

function reconnect() {
  _generation++;
  _activePorts = {};
  _discovering = false;
  _fastFailures = 0;
  discover();
}

// ══════════════════════════════════════════════════════════════════════════
// Command Processing
// ══════════════════════════════════════════════════════════════════════════

/** Make a result JSON-safe (Qt value types, enums, NaN). */
function toJsonSafe(value, depth) {
  depth = depth || 0;
  if (depth > 12) return null;
  if (value === null || value === undefined) return null;
  var t = typeof value;
  if (t === "number") return isFinite(value) ? value : null;
  if (t === "string" || t === "boolean") return value;
  if (t === "function") return null;
  if (t === "symbol") return String(value);
  if (Array.isArray(value) || (t === "object" && typeof value.length === "number" && !isQObject(value) &&
      Object.keys(value).every(function (k) { return /^\d+$/.test(k) || k === "length"; }))) {
    var arr = [];
    for (var i = 0; i < value.length; i++) arr.push(toJsonSafe(value[i], depth + 1));
    return arr;
  }
  if (isQObject(value)) return String(value);
  if (t === "object") {
    var out = {};
    for (var k in value) {
      if (Object.prototype.hasOwnProperty.call(value, k)) {
        var v = toJsonSafe(value[k], depth + 1);
        if (v !== null || value[k] === null) out[k] = v;
      }
    }
    return out;
  }
  return String(value);
}

function processCommand(request) {
  var method = request.method;
  var params = request.params || {};
  var id = request.id;

  if (method === "ping") {
    return { jsonrpc: "2.0", result: { ok: true }, id: id };
  }

  if (!router.hasMethod(method)) {
    tiled.log("[Tiled MCP] Unknown method: " + method);
    return {
      jsonrpc: "2.0",
      error: {
        code: -32601,
        message: "Method not found: " + method +
          ". The Tiled extension (v" + EXTENSION_VERSION + ") is probably older than the MCP server; " +
          "install the tiled_mcp_pro.js that came with the server and restart Tiled."
      },
      id: id
    };
  }

  _commandsHandled++;
  try {
    _warnings = [];
    _fileCache = {};
    _written = [];
    var result = router.execute(method, params);
    _fileCache = {};
    _written = [];
    if (_warnings.length && result && typeof result === "object") result.warnings = _warnings;
    return { jsonrpc: "2.0", result: toJsonSafe(result), id: id };
  } catch (e) {
    _warnings = [];
    _fileCache = {};
    _written = [];
    var errorMsg = (e && e.message) ? e.message : String(e);
    _lastError = method + ": " + errorMsg;
    tiled.log("[Tiled MCP] Command error (" + method + "): " + errorMsg);
    return {
      jsonrpc: "2.0",
      error: { code: -32603, message: errorMsg },
      id: id
    };
  }
}

// Retry discovery on editor activity when no server is connected (needed
// where refused connections fail instantly, e.g. macOS / Linux).
function onEditorActivity() {
  if (connectedPortList().length === 0) {
    _fastFailures = 0;
    discover();
  }
}
var _activitySignals = ["activeAssetChanged", "assetOpened", "assetCreated", "assetSaved", "assetAboutToBeClosed"];
for (var si = 0; si < _activitySignals.length; si++) {
  if (tiled[_activitySignals[si]] && tiled[_activitySignals[si]].connect) {
    tiled[_activitySignals[si]].connect(onEditorActivity);
  }
}

// ══════════════════════════════════════════════════════════════════════════
// Menu Actions
// ══════════════════════════════════════════════════════════════════════════

var reconnectAction = tiled.registerAction("TiledMCP_Reconnect", function () {
  tiled.log("[Tiled MCP] Reconnecting...");
  reconnect();
});
reconnectAction.text = "MCP: Reconnect";
reconnectAction.shortcut = "Ctrl+Shift+M";

var statusAction = tiled.registerAction("TiledMCP_Status", function () {
  var ports = connectedPortList();
  var status = ports.length > 0
    ? "Connected (port " + ports.join(", ") + ")"
    : "Not connected - waiting for an MCP server on ports " + PORTS[0] + "-" + PORTS[PORTS.length - 1];
  var methods = router.getMethodList().length + " commands available";
  tiled.log("[Tiled MCP] Status: " + status + ", " + methods);
  tiled.alert(
    "Tiled MCP Pro " + EXTENSION_VERSION + "\n\n" +
    status + "\n" +
    methods + "\n" +
    "Commands handled this session: " + _commandsHandled +
    (_lastError ? "\nLast error: " + _lastError : "")
  );
});
statusAction.text = "MCP: Show Status";

tiled.extendMenu("Map", [
  { separator: true },
  { action: "TiledMCP_Reconnect" },
  { action: "TiledMCP_Status" }
]);

// ══════════════════════════════════════════════════════════════════════════
// Extension Lifecycle
// ══════════════════════════════════════════════════════════════════════════

discover();

tiled.log(
  "[Tiled MCP Pro] Extension " + EXTENSION_VERSION + " loaded - " +
  router.getMethodList().length + " commands, looking for MCP servers on ports " +
  PORTS[0] + "-" + PORTS[PORTS.length - 1]
);

})();
