# Changelog

All notable changes to Tiled MCP Pro are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - 2026-11-28

First public release. **105 tools** (63 in `--lite` mode), live-tested against
**Tiled 1.12.2 on Windows 11**: an automated suite drives every tool over MCP
(198 steps, all passing). macOS and Linux are untested.

Requires Tiled 1.11 or later (was documented as 1.10) and Node.js 18 or later.
Install both the new extension and the new server; the extension no longer needs
`curl` on the PATH.

### Added
- `add_objects_batch` tool (several objects in one undo step).
- `render_map_to_image`: `scale` and `return_image` (the PNG comes back as image
  content so the AI can check its work).
- `create_map`: `file_path` (writes the map and opens it, so `save_map` works),
  `overwrite`, `layer_name`.
- Layers can be created inside group layers (`parent`); `above` for image and group layers.
- Custom property types: `type` on `set_property` / `set_map_property`, `types` on
  `set_properties_batch` (int, float, bool, color, file, object reference);
  `tileset:<name>` targets.
- Tiled 1.12 features: capsule objects, oblique orientation.
- `auto_map`: `rules_file`; `resize_map`: `remove_objects`; `set_tiles_batch`: default
  `tileset`, `tile_id: -1` erases; `add_object`: `text_color`, `properties`;
  `copy_image_region` / `export_as_image`: `scale`; `trigger_action`: `list`.
- `--version` / `--help` flags, `TILED_MCP_TIMEOUT_MS`, `TILED_MCP_PORT` binds exactly that port.
- `INSTALL.md` (Windows / macOS / Linux), extension install scripts
  (`scripts/install-extension.ps1`, `scripts/install-extension.sh`).
- Live test suite: `tests/live/smoke.mjs`, `tests/live/transport.mjs`.

### Changed
- **New transport.** The extension long-polls the server with XMLHttpRequest instead of
  running `curl` (and a `node` timer process) every 500 ms. Commands arrive within a few
  milliseconds, Tiled no longer keeps a CPU core busy, and results of any size work (large
  results used to exceed the Windows command-line limit). The extension serves every server
  on ports 6520-6524, so several AI clients can use one Tiled.
- Tool calls wait up to 8 s for Tiled to (re)connect instead of failing at once.
- Results report names instead of enum numbers (orientation, render order, object shapes,
  terrain set types) and include `fileName`, `modified`, `isCollection` where useful.
- `get_tileset_info` lists only tiles that carry data instead of every tile of the atlas.
- `trigger_action` refuses actions that open a modal dialog unless `allow_dialog` is set.
- `set_pixels` / `fill_image_rect` overwrite the source when no `output_path` is given.
- Errors list the available layers, tilesets or terrain sets.
- MCP SDK `^1.32.2` (stays below 2.0), zod 4; `npm audit` reports no vulnerabilities.

### Fixed
- Terrain colors: names were always empty and `add_terrain_color` / `remove_terrain_color`
  failed (Tiled has no `colorAt` / `addWangColor` / `removeWangColorAt`); placing Wang
  terrain by color name therefore could not work. Any color can now be removed (tile
  assignments are remapped).
- `get_properties` / `get_map_properties` always returned no properties; object-reference
  properties hung the response.
- `write_file` never wrote the file.
- Errors raised inside an edit were reported as success (Tiled's `macro()` swallows them).
- `set_pixels`, `fill_image_rect` and `generate_tileset_image` grid lines drew the wrong
  color; indexed PNGs could not be edited.
- `auto_map` with a region crashed (undefined `region`).
- `export_as_image` opened a dialog; `save_map` on an untitled map opened "Save As".
- `save_map` with `file_path`, `export_*` and `export_tileset` ignored write errors.
- `get_current_tool`, `get_selected_objects`, `get_selected_area` and `reload_extension`
  used APIs that do not exist.
- `add_tileset` with `file_path` left the tileset tab active, breaking the next map command.
- `resize_map` without offset did not resize layers; `remove_layer` / `reorder_layer`
  failed for layers inside groups.
- `flood_fill` treated equal tile IDs from different tilesets as the same tile.
- Out-of-range tile IDs and coordinates now give clear errors instead of Tiled's
  localized message or silent no-ops.
- Paths are compared regardless of slash style and (on Windows) case.

### Security
- The local HTTP port only accepts requests without a browser `Origin` header, with a
  loopback `Host` and JSON bodies, so web pages cannot drive Tiled through it.
- The `/command` debug endpoint is disabled unless `TILED_MCP_TEST_ENDPOINT=1`.

### Removed
- The outdated multi-file extension sources (`tiled_mcp.mjs`, `command_router.mjs`,
  `commands/`); `tiled_mcp_pro.js` is the single extension file.
- The `MCP: Check for Commands` menu action (polling is automatic); Ctrl+Shift+M now
  reconnects.

## [1.0.0] - 2026-03-31

### Added

- Initial version (not released publicly)
- Map, layer, tile, tileset, object, property, terrain, editor, project, image, export and
  analysis tools; Smart Tiles autotiling and Wang terrain placement
- HTTP communication between the MCP server and the Tiled extension
